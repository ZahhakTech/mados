// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Runtime, ToolContext } from '@mados/tools';
import { uuidv7 } from '../ids.ts';
import type { Deps } from './common.ts';
import { TOPUP_COLUMNS, entryLogged, refundEntryId, refundLine, topUpEntryId, topUpLine, type EntryTenant, type TopUpRow } from './topups.ts';

const SETTLE_MS = 2 * 60_000;
const HOURLY_AFTER_MS = 60 * 60_000;
const TOOL_OF: Record<TopUpRow['kind'], string> = { topup: 'wallet.topups.create', 'client-topup': 'wallet.client-topups.create' };

interface Owed {
  table: 'wallet.topup' | 'wallet.refund_request';
  key: string;
  op: string;
  accountId: string;
  subAccountId: string | null;
  at: Date;
  tenant: EntryTenant;
  tool: string;
  entryId: string;
  line: Parameters<ToolContext['activity']['change']>[0];
  alert: string;
}

async function owed(deps: Deps, settled: Date, now: Date): Promise<Owed[]> {
  const topUps = await deps.migrator.query<TopUpRow & { entry_tenant: EntryTenant }>(
    `select ${TOPUP_COLUMNS}, entry_tenant from wallet.topup
      where entry_owed and posted_at <= $1 and (entry_retry_at is null or entry_retry_at <= $2) order by posted_at limit 100`,
    [settled, now],
  );
  const refunds = await deps.migrator.query<{ op_key: string; account_id: string; payment_ref: string; amount: string; state: 'requested' | 'paid' | 'failed'; created_at: Date; entry_tenant: EntryTenant; reason: string | null }>(
    `select r.op_key, r.account_id, r.payment_ref, r.amount::text as amount, r.state, r.created_at, r.entry_tenant, t.reason
       from wallet.refund_request r join wallet.transfer t on t.op_key = r.op_key
      where r.entry_owed and r.created_at <= $1 and (r.entry_retry_at is null or r.entry_retry_at <= $2) order by r.created_at limit 100`,
    [settled, now],
  );
  return [
    ...topUps.rows.map((row): Owed => ({
      table: 'wallet.topup', key: row.id, op: row.op_key, accountId: row.account_id, subAccountId: row.sub_account_id, at: row.posted_at ?? now, tenant: row.entry_tenant,
      tool: TOOL_OF[row.kind], entryId: topUpEntryId(row.id), line: topUpLine(row), alert: 'topup_entry_unlogged',
    })),
    ...refunds.rows.map((row): Owed => ({
      table: 'wallet.refund_request', key: row.op_key, op: row.op_key, accountId: row.account_id, subAccountId: null, at: row.created_at, tenant: row.entry_tenant,
      tool: 'wallet.refunds.legal', entryId: refundEntryId(row.op_key),
      line: refundLine({ opKey: row.op_key, amount: BigInt(row.amount), paymentRef: row.payment_ref, legalReason: row.reason ?? '', status: row.state }), alert: 'refund_entry_unlogged',
    })),
  ];
}

export function owedEntries(deps: Deps, runtime: () => Pick<Runtime, 'logStanding'> | null, onError: (error: unknown) => void) {
  const keyOf = { 'wallet.topup': 'id', 'wallet.refund_request': 'op_key' } as const;
  return {
    async sweep(): Promise<void> {
      const log = runtime();
      if (log === null) return;
      const now = deps.now();
      for (const o of await owed(deps, new Date(now - SETTLE_MS), new Date(now))) {
        try {
          if (!(await entryLogged(deps, o.accountId, o.entryId))) {
            const { subAccountId, principal } = o.tenant;
            await log.logStanding({ tenant: { accountId: o.accountId, subAccountId, principal, permissionVersion: 1 }, tool: o.tool, entryId: o.entryId, line: o.line });
          }
          await deps.migrator.query(`update ${o.table} set entry_owed = false where ${keyOf[o.table]} = $1`, [o.key]);
        } catch (error) {
          onError(error);
          if (now - o.at.getTime() > HOURLY_AFTER_MS) {
            await deps.migrator.query(
              `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at)
               select $1::uuid, $7::text, $2::uuid, $3::uuid, $4::jsonb, $5::timestamptz
                where not exists (select 1 from wallet.internal_alert a where a.kind = $7::text and a.detail ->> 'op' = $6::text)`,
              [uuidv7(now), o.accountId, o.subAccountId, JSON.stringify({ op: o.op, why: String(error).slice(0, 500) }), new Date(now), o.op, o.alert],
            );
            await deps.migrator.query(`update ${o.table} set entry_retry_at = $2 where ${keyOf[o.table]} = $1`, [o.key, new Date(now + HOURLY_AFTER_MS)]);
          }
        }
      }
    },
  };
}
