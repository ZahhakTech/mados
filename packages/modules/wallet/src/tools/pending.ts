// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { IDEMPOTENCY_WINDOW_MS } from '@mados/payment-providers';
import { uuidv7 } from '../ids.ts';
import type { Principal } from '../shared-shapes.ts';
import { ASK_AGAIN_MS, type Deps, serviceFor } from './common.ts';
import { ASKED_FROM, TOPUP_COLUMNS, type TopUpRow, askRefund, chargeClientTopUp, chargeTopUp } from './topups.ts';

export interface PendingMoney {
  sweep(): Promise<void>;
}

type Claim = TopUpRow & { principal_kind: Principal['kind']; principal_id: string };

export function pendingMoney(deps: Deps, onError: (error: unknown) => void): PendingMoney {
  const alert = async (kind: string, accountId: string, subAccountId: string | null, detail: Record<string, string>) => {
    await deps.migrator.query(
      `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at) values ($1, $2, $3, $4, $5, $6)`,
      [uuidv7(deps.now()), kind, accountId, subAccountId, JSON.stringify(detail), new Date(deps.now())],
    );
  };

  const refunds = async (since: Date, askedBefore: Date) => {
    const w = serviceFor(deps);
    for (const r of await w.refundsToAsk({ askedBefore, since })) {
      try {
        await askRefund(deps, w, r);
      } catch (error) {
        onError(error);
      }
    }
    for (const r of await w.refundsPastAsking({ since })) {
      await alert('refund_outcome_unknown', r.accountId, null, { op: r.opKey, paymentRef: r.paymentRef, amount: r.amount.toString(), why: r.askKey === null ? 'asked before its key was kept' : 'past the provider idempotency window' });
    }
  };

  const charge = async (row: Claim) => {
    const actor = { kind: row.principal_kind, id: row.principal_id } as Principal;
    try {
      if (row.kind === 'topup') await chargeTopUp(deps, row, actor, row.op_key.startsWith('auto:') ? 'Automatic Wallet top-up' : 'Wallet top-up');
      else await chargeClientTopUp(deps, row, actor, row.op_key.startsWith('auto:') ? 'Automatic Sub-account Wallet top-up' : 'Sub-account Wallet top-up');
    } catch (error) {
      onError(error);
    }
  };

  const topUps = async (since: Date, before: Date) => {
    const kept = await deps.migrator.query<Claim>(
      `select ${TOPUP_COLUMNS}, principal_kind, principal_id from wallet.topup where state = 'charging' and payment_ref is not null order by created_at limit 100`,
    );
    for (const row of kept.rows) await charge(row);
    const due = await deps.migrator.query<Claim>(
      `select ${TOPUP_COLUMNS}, principal_kind, principal_id from wallet.topup
        where state = 'charging' and op_key not like 'auto:%' and ${ASKED_FROM} < $1 and ${ASKED_FROM} >= $2
        order by created_at limit 100`,
      [before, since],
    );
    for (const row of due.rows) await charge(row);
    const past = await deps.migrator.query<Claim>(
      `select ${TOPUP_COLUMNS}, principal_kind, principal_id from wallet.topup t
        where t.state = 'charging' and ${ASKED_FROM} < $1
          and not exists (select 1 from wallet.internal_alert a where a.kind = 'topup_outcome_unknown' and a.detail ->> 'op' = t.op_key)
        order by t.created_at limit 100`,
      [since],
    );
    for (const row of past.rows) await charge(row);
  };

  return {
    async sweep() {
      const now = deps.now();
      const since = new Date(now - IDEMPOTENCY_WINDOW_MS);
      const before = new Date(now - ASK_AGAIN_MS);
      try {
        await refunds(since, before);
      } catch (error) {
        onError(error);
      }
      try {
        await topUps(since, before);
      } catch (error) {
        onError(error);
      }
    },
  };
}
