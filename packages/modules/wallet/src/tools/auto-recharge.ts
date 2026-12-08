// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { IDEMPOTENCY_WINDOW_MS } from '@mados/payment-providers';
import { ToolError } from '@mados/tools';
import { type Tx, withTx } from '../db.ts';
import type { Millionths } from '../money.ts';
import type { Principal } from '../shared-shapes.ts';
import { type Deps, USD, say, subName, utcMonth } from './common.ts';
import { ASKED_FROM, NO_CARD, NO_PAYMENT_ACCOUNT, TOPUP_COLUMNS, chargeClientTopUp, chargeTopUp, claimIn, clientTopUpLimit, type TopUpRow } from './topups.ts';
import { autoRechargeId, billingCardVersion, stopEnded } from './views.ts';

const AUTO: Principal = { kind: 'system', id: 'wallet.auto-recharge' };
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

type StopFor = 'limit' | 'daily_limit' | 'declined' | 'no_card' | 'disputed';

interface Target {
  accountId: string;
  subAccountId: string | null;
}

type Setting = {
  is_on: boolean;
  threshold: string;
  amount: string;
  monthly_limit: string;
  currency: string;
  stopped_for: StopFor | null;
  stopped_at: Date | null;
  stopped_card_version: string | null;
};

export interface AutoRecharger {
  check(accountIds: Iterable<string>): Promise<void>;
  sweep(): Promise<void>;
}

