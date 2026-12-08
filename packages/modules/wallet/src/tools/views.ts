// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase } from 'pg';
import type { Pool } from '../db.ts';
import type { Millionths } from '../money.ts';
import { type Deps, USD, decimalsOf, derivedId, money, nextMidnight, serviceFor, utcDay, utcMonth } from './common.ts';
import type { MoneyOut } from './shapes.ts';

export interface SubWallet {
  subAccountId: string;
  accountId: string;
  available: Millionths;
  reserved: Millionths;
  currency: string;
}

export async function subWallet(migrator: Pool, accountId: string, subAccountId: string): Promise<SubWallet | null> {
  const r = await migrator.query<{ account_id: string; available: string; reserved: string; ledger: string }>(
    `select account_id, available::text, reserved::text, ledger from wallet.balance_row where kind = 'sub_wallet' and account_id = $1 and sub_account_id = $2`,
    [accountId, subAccountId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    subAccountId,
    accountId: row.account_id,
    available: BigInt(row.available),
    reserved: BigInt(row.reserved),
    currency: row.ledger.slice(row.account_id.length + 1),
  };
}

export function subWalletOut(w: SubWallet) {
  return { subAccountId: w.subAccountId, available: money(w.available, w.currency), reserved: money(w.reserved, w.currency), paused: w.available < 0n };
}

export async function subAutoRecharge(deps: Pick<Deps, 'platformPayments' | 'migrator' | 'now'>, db: ClientBase, accountId: string, subAccountId: string) {
  const auto = await loadAutoRecharge(db, accountId, subAccountId);
  if (!auto) return null;
  const at = deps.now();
  return autoRechargeOut(auto, await autoUsedThisMonth(deps.migrator, accountId, subAccountId, at), await stopEnded(deps, accountId, subAccountId, auto, at));
}

export const WAITING_BY_HAND = `state = 'charging' and payment_ref is null and op_key not like 'auto:%'`;

export async function topUpsWaiting(migrator: Pool, accountId: string, subAccountId: string | null = null) {
  const r = await migrator.query<{ id: string; amount: string; currency: string; since: Date; op_key: string }>(
    `select id, amount::text, currency, coalesce(claimed_at, created_at) as since, op_key from wallet.topup
      where account_id = $1 and sub_account_id is not distinct from $2 and kind = $3 and ${WAITING_BY_HAND}
      order by created_at`,
    [accountId, subAccountId, subAccountId === null ? 'topup' : 'client-topup'],
  );
  const asked = subAccountId === null ? `topup:${accountId}:` : `client-topup:${accountId}:${subAccountId}:`;
  return r.rows.map((w) => ({
    id: w.id,
    amount: money(w.amount, w.currency),
    since: w.since.toISOString(),
    operationId: w.op_key.startsWith(asked) ? w.op_key.slice(asked.length) : null,
  }));
}

export async function usedToday(migrator: Pool, accountId: string, at: number): Promise<Millionths> {
  const r = await migrator.query<{ t: string }>(
    `select coalesce(sum(amount), 0)::text as t from wallet.topup
      where account_id = $1 and kind = 'topup' and state in ('charging', 'posted') and day = $2::date`,
    [accountId, utcDay(at)],
  );
  return BigInt(r.rows[0]?.t ?? '0');
}

export interface AutoRechargeRow {
  id: string;
  sub_account_id: string | null;
  is_on: boolean;
  threshold: string;
  amount: string;
  monthly_limit: string;
  currency: string;
  stopped_reason: string | null;
  stopped_for: string | null;
  stopped_at: Date | null;
  stopped_card_version: string | null;
  version: string;
}

export function autoRechargeId(accountId: string, subAccountId: string | null): string {
  return derivedId('wallet-auto-recharge', accountId, subAccountId ?? 'account');
}

export async function loadAutoRecharge(db: ClientBase, accountId: string, subAccountId: string | null, lock = false): Promise<AutoRechargeRow | null> {
  if (lock) await db.query('select wallet.auto_recharge_lock($1)', [autoRechargeId(accountId, subAccountId)]);
  const r = await db.query<AutoRechargeRow>(
    `select id, sub_account_id, is_on, threshold::text, amount::text, monthly_limit::text, currency, stopped_reason, stopped_for, stopped_at,
            stopped_card_version::text, version::text
       from wallet.auto_recharge where account_id = $1 and id = $2`,
    [accountId, autoRechargeId(accountId, subAccountId)],
  );
  return r.rows[0] ?? null;
}

export async function autoUsedThisMonth(migrator: Pool, accountId: string, subAccountId: string | null, at: number): Promise<Millionths> {
  const r = await migrator.query<{ t: string }>(
    `select coalesce(sum(amount), 0)::text as t from wallet.topup
      where account_id = $1 and sub_account_id is not distinct from $2 and op_key like 'auto:%' and state = 'posted'
        and to_char(day, 'YYYY-MM') = $3`,
    [accountId, subAccountId, utcMonth(at)],
  );
  return BigInt(r.rows[0]?.t ?? '0');
}

export async function stopEnded(
  deps: Pick<Deps, 'platformPayments' | 'migrator'>,
  accountId: string,
  subAccountId: string | null,
  s: { stopped_for: string | null; stopped_at: Date | null; stopped_card_version: string | null },
  at: number,
): Promise<boolean> {
  if (s.stopped_for === null || s.stopped_at === null) return false;
  const since = s.stopped_at.getTime();
  if (s.stopped_for === 'limit') return utcMonth(since) !== utcMonth(at);
  if (s.stopped_for === 'daily_limit') return utcDay(since) !== utcDay(at);
  if (subAccountId !== null) return (await billingCardVersion(deps.migrator, accountId, subAccountId)) > BigInt(s.stopped_card_version ?? '0');
  const card = await deps.platformPayments.card?.(accountId);
  if (!card?.onFile) return false;
  return s.stopped_for === 'no_card' || (card.changedAt !== null && card.changedAt > since);
}

export async function billingCardVersion(migrator: Pool, accountId: string, subAccountId: string): Promise<bigint> {
  const r = await migrator.query<{ v: string }>('select version::text as v from wallet.billing_card where sub_account_id = $1 and account_id = $2', [subAccountId, accountId]);
  return BigInt(r.rows[0]?.v ?? '0');
}

export function autoRechargeOut(row: AutoRechargeRow, used: Millionths, ended = false) {
  const c = row.currency;
  return {
    subAccountId: row.sub_account_id,
    on: row.is_on,
    threshold: money(row.threshold, c),
    amount: money(row.amount, c),
    monthlyLimit: money(row.monthly_limit, c),
    usedThisMonth: money(used, c),
    stoppedReason: ended ? null : row.stopped_reason,
  };
}

export async function accountWallet(deps: Deps, db: ClientBase, accountId: string, reachIds: readonly string[]) {
  const w = serviceFor(deps);
  const b = await w.balanceOwing(accountId);
  const slices = await deps.migrator.query<{ sub_account_id: string; name: string; available: string; reserved: string; owed: string }>(
    `select b.sub_account_id, coalesce(s.name, 'A Sub-account') as name, b.available::text, b.reserved::text,
            coalesce((select sum(d.slice_amount) from wallet.deferred_charge d
                       where d.account_id = b.account_id and d.sub_account_id = b.sub_account_id and d.applied_at is null), 0)::text as owed
       from wallet.balance_row b
       left join sub_accounts s on s.account_id = b.account_id and s.id = b.sub_account_id
      where b.account_id = $1 and b.kind = 'slice' and b.sub_account_id = any($2::uuid[]) order by b.sub_account_id`,
    [accountId, [...reachIds]],
  );
  const purged = await deps.migrator.query<{ sub_account_id: string; available: string; reserved: string; ledger: string; name: string }>(
    `select b.sub_account_id, b.available::text, b.reserved::text, b.ledger, coalesce(b.purged_name, 'A purged Sub-account') as name
       from wallet.balance_row b
      where b.account_id = $1 and b.kind = 'sub_wallet' and (b.available <> 0 or b.reserved <> 0)
        and not exists (select 1 from sub_accounts s where s.account_id = b.account_id and s.id = b.sub_account_id and s.purged_at is null)
        and not exists (select 1 from sub_accounts l where l.account_id = $1 and l.deleted_at is null and l.id <> all($2::uuid[]))
      order by name, b.sub_account_id`,
    [accountId, [...reachIds]],
  );
  const topUps = await deps.migrator.query<{ sub_account_id: string; payment_ref: string; posted_at: Date; amount: string; currency: string }>(
    `select sub_account_id, payment_ref, posted_at, amount::text, currency from wallet.topup
      where account_id = $1 and kind = 'client-topup' and state = 'posted' and payment_ref is not null and posted_at is not null and sub_account_id = any($2::uuid[])
      order by posted_at desc, id`,
    [accountId, purged.rows.map((p) => p.sub_account_id)],
  );
  const promo = await w.promotional(accountId);
  const at = deps.now();
  const auto = await loadAutoRecharge(db, accountId, null);
  const usd = (x: Millionths | string): MoneyOut => money(x, USD);
  return {
    balance: usd(b.total),
    row: usd(b.accountRow),
    reserved: usd(b.reserved),
    owed: usd(b.owed),
    slices: slices.rows.map((s) => ({ subAccountId: s.sub_account_id, name: s.name, available: usd(s.available), reserved: usd(s.reserved), owed: usd(s.owed) })),
    purged: purged.rows.map((p) => ({
      subAccountId: p.sub_account_id,
      name: p.name,
      available: money(p.available, p.ledger.slice(accountId.length + 1)),
      reserved: money(p.reserved, p.ledger.slice(accountId.length + 1)),
      topUps: topUps.rows.filter((t) => t.sub_account_id === p.sub_account_id).map((t) => ({ paymentId: t.payment_ref, postedAt: t.posted_at.toISOString(), amount: money(t.amount, t.currency) })),
    })),
    paused: b.paused,
    promotional: { unspent: usd(promo.unspent < 0n ? 0n : promo.unspent), writtenOff: promo.writtenOff },
    topUpLimit: { daily: usd(deps.limits.topUpDaily), usedToday: usd(await usedToday(deps.migrator, accountId, at)), resetsAt: nextMidnight(at).toISOString() },
    topUpsWaiting: await topUpsWaiting(deps.migrator, accountId),
    autoRecharge: auto ? autoRechargeOut(auto, await autoUsedThisMonth(deps.migrator, accountId, null, at), await stopEnded(deps, accountId, null, auto, at)) : null,
  };
}

export async function rebillingCurrency(migrator: Pool, accountId: string): Promise<string | null> {
  const chosen = await migrator.query<{ c: string | null }>('select public.rebilling_currency_of($1) as c', [accountId]);
  if (chosen.rows[0]?.c) return chosen.rows[0].c;
  const r = await migrator.query<{ ledger: string }>(`select ledger from wallet.ledger_account where code = $1`, [`stripe:${accountId}`]);
  const ledger = r.rows[0]?.ledger;
  return ledger ? ledger.slice(accountId.length + 1) : null;
}

export function inUnits(amount: Millionths, currency: string): { amount: number; currency: string } {
  const step = 10 ** (6 - decimalsOf(currency));
  return { amount: Math.round(Number(amount) / step) / 10 ** decimalsOf(currency), currency };
}

export async function summaryLines(deps: Pick<Deps, 'migrator'>, accountId: string, ids: readonly string[], since: Date, withSlices: boolean) {
  const rows = await deps.migrator.query<{ id: string; name: string; slice: string | null; wallet: string | null; ledger: string | null }>(
    `select s.id, s.name, sl.available::text as slice, w.available::text as wallet, w.ledger
       from sub_accounts s
       left join wallet.balance_row sl on sl.account_id = s.account_id and sl.sub_account_id = s.id and sl.kind = 'slice'
       left join wallet.balance_row w on w.account_id = s.account_id and w.sub_account_id = s.id and w.kind = 'sub_wallet'
      where s.account_id = $1 and s.id = any($2::uuid[]) and s.deleted_at is null
      order by s.name, s.id`,
    [accountId, [...ids]],
  );
  const spent = await deps.migrator.query<{ sub_account_id: string; ledger: string; t: string }>(
    `select l.sub_account_id, l.ledger, sum(case when l.kind = 'credit' then -l.amount else l.amount end)::text as t from wallet.line l
      where l.account_id = $1 and l.sub_account_id = any($2::uuid[]) and l.kind in ('settle', 'charge', 'credit') and l.applied_at >= $3
      group by 1, 2`,
    [accountId, rows.rows.map((r) => r.id), since],
  );
  const spentOn = (id: string, ledger: string): bigint => BigInt(spent.rows.find((x) => x.sub_account_id === id && x.ledger === ledger)?.t ?? '0');
  return rows.rows.map((row) => {
    if (row.wallet !== null && row.ledger !== null) {
      const currency = row.ledger.slice(accountId.length + 1);
      return { id: row.id, name: row.name, paidBy: 'sub-account' as const, wallet: inUnits(BigInt(row.wallet), currency), spentThisMonth: inUnits(spentOn(row.id, row.ledger), currency) };
    }
    if (!withSlices) return { id: row.id, name: row.name, paidBy: 'account' as const };
    return { id: row.id, name: row.name, paidBy: 'account' as const, slice: inUnits(BigInt(row.slice ?? '0'), USD), spentThisMonth: inUnits(spentOn(row.id, USD), USD) };
  });
}

export async function accountSpentSince(deps: Pick<Deps, 'migrator'>, accountId: string, ids: readonly string[], since: Date): Promise<Millionths> {
  const r = await deps.migrator.query<{ t: string }>(
    `select coalesce(sum(case when l.kind = 'credit' then -l.amount else l.amount end), 0)::text as t from wallet.line l
      where l.account_id = $1 and l.kind in ('settle', 'charge', 'credit') and l.ledger = 'USD' and l.sub_account_id = any($2::uuid[]) and l.applied_at >= $3`,
    [accountId, [...ids], since],
  );
  return BigInt(r.rows[0]?.t ?? '0');
}
