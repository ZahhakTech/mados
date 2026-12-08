// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { ToolError, type Runtime, type Surface, type TenantContext, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import { runScopedBatches, type ScopedBatchSource } from './scoped-batches.ts';

export type JobStatus = 'running' | 'paused' | 'stopped' | 'finished';
export type JobItemStatus = 'pending' | 'done' | 'failed' | 'skipped';

export interface JobItem {
  subAccountId: string;
  position: number;
  status: JobItemStatus;
  reason: string | null;
  result: Record<string, unknown>;
  finishedAt: string | null;
}

export interface Job {
  id: string;
  kind: string;
  status: JobStatus;
  attempt: number;
  retryOf: string | null;
  entryId: string;
  data: Record<string, unknown>;
  createdAt: string;
  finishedAt: string | null;
  items: JobItem[];
}

export interface StartJob {
  kind: string;
  startedBy: string;
  permission: { module: string; action: string };
  stepTool: string;
  subAccountIds: readonly string[];
  data?: Record<string, unknown>;
  retryOf?: string | null;
  id?: string;
}

export interface JobStepInput {
  jobId: string;
  subAccountId: string;
}

const NOT_RUNNING = 'PJ001';

function dbOf(context: ToolContext): ClientBase {
  if (context.db === null) throw new Error('a job is started and stepped in a tool call with a database');
  return context.db;
}

export async function startJob(context: ToolContext, job: StartJob): Promise<{ id: string; attempt: number }> {
  const id = job.id ?? newId();
  const { rows } = await dbOf(context).query<{ attempt: number }>(
    'SELECT engine.job_start($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid[], $12) AS attempt',
    [
      id,
      job.kind,
      job.stepTool,
      job.startedBy,
      context.activity.entryId,
      context.surface,
      context.tenant.permissionVersion,
      job.permission.module,
      job.permission.action,
      JSON.stringify(job.data ?? {}),
      [...job.subAccountIds],
      job.retryOf ?? null,
    ],
  );
  if (context.approved === true && context.approvalId !== undefined) {
    await dbOf(context).query('SELECT engine.job_approved($1, $2)', [id, context.approvalId]);
  }
  return { id, attempt: rows[0]?.attempt ?? 1 };
}

interface JobRow {
  id: string;
  kind: string;
  status: JobStatus;
  attempt: number;
  retry_of: string | null;
  entry_id: string;
  data: Record<string, unknown>;
  created_at: Date;
  finished_at: Date | null;
}

interface ItemRow {
  job_id: string;
  sub_account_id: string;
  position: number;
  status: JobItemStatus;
  reason: string | null;
  result: Record<string, unknown>;
  finished_at: Date | null;
}

const JOB_COLUMNS = 'id, kind, status, attempt, retry_of, entry_id, data, created_at, finished_at';

function jobOf(row: JobRow, items: readonly ItemRow[]): Job {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    attempt: row.attempt,
    retryOf: row.retry_of,
    entryId: row.entry_id,
    data: row.data,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
    items: items
      .filter((i) => i.job_id === row.id)
      .sort((a, b) => a.position - b.position)
      .map((i) => ({ subAccountId: i.sub_account_id, position: i.position, status: i.status, reason: i.reason, result: i.result, finishedAt: i.finished_at?.toISOString() ?? null })),
  };
}