export function autoRecharger(deps: Deps, onError: (error: unknown) => void): AutoRecharger {
  const retries = new Map<string, { tries: number; next: number }>();


  const stop = (q: (text: string, values: unknown[]) => Promise<unknown>, t: Target, why: StopFor, reason: string, at: number, card: bigint | null = null) =>
    q(`update wallet.auto_recharge set stopped_for = $3, stopped_reason = $4, stopped_at = $5, stopped_card_version = $6 where account_id = $1 and id = $2`, [
      t.accountId,
      autoRechargeId(t.accountId, t.subAccountId),
      why,
      reason,
      new Date(at),
      card === null ? null : card.toString(),
    ]);

  const balanceIn = async (tx: Pick<Tx, 'one'>, accountId: string): Promise<Millionths> => {
    const r = await tx.one<{ t: string }>(
      `select (coalesce((select sum(available + case when kind = 'slice' then reserved else 0 end) from wallet.balance_row where account_id = $1 and kind in ('account', 'slice')), 0)
             - coalesce((select sum(slice_amount) from wallet.deferred_charge where account_id = $1 and applied_at is null), 0))::text as t`,
      [accountId],
    );
    return BigInt(r.t);
  };

  const subBalanceIn = async (tx: Pick<Tx, 'q'>, accountId: string, subAccountId: string): Promise<Millionths | null> => {
    const r = await tx.q<{ t: string }>(`select (available + reserved)::text as t from wallet.balance_row where kind = 'sub_wallet' and account_id = $1 and sub_account_id = $2`, [accountId, subAccountId]);
    const t = r[0]?.t;
    return t === undefined ? null : BigInt(t);
  };

  const claimRun = (t: Target): Promise<{ row: TopUpRow; opKey: string } | null> =>
    withTx(deps.migrator, async (tx) => {
      const at = deps.now();
      const { accountId, subAccountId } = t;
      const id = autoRechargeId(accountId, subAccountId);
      await tx.q(`select pg_advisory_xact_lock(hashtextextended('wallet.auto-recharge:' || $1, 0))`, [subAccountId ?? accountId]);
      const setting = (
        await tx.q<Setting>(
          `select is_on, threshold::text, amount::text, monthly_limit::text, currency, stopped_for, stopped_at, stopped_card_version::text
             from wallet.auto_recharge where account_id = $1 and id = $2 and sub_account_id is not distinct from $3 for update`,
          [accountId, id, subAccountId],
        )
      )[0];
      if (!setting?.is_on) return null;
      if (setting.stopped_for !== null) {
        if (!(await stopEnded(deps, accountId, subAccountId, setting, at))) return null;
        await tx.q(`update wallet.auto_recharge set stopped_for = null, stopped_reason = null, stopped_at = null, stopped_card_version = null where account_id = $1 and id = $2`, [accountId, id]);
      }
      if (subAccountId === null) {
        const row = await tx.q<{ paused: boolean }>(`select paused from wallet.balance_row where account_id = $1 and kind = 'account'`, [accountId]);
        if (row[0]?.paused === true) return null;
      }
      const running = await tx.q<{ id: string }>(
        `select id from wallet.topup where account_id = $1 and sub_account_id is not distinct from $2 and op_key like 'auto:%' and state = 'charging' limit 1`,
        [accountId, subAccountId],
      );
      if (running.length > 0) return null;
      const balance = subAccountId === null ? await balanceIn(tx, accountId) : await subBalanceIn(tx, accountId, subAccountId);
      if (balance === null || balance >= BigInt(setting.threshold)) return null;
      if (subAccountId !== null && (await tx.q(`select 1 from public.rebilling_terms($1, $2) where rebill and markup_bps is not null limit 1`, [accountId, subAccountId])).length === 0) return null;
      const amount = BigInt(setting.amount);
      const limit = BigInt(setting.monthly_limit);
      const used = await tx.one<{ t: string }>(
        `select coalesce(sum(amount), 0)::text as t from wallet.topup
          where account_id = $1 and sub_account_id is not distinct from $2 and op_key like 'auto:%' and state in ('charging', 'posted') and to_char(day, 'YYYY-MM') = $3`,
        [accountId, subAccountId, utcMonth(at)],
      );
      if (BigInt(used.t) + amount > limit) {
        await stop((q, v) => tx.q(q, v), t, 'limit', `This month's automatic top-ups have reached the monthly limit of ${say(limit, setting.currency)}, so no more are charged until next month; paid actions stop when the balance runs out. Raise the limit or top up by hand.`, at);
        return null;
      }
      const prefix = subAccountId === null ? `auto:${accountId}:` : `auto:${accountId}:${subAccountId}:`;
      const n = await tx.one<{ n: string }>(`select count(*)::text as n from wallet.topup where op_key like $1 || '%' and sub_account_id is not distinct from $2`, [prefix, subAccountId]);
      const opKey = `${prefix}${Number(n.n) + 1}`;
      try {
        if (subAccountId === null) {
          const tax = (amount * BigInt(deps.limits.topUpTaxBps)) / 10_000n / 10_000n * 10_000n;
          const row = await claimIn(tx, deps, { opKey, accountId, subAccountId: null, kind: 'topup', amount, tax, currency: USD, liability: 'ours', actor: AUTO }, { most: deps.limits.topUpDaily, what: "This Account's top-up limit", currency: USD });
          return { row, opKey };
        }
        const row = await claimIn(
          tx,
          deps,
          { opKey, accountId, subAccountId, kind: 'client-topup', amount, tax: 0n, currency: setting.currency, liability: 'account', actor: AUTO },
          await clientTopUpLimit(deps, accountId, subAccountId, setting.currency),
        );
        return { row, opKey };
      } catch (error) {
        if (!(error instanceof ToolError) || error.body.code !== 'quota_exceeded') throw error;
        const whose = subAccountId === null ? "the Account's daily top-up limit" : 'the daily limit for client top-ups';
        await stop((q, v) => tx.q(q, v), t, 'daily_limit', `Automatic top-up would pass ${whose}, so it waits until tomorrow (UTC). ${error.body.message}`, at);
        return null;
      }
    });

  const charge = async (t: Target, row: TopUpRow): Promise<void> => {
    const card = t.subAccountId === null ? null : await billingCardVersion(deps.migrator, t.accountId, t.subAccountId);
    const out =
      t.subAccountId === null
        ? await chargeTopUp(deps, row, AUTO, 'Automatic Wallet top-up')
        : await chargeClientTopUp(deps, row, AUTO, 'Automatic Sub-account Wallet top-up');
    retries.delete(row.id);
    if ('posted' in out) return;
    const { code, reason } = out.refused;
    const why: StopFor = code === NO_CARD || code === NO_PAYMENT_ACCOUNT ? 'no_card' : 'declined';
    let said: string;
    if (t.subAccountId === null) {
      said =
        why === 'no_card'
          ? `Automatic top-up did not run: there is no card on file to charge. It starts again as soon as a card is added in billing.`
          : `Automatic top-up stopped: the card was declined (${reason}). Nothing was charged. It starts again as soon as the card is replaced in billing.`;
    } else {
      const name = await subName(deps.migrator, t.subAccountId);
      said =
        why === 'no_card'
          ? `Automatic top-up of ${name}'s Sub-account Wallet did not run: ${reason} Nothing was charged. It starts again as soon as a card is added (wallet.billing-card.set).`
          : `Automatic top-up of ${name}'s Sub-account Wallet stopped: the card was declined (${reason}). Nothing was charged. It starts again as soon as the card is replaced (wallet.billing-card.set).`;
    }
    await stop((q, v) => deps.migrator.query(q, v), t, why, said, deps.now(), card);
  };

  const run = async (t: Target): Promise<void> => {
    const claimed = await claimRun(t);
    if (claimed) await charge(t, claimed.row);
  };

  const runAll = async (targets: readonly Target[]): Promise<void> => {
    for (const t of targets) {
      try {
        await run(t);
      } catch (error) {
        onError(error);
      }
    }
  };

  const onFor = async (accountIds: readonly string[] | null): Promise<Target[]> => {
    const r = await deps.migrator.query<{ account_id: string; sub_account_id: string | null }>(
      `select account_id, sub_account_id from wallet.auto_recharge where is_on ${accountIds === null ? '' : 'and account_id = any($1::uuid[])'}
          and (sub_account_id is null or tenancy.sub_account_live(account_id, sub_account_id)) order by account_id, sub_account_id nulls first`,
      accountIds === null ? [] : [accountIds],
    );
    return r.rows.map((x) => ({ accountId: x.account_id, subAccountId: x.sub_account_id }));
  };

  return {
    async check(accountIds) {
      const ids = [...new Set(accountIds)];
      if (ids.length > 0) await runAll(await onFor(ids));
    },
    async sweep() {
      const at = deps.now();
      const stuck = await deps.migrator.query<TopUpRow>(
        `select ${TOPUP_COLUMNS} from wallet.topup
          where state = 'charging' and op_key like 'auto:%' and ${ASKED_FROM} < $1 and ${ASKED_FROM} >= $2 order by created_at limit 100`,
        [new Date(at - (RETRY_MS[0] ?? 60_000)), new Date(at - IDEMPOTENCY_WINDOW_MS)],
      );
      for (const row of stuck.rows) {
        const due = retries.get(row.id);
        if (due && due.next > at) continue;
        try {
          await charge({ accountId: row.account_id, subAccountId: row.sub_account_id }, row);
        } catch (error) {
          const tries = (due?.tries ?? 0) + 1;
          retries.set(row.id, { tries, next: at + (RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] ?? 3_600_000) });
          onError(error);
        }
      }
      await runAll(await onFor(null));
    },
  };
}
