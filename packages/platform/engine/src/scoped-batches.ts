// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Runtime, Surface, TenantContext } from '@mados/tools';
import type { Pool } from 'pg';

export interface ScopedBatchJob {
  id: string;
  entryId: string;
  tenant: TenantContext & { subAccountId: string };
  surface: Surface;
  approved: boolean;
  progress(): Promise<{ status: 'ready'; cursor: number } | { status: 'finished' | 'reclaimed' }>;
  renew(): Promise<boolean>;
  release(): Promise<void>;
  fail(cursor: number, reason: string): Promise<void>;
}

export interface ScopedBatchSource {
  operationPrefix: string;
  startedBy: string;
  stepTool: string;
  claim(pool: Pool, leaseSeconds: number): Promise<ScopedBatchJob[]>;
}

export async function runScopedBatches(
  source: ScopedBatchSource,
  job: ScopedBatchJob,
  pool: Pool,
  runtime: () => Runtime,
  stopped: () => boolean,
): Promise<void> {
  const { principal, accountId, subAccountId } = job.tenant;
  const identity = [accountId, job.entryId, subAccountId, principal.kind, principal.id, principal.onBehalfOf ?? null];
  await pool.query(
    `INSERT INTO activity_log_open (account_id, entry_id)
     SELECT a.account_id, a.id FROM activity_log a
      WHERE a.account_id = $1 AND a.id = $2 AND a.sub_account_id = $3 AND a.principal_kind = $4
        AND a.principal_id = $5 AND a.on_behalf_of IS NOT DISTINCT FROM $6 ON CONFLICT DO NOTHING`,
    identity,
  );

  async function step(cursor: number, reason?: string): Promise<string | null> {
    try {
      const result = await runtime().run(source.stepTool, reason === undefined ? { id: job.id } : { id: job.id, failed: reason }, {
        tenant: job.tenant,
        surface: job.surface,
        operationId: `${source.operationPrefix}.${job.id}.${cursor}${reason === undefined ? '' : '.failed'}`,
        job: { entryId: job.entryId, startedBy: source.startedBy, ...(job.approved ? { approved: true as const } : {}) },
      });
      return result.ok ? null : result.error.message;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  let state = await job.progress();
  while (state.status === 'ready') {
    if (stopped()) {
      await job.release();
      return;
    }
    const { cursor } = state;
    const error = await step(cursor);
    state = await job.progress();
    if (state.status !== 'ready') break;
    if (state.cursor > cursor) {
      if (!(await job.renew())) return;
      continue;
    }
    const reason = error ?? 'The step did not move the job on.';
    await step(cursor, reason);
    state = await job.progress();
    if (state.status === 'ready' && state.cursor === cursor) {
      await job.fail(cursor, reason);
      state = await job.progress();
      if (state.status === 'ready' && state.cursor === cursor) throw new Error(`Job ${job.id} stayed at cursor ${cursor} after recording its failure.`);
    }
  }
  if (state.status === 'finished') {
    await pool.query(
      `DELETE FROM activity_log_open o USING activity_log a
       WHERE o.account_id = a.account_id AND o.entry_id = a.id AND a.account_id = $1 AND a.id = $2
         AND a.sub_account_id = $3 AND a.principal_kind = $4 AND a.principal_id = $5 AND a.on_behalf_of IS NOT DISTINCT FROM $6`,
      identity,
    );
    await job.release();
  }
}