export async function readJobs(db: ClientBase, ids: readonly string[]): Promise<Job[]> {
  if (ids.length === 0) return [];
  const jobs = await db.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM engine.jobs WHERE id = ANY ($1::uuid[])`, [[...ids]]);
  const items = await db.query<ItemRow>('SELECT job_id, sub_account_id, position, status, reason, result, finished_at FROM engine.job_items WHERE job_id = ANY ($1::uuid[])', [
    jobs.rows.map((j) => j.id),
  ]);
  const byId = new Map(jobs.rows.map((j) => [j.id, jobOf(j, items.rows)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export async function readJob(db: ClientBase, id: string): Promise<Job | null> {
  return (await readJobs(db, [id]))[0] ?? null;
}

export async function jobStep(context: ToolContext, input: JobStepInput): Promise<{ job: Job; item: JobItem } | null> {
  const job = await readJob(dbOf(context), input.jobId);
  const item = job?.items.find((i) => i.subAccountId === input.subAccountId);
  if (!job || !item || item.status !== 'pending' || job.status !== 'running') return null;
  return { job, item };
}

export async function finishJobItem(
  context: ToolContext,
  outcome: JobStepInput & { status: Exclude<JobItemStatus, 'pending'>; reason?: string | null; result?: Record<string, unknown> },
): Promise<void> {
  const db = dbOf(context);
  await db.query('SAVEPOINT job_item_finish');
  try {
    await db.query('SELECT engine.job_item_finish($1, $2, $3, $4, $5)', [outcome.jobId, outcome.subAccountId, outcome.status, outcome.reason ?? null, JSON.stringify(outcome.result ?? {})]);
    await db.query('RELEASE SAVEPOINT job_item_finish');
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT job_item_finish');
    if ((error as { code?: unknown }).code === NOT_RUNNING) throw new ToolError({ code: 'invalid_input', message: 'This job was paused or stopped before this Sub-account was done, so it waits.' });
    throw error;
  }
}

export async function controlJob(context: ToolContext, id: string, action: 'pause' | 'resume' | 'stop'): Promise<{ was: JobStatus; became: JobStatus } | null> {
  const db = dbOf(context);
  await db.query('SAVEPOINT job_control');
  try {
    const { rows } = await db.query<{ was: JobStatus; became: JobStatus }>('SELECT was, became FROM engine.job_control($1, $2)', [id, action]);
    await db.query('RELEASE SAVEPOINT job_control');
    return rows[0] ?? null;
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT job_control');
    const code = (error as { code?: unknown }).code;
    if (code === 'P0002' || code === '42501') return null;
    throw error;
  }
}

export interface JobRunnerOptions {
  batchSources?: readonly ScopedBatchSource[];
  migrator: Pool;
  runtime: () => Runtime;
  pollMs?: number;
  startAfterMs?: number;
  leaseSeconds?: number;
  onError?: (error: unknown) => void;
}

export interface JobRunner {
  wake(): void;
  drain(which?: 'account' | 'scoped'): Promise<void>;
  stop(): Promise<void>;
}

interface ClaimedJob {
  account_id: string;
  id: string;
  kind: string;
  step_tool: string;
  started_by: string;
  entry_id: string;
  principal_kind: string;
  principal_id: string;
  on_behalf_of: string | null;
  permission_version: string;
  surface: string;
  approval_id: string | null;
}

const LEASE_SECONDS = 60;

function failureOf(result: Awaited<ReturnType<Runtime['run']>>): string {
  return result.ok ? 'The step ended without recording what it did here.' : result.error.message;
}

export function createJobRunner(options: JobRunnerOptions): JobRunner {
  const pool = options.migrator;
  const lease = options.leaseSeconds ?? LEASE_SECONDS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function claim(startAfterMs = options.startAfterMs ?? 0): Promise<ClaimedJob[]> {
    const { rows } = await pool.query<ClaimedJob>(
      `UPDATE engine.jobs j SET claimed_until = now() + make_interval(secs => $1)
        WHERE (j.account_id, j.id) IN (
          SELECT x.account_id, x.id FROM engine.jobs x
           WHERE x.status = 'running' AND (x.claimed_until IS NULL OR x.claimed_until < now())
             AND x.created_at <= now() - make_interval(secs => $2::double precision / 1000)
           ORDER BY x.created_at LIMIT 10 FOR UPDATE SKIP LOCKED)
        RETURNING j.account_id, j.id, j.kind, j.step_tool, j.started_by, j.entry_id, j.principal_kind, j.principal_id, j.on_behalf_of,
          j.permission_version::text, j.surface, j.approval_id`,
      [lease, startAfterMs],
    );
    return rows;
  }

  function starterOf(job: ClaimedJob): TenantContext {
    const principal: TenantContext['principal'] = {
      kind: job.principal_kind as TenantContext['principal']['kind'],
      id: job.principal_id,
      ...(job.on_behalf_of === null ? {} : { onBehalfOf: job.on_behalf_of }),
    };
    return { accountId: job.account_id, subAccountId: null, principal, permissionVersion: Number(job.permission_version) };
  }

  const key = (job: ClaimedJob) => [job.account_id, job.id];

  async function settleItem(job: ClaimedJob, subAccountId: string, status: 'failed' | 'skipped', reason: string): Promise<void> {
    await pool.query(
      `UPDATE engine.job_items SET status = $4, reason = $5, finished_at = now() WHERE account_id = $1 AND job_id = $2 AND sub_account_id = $3 AND status = 'pending'`,
      [...key(job), subAccountId, status, reason],
    );
  }

  async function goneWhy(job: ClaimedJob, subAccountId: string): Promise<string | null> {
    const { rows } = await pool.query<{ name: string; deleted_at: Date | null; purged_at: Date | null; account_id: string }>(
      'SELECT name, deleted_at, purged_at, account_id FROM sub_accounts WHERE id = $1',
      [subAccountId],
    );
    const sub = rows[0];
    if (!sub || sub.account_id !== job.account_id) return 'This Sub-account is no longer in this Account, so it was skipped.';
    if (sub.purged_at !== null) return `${sub.name} was deleted for good, so it was skipped.`;
    if (sub.deleted_at !== null) return `${sub.name} is in the trash, so it was skipped.`;
    return null;
  }

  async function drive(job: ClaimedJob): Promise<void> {
    const opened = await pool.query(
      `INSERT INTO activity_log_open (account_id, entry_id)
       SELECT a.account_id, a.id FROM activity_log a
        WHERE a.account_id = $1 AND a.id = $2 AND a.sub_account_id IS NULL AND a.principal_kind = $3 AND a.principal_id = $4 AND a.on_behalf_of IS NOT DISTINCT FROM $5
       ON CONFLICT DO NOTHING`,
      [job.account_id, job.entry_id, job.principal_kind, job.principal_id, job.on_behalf_of],
    );
    void opened;
    for (;;) {
      if (stopped) return;
      const state = await pool.query<{ status: JobStatus }>('SELECT status FROM engine.jobs WHERE account_id = $1 AND id = $2', key(job));
      if (state.rows[0]?.status !== 'running') {
        await pool.query('UPDATE engine.jobs SET claimed_until = NULL WHERE account_id = $1 AND id = $2', key(job));
        if (state.rows[0]?.status === 'stopped') await close(job);
        return;
      }
      const next = await pool.query<{ sub_account_id: string; position: number }>(
        `SELECT sub_account_id, position FROM engine.job_items WHERE account_id = $1 AND job_id = $2 AND status = 'pending' ORDER BY position LIMIT 1`,
        key(job),
      );
      const item = next.rows[0];
      if (!item) {
        await pool.query(
          `UPDATE engine.jobs SET status = 'finished', finished_at = now(), updated_at = now(), claimed_until = NULL WHERE account_id = $1 AND id = $2 AND status = 'running'`,
          key(job),
        );
        await close(job);
        return;
      }
      const gone = await goneWhy(job, item.sub_account_id);
      if (gone !== null) {
        await settleItem(job, item.sub_account_id, 'skipped', gone);
        continue;
      }
      let failed: string;
      try {
        const result = await options.runtime().run(
          job.step_tool,
          { jobId: job.id, subAccountId: item.sub_account_id } satisfies JobStepInput,
          {
            tenant: starterOf(job),
            surface: job.surface as Surface,
            operationId: `job.${job.id}.${item.position}`,
            job: { entryId: job.entry_id, startedBy: job.started_by, ...(job.approval_id === null ? {} : { approved: true as const }) },
          },
        );
        failed = failureOf(result);
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error);
      }
      const after = await pool.query<{ item: JobItemStatus; job: JobStatus }>(
        `SELECT i.status AS item, j.status AS job FROM engine.job_items i JOIN engine.jobs j ON j.account_id = i.account_id AND j.id = i.job_id
          WHERE i.account_id = $1 AND i.job_id = $2 AND i.sub_account_id = $3`,
        [...key(job), item.sub_account_id],
      );
      if (after.rows[0]?.item === 'pending' && after.rows[0].job === 'running') await settleItem(job, item.sub_account_id, 'failed', failed);
      await pool.query('UPDATE engine.jobs SET claimed_until = now() + make_interval(secs => $3) WHERE account_id = $1 AND id = $2', [...key(job), lease]);
    }
  }

  async function close(job: ClaimedJob): Promise<void> {
    await pool.query('DELETE FROM activity_log_open WHERE account_id = $1 AND entry_id = $2', [job.account_id, job.entry_id]);
  }

  function queue(take: (delay?: number) => Promise<(() => Promise<void>)[]>) {
    const work = new Set<Promise<void>>();
    let taking: Promise<number> | undefined;

    async function poll(delay?: number, serial = false): Promise<number> {
      if (stopped) return 0;
      if (taking) return taking;
      taking = (async () => {
        const tasks = await take(delay);
        for (const task of tasks) {
          const run = task().catch((error: unknown) => {
            if (!stopped) options.onError?.(error);
          }).finally(() => work.delete(run));
          work.add(run);
          if (serial) await run;
        }
        return tasks.length;
      })().finally(() => { taking = undefined; });
      return taking;
    }

    async function settle() {
      await taking;
      await Promise.all([...work]);
    }

    return {
      poll,
      settle,
      async drain() {
        do {
          await settle();
        } while (await poll(0, true) || work.size);
      },
    };
  }

  const account = queue(async (delay) => (await claim(delay)).map((job) => () => drive(job)));
  const batches = (options.batchSources ?? []).map((source) =>
    queue(async () => (await source.claim(pool, lease)).map((job) => () => runScopedBatches(source, job, pool, options.runtime, () => stopped))),
  );
  const queues = [account, ...batches];

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      Promise.all(queues.map((q) => q.poll()))
        .catch((error: unknown) => {
          if (error instanceof Error && /after calling end|Connection terminated/.test(error.message)) stopped = true;
          if (!stopped) options.onError?.(error);
        })
        .finally(() => schedule(options.pollMs ?? 500));
    }, ms);
    timer.unref();
  };
  schedule(0);

  return {
    wake: () => schedule(0),
    async drain(which) {
      const selected = which === 'account' ? [account] : which === 'scoped' ? batches : queues;
      for (const q of selected) await q.drain();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await Promise.all(queues.map((q) => q.settle()));
    },
  };
}
