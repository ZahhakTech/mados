// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ScopedBatchJob, ScopedBatchSource } from '@mados/engine';
import type { Surface, TenantContext } from '@mados/tools';
import type { Pool } from 'pg';
import { IMPORT_START, IMPORT_STEP } from './tools/import.ts';

interface LeasedImport {
  id: string;
  sub_account_id: string;
  account_id: string;
  entry_id: string;
  created_by_kind: TenantContext['principal']['kind'];
  created_by_id: string;
  on_behalf_of: string | null;
  permission_version: string;
  surface: Surface;
  approved: boolean;
  lease: string;
}

function leasedJob(pool: Pool, row: LeasedImport, seconds: number): ScopedBatchJob {
  let lease = row.lease;
  const key = [row.sub_account_id, row.account_id, row.id];
  const match = 'sub_account_id = $1 AND account_id = $2 AND id = $3';
  const active = "status IN ('queued', 'running')";
  return {
    id: row.id,
    entryId: row.entry_id,
    tenant: {
      accountId: row.account_id, subAccountId: row.sub_account_id, permissionVersion: Number(row.permission_version),
      principal: { kind: row.created_by_kind, id: row.created_by_id, ...(row.on_behalf_of === null ? {} : { onBehalfOf: row.on_behalf_of }) },
    },
    surface: row.surface,
    approved: row.approved,
    async progress() {
      const { rows: [state] } = await pool.query<{ active: boolean; held: boolean; next_row: number }>(
        `SELECT ${active} AS active, claimed_until = $4::timestamptz AS held, next_row FROM opportunity_imports WHERE ${match}`, [...key, lease],
      );
      if (!state || !state.active) return { status: 'finished' };
      return state.held ? { status: 'ready', cursor: state.next_row } : { status: 'reclaimed' };
    },
    async renew() {
      const { rows: [next] } = await pool.query<{ lease: string }>(
        `UPDATE opportunity_imports SET claimed_until = clock_timestamp() + make_interval(secs => $5)
          WHERE ${match} AND claimed_until = $4::timestamptz AND ${active} RETURNING claimed_until::text AS lease`,
        [...key, lease, seconds],
      );
      if (!next) return false;
      lease = next.lease;
      return true;
    },
    async release() {
      await pool.query(`UPDATE opportunity_imports SET claimed_until = NULL WHERE ${match} AND claimed_until = $4::timestamptz`, [...key, lease]);
    },
    async fail(cursor, reason) {
      await pool.query(
        `UPDATE opportunity_imports SET status = 'finished', rejected = rejected + (rows - next_row), next_row = rows,
          error = $6, content = NULL, finished_at = now()
          WHERE ${match} AND claimed_until = $4::timestamptz AND next_row = $5 AND ${active}`,
        [...key, lease, cursor, reason],
      );
    },
  };
}

export const opportunityImportJobs: ScopedBatchSource = {
  operationPrefix: 'opportunities.import',
  startedBy: IMPORT_START,
  stepTool: IMPORT_STEP,
  async claim(pool, leaseSeconds) {
    const seconds = Math.max(300, leaseSeconds);
    const { rows } = await pool.query<LeasedImport>(
      `WITH candidates AS (
         SELECT x.sub_account_id, x.account_id, x.id FROM opportunity_imports x
          WHERE x.status IN ('queued', 'running') AND x.entry_id IS NOT NULL AND (x.claimed_until IS NULL OR x.claimed_until < now())
         UNION ALL
         -- A worker can exit just after the last batch commits and before closing its Activity entry.
         SELECT x.sub_account_id, x.account_id, x.id FROM activity_log_open o
           JOIN opportunity_imports x ON x.account_id = o.account_id AND x.entry_id = o.entry_id
          WHERE x.status IN ('finished', 'cancelled') AND (x.claimed_until IS NULL OR x.claimed_until < now())
       )
       UPDATE opportunity_imports j SET claimed_until = clock_timestamp() + make_interval(secs => $1)
        WHERE (j.sub_account_id, j.account_id, j.id) IN (
          SELECT x.sub_account_id, x.account_id, x.id FROM candidates c JOIN opportunity_imports x USING (sub_account_id, account_id, id)
           WHERE x.claimed_until IS NULL OR x.claimed_until < now()
           ORDER BY x.created_at LIMIT 10 FOR UPDATE OF x SKIP LOCKED)
        RETURNING j.sub_account_id, j.account_id, j.id, j.entry_id, j.created_by_kind, j.created_by_id, j.on_behalf_of,
          j.permission_version::text, j.surface, j.approved, j.claimed_until::text AS lease`,
      [seconds],
    );
    return rows.map((row) => leasedJob(pool, row, seconds));
  },
};
