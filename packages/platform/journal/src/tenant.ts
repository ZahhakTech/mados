// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool, PoolClient } from 'pg';

const SKIPPED_SCHEMAS = new Set(['identity', 'recovery', 'engine', 'drizzle', 'information_schema', 'pg_catalog', 'pg_toast']);

const OUTBOX = /^public\.outbox_/;

export const NOT_RESTORED: Readonly<Record<string, string>> = {
  'public.users': 'identity is never rolled back',
  'public.account_user_roles': 'identity is never rolled back',
  'public.sub_account_user_roles': 'identity is never rolled back',
  'public.user_reach': 'identity is never rolled back',
  'public.activity_log': 'history stays as it is now (an erasure blanked it)',
  'public.activity_log_lines': 'history stays as it is now (an erasure blanked it)',
  'public.tool_operations': 'operation records of the gap are never answered again',
  'tenancy.app_access': "a key's or App's reach comes only from its live record",
  'tenancy.operator_access': "an Operator's approval is never restored",
  'tenancy.sub_account_moves': 'a move offered then is not offered again',
  'secrets.unsealed': 'plaintext waiting to be sealed by a migration',
  'wallet.reservation': 'a hold of the gap is never held again',
  'wallet.deferred_charge': 'a charge of the gap is never charged again',
  'wallet.permit': 'a permit of the gap is never used again',
};

export interface TenantRestoreResult {
  accountId: string;
  subAccountId: string | null;
  copied: Record<string, number>;
  rows: number;
  skipped: Record<string, string>;
  undeleted: boolean;
  held: { sends: number; steps: number; dues: number; jobs: number };
  journal: { applied: Record<string, number>; unapplied: Record<string, number> };
  dryRun: boolean;
}

interface TableInfo {
  name: string;
  columns: string[];
  hasSubAccount: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const quoted = (name: string): string => name.split('.').map((part) => `"${part.replace(/"/g, '""')}"`).join('.');

async function liveTables(db: PoolClient): Promise<Map<string, TableInfo & { rule: string | null }>> {
  const { rows } = await db.query<{ name: string; columns: string[]; has_sub: boolean; rule: string | null }>(
    `SELECT n.nspname || '.' || c.relname AS name,
            array_agg(a.attname::text ORDER BY a.attnum) FILTER (WHERE a.attgenerated = '') AS columns,
            bool_or(a.attname = 'sub_account_id') AS has_sub,
            (SELECT m.rule FROM tenancy.move_rules m WHERE m.relation IN (n.nspname || '.' || c.relname, n.nspname || '.*') ORDER BY m.relation = n.nspname || '.*' LIMIT 1) AS rule
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.oid AND x.attname = 'account_id' AND NOT x.attisdropped)
      GROUP BY n.nspname, c.relname
      ORDER BY 1`,
  );
  return new Map(rows.map((r) => [r.name, { name: r.name, columns: r.columns, hasSubAccount: r.has_sub, rule: r.rule }]));
}

async function backupColumns(db: PoolClient): Promise<Map<string, Set<string>>> {
  const { rows } = await db.query<{ name: string; columns: string[] }>(
    `SELECT n.nspname || '.' || c.relname AS name, array_agg(a.attname::text) AS columns
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      GROUP BY n.nspname, c.relname`,
  );
  return new Map(rows.map((r) => [r.name, new Set(r.columns)]));
}

export async function restoreTenant(options: { from: Pool; to: Pool; accountId: string; subAccountId?: string | null; dryRun?: boolean; batch?: number; onTable?: (table: string, copied: number) => void }): Promise<TenantRestoreResult> {
  const { accountId } = options;
  const subAccountId = options.subAccountId ?? null;
  if (!UUID.test(accountId) || (subAccountId !== null && !UUID.test(subAccountId))) throw new Error('an Account and a Sub-account are named by their ids');
  const account = `'${accountId}'::uuid`;
  const sub = subAccountId === null ? null : `'${subAccountId}'::uuid`;
  const batch = options.batch ?? 500;
  const source = await options.from.connect();
  const target = await options.to.connect();
  const result: TenantRestoreResult = { accountId, subAccountId, copied: {}, rows: 0, skipped: {}, undeleted: false, held: { sends: 0, steps: 0, dues: 0, jobs: 0 }, journal: { applied: {}, unapplied: {} }, dryRun: options.dryRun === true };
  try {
    const place = subAccountId === null
      ? (await source.query<{ deleted_at: Date | null }>('SELECT NULL::timestamptz AS deleted_at FROM public.accounts WHERE id = $1', [accountId])).rows[0]
      : (await source.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM public.sub_accounts WHERE id = $1 AND account_id = $2', [subAccountId, accountId])).rows[0];
    if (place === undefined) throw new Error(subAccountId === null ? `the backup holds no Account ${accountId}` : `the backup holds no Sub-account ${subAccountId} of Account ${accountId}`);
    if (subAccountId !== null) {
      const now = (await target.query<{ account_id: string }>('SELECT account_id FROM public.sub_accounts WHERE id = $1', [subAccountId])).rows[0];
      if (now !== undefined && now.account_id !== accountId) throw new Error(`Sub-account ${subAccountId} belongs to another Account now: it is not restored into ${accountId}`);
    }

    const tables = await liveTables(target);
    const inBackup = await backupColumns(source);
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await target.query('BEGIN');
    await target.query('SET CONSTRAINTS ALL DEFERRED');

    const own: { table: string; where: string }[] = [
      { table: 'public.accounts', where: `id = ${account}` },
      { table: 'public.sub_accounts', where: sub === null ? `account_id = ${account}` : `id = ${sub} AND account_id = ${account}` },
    ];
    const plan: { table: string; columns: string[]; where: string }[] = [];
    for (const step of own) {
      const columns = await columnsOf(target, step.table);
      const backup = inBackup.get(step.table);
      plan.push({ ...step, columns: columns.filter((c) => backup?.has(c) === true) });
    }
    for (const info of tables.values()) {
      if (info.name === 'public.sub_accounts') continue;
      const schema = info.name.split('.')[0] ?? '';
      const why = SKIPPED_SCHEMAS.has(schema)
        ? `${schema}: not restored`
        : (NOT_RESTORED[info.name] ?? (OUTBOX.test(info.name) ? 'the outbox: events of the gap are never delivered again' : info.rule === 'dropped' ? 'transient (its move rule drops it)' : null));
      if (why !== null) {
        result.skipped[info.name] = why;
        continue;
      }
      const backup = inBackup.get(info.name);
      if (backup === undefined) {
        result.skipped[info.name] = 'the backup has no such table';
        continue;
      }
      if (subAccountId !== null && !info.hasSubAccount) {
        result.skipped[info.name] = "the Account's own rows: a Sub-account's restore leaves them";
        continue;
      }
      const columns = info.columns.filter((c) => backup.has(c));
      plan.push({ table: info.name, columns, where: sub === null ? `account_id = ${account}` : `account_id = ${account} AND sub_account_id = ${sub}` });
    }

    for (const step of plan) {
      const n = await copyTable(source, target, step, batch);
      if (n > 0) {
        result.copied[step.table] = n;
        result.rows += n;
      }
      options.onTable?.(step.table, n);
    }
    await holdEngineWork(source, target, { account, sub, inBackup, batch, result });

    if (subAccountId !== null && place.deleted_at === null) {
      const back = await target.query(
        `UPDATE public.sub_accounts SET deleted_at = NULL, purged_at = NULL WHERE id = $1 AND account_id = $2 AND (deleted_at IS NOT NULL OR purged_at IS NOT NULL)`,
        [subAccountId, accountId],
      );
      result.undeleted = (back.rowCount ?? 0) > 0;
    }

    await target.query('SET CONSTRAINTS ALL IMMEDIATE');
    const replay = (await target.query<{ v: { applied: Record<string, number>; unapplied: Record<string, number> } }>('SELECT recovery.reapply_account($1) AS v', [accountId])).rows[0]?.v;
    result.journal = replay ?? { applied: {}, unapplied: {} };
    await target.query(options.dryRun === true ? 'ROLLBACK' : 'COMMIT');
    await source.query('COMMIT');
    return result;
  } catch (error) {
    await target.query('ROLLBACK').catch(() => undefined);
    await source.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    source.release();
    target.release();
  }
}

async function eachPage(source: PoolClient, sql: string, batch: number, take: (rows: Record<string, unknown>[]) => Promise<void>): Promise<void> {
  const cursor = `held_${Math.random().toString(36).slice(2, 10)}`;
  await source.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`);
  try {
    for (;;) {
      const { rows } = await source.query<{ row: Record<string, unknown> }>(`FETCH ${batch} FROM ${cursor}`);
      if (rows.length > 0) await take(rows.map((r) => r.row));
      if (rows.length < batch) break;
    }
  } finally {
    await source.query(`CLOSE ${cursor}`);
  }
}

async function holdEngineWork(
  source: PoolClient,
  target: PoolClient,
  options: { account: string; sub: string | null; inBackup: Map<string, Set<string>>; batch: number; result: TenantRestoreResult },
): Promise<void> {
  const { account, sub, batch, result } = options;
  const scope = (alias: string) => (sub === null ? `${alias}.account_id = ${account}` : `${alias}.account_id = ${account} AND ${alias}.sub_account_id = ${sub}`);
  const has = (table: string) => options.inBackup.has(table);
  if (has('engine.workflow_version')) {
    const live = await columnsOf(target, 'engine.workflow_version');
    const backup = options.inBackup.get('engine.workflow_version') ?? new Set<string>();
    const retiredAt = (await target.query<{ at: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`)).rows[0]?.at ?? null;
    const n = await copyTable(source, target, { table: 'engine.workflow_version', columns: live.filter((c) => backup.has(c)), where: scope('workflow_version'), map: (row) => ({ ...row, retired_at: row['retired_at'] ?? retiredAt }) }, batch);
    if (n > 0) result.copied['engine.workflow_version'] = n;
  }
  const hold = async (kind: 'sends' | 'steps' | 'dues', sql: string, insert: string) => {
    await eachPage(source, sql, batch, async (rows) => {
      const done = await target.query(insert, [JSON.stringify(rows)]);
      result.held[kind] += done.rowCount ?? 0;
    });
  };
  if (has('engine.dispatch')) {
    await hold(
      'sends',
      `SELECT to_jsonb(d) AS row FROM engine.dispatch d WHERE ${scope('d')} AND d.send_state = 0 AND d.outcome IS NULL`,
      `INSERT INTO engine.restored_work (sub_account_id, account_id, id, kind, row, what, charges)
       SELECT (r->>'sub_account_id')::uuid, (r->>'account_id')::uuid, (r->>'id')::uuid, 'send', r,
              left(format('Send a %s %s message', r->>'purpose', r->>'channel'), 300), r->>'reservation_id' IS NOT NULL
         FROM jsonb_array_elements($1::jsonb) r
        WHERE NOT EXISTS (SELECT 1 FROM engine.dispatch x WHERE x.sub_account_id = (r->>'sub_account_id')::uuid AND x.account_id = (r->>'account_id')::uuid AND x.id = (r->>'id')::uuid)
       ON CONFLICT DO NOTHING`,
    );
  }
  if (has('engine.pending')) {
    await hold(
      'steps',
      `SELECT to_jsonb(p) AS row FROM engine.pending p WHERE ${scope('p')} AND p.send_state = 0`,
      `INSERT INTO engine.restored_work (sub_account_id, account_id, id, kind, row, what)
       SELECT (r->>'sub_account_id')::uuid, (r->>'account_id')::uuid, (r->>'enrollment_id')::uuid, 'step', r,
              format('Run step %s of a workflow for its Enrollment', (r->>'step')::int + 1)
         FROM jsonb_array_elements($1::jsonb) r
        WHERE NOT EXISTS (SELECT 1 FROM engine.pending x WHERE x.sub_account_id = (r->>'sub_account_id')::uuid AND x.account_id = (r->>'account_id')::uuid AND x.enrollment_id = (r->>'enrollment_id')::uuid)
          AND NOT EXISTS (SELECT 1 FROM engine.history h WHERE h.sub_account_id = (r->>'sub_account_id')::uuid AND h.account_id = (r->>'account_id')::uuid
                            AND h.enrollment_id = (r->>'enrollment_id')::uuid AND h.seq >= (r->>'seq')::int)
       ON CONFLICT DO NOTHING`,
    );
  }
  if (has('engine.scheduled_event')) {
    await hold(
      'dues',
      `SELECT to_jsonb(e) AS row FROM engine.scheduled_event e WHERE ${scope('e')} AND e.event_id IS NULL`,
      `INSERT INTO engine.restored_work (sub_account_id, account_id, id, kind, row, what)
       SELECT (r->>'sub_account_id')::uuid, (r->>'account_id')::uuid, md5((r->>'sub_account_id') || ':' || (r->>'key'))::uuid, 'due', r,
              left(format('%s, due %s', r->>'type', to_char((r->>'run_at')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"')), 300)
         FROM jsonb_array_elements($1::jsonb) r
        WHERE NOT EXISTS (SELECT 1 FROM engine.scheduled_event x WHERE x.sub_account_id = (r->>'sub_account_id')::uuid AND x.account_id = (r->>'account_id')::uuid AND x.key = r->>'key')
       ON CONFLICT DO NOTHING`,
    );
  }
  if (sub === null && has('engine.jobs') && has('engine.job_items')) {
    const jobCols = (await columnsOf(target, 'engine.jobs')).filter((c) => options.inBackup.get('engine.jobs')?.has(c) === true);
    const itemCols = (await columnsOf(target, 'engine.job_items')).filter((c) => options.inBackup.get('engine.job_items')?.has(c) === true);
    result.held.jobs = await copyTable(source, target, { table: 'engine.jobs', columns: jobCols, where: `account_id = ${account} AND status IN ('running', 'paused')`, map: (row) => ({ ...row, status: 'paused', claimed_until: null }) }, batch);
    const items = await copyTable(source, target, { table: 'engine.job_items', columns: itemCols, where: `account_id = ${account} AND job_id IN (SELECT id FROM engine.jobs WHERE account_id = ${account} AND status IN ('running', 'paused'))` }, batch);
    if (items > 0) result.copied['engine.job_items'] = items;
  }
}

async function columnsOf(db: PoolClient, table: string): Promise<string[]> {
  const { rows } = await db.query<{ attname: string }>(`SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`, [table]);
  return rows.map((r) => r.attname);
}

async function copyTable(
  source: PoolClient,
  target: PoolClient,
  step: { table: string; columns: string[]; where: string; map?: (row: Record<string, unknown>) => Record<string, unknown> },
  batch: number,
): Promise<number> {
  if (step.columns.length === 0) return 0;
  const cols = step.columns.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
  const cursor = `restore_${Math.random().toString(36).slice(2, 10)}`;
  await source.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT to_jsonb(r) AS row FROM (SELECT ${cols} FROM ${quoted(step.table)} WHERE ${step.where}) r`);
  let copied = 0;
  try {
    for (;;) {
      const { rows } = await source.query<{ row: Record<string, unknown> }>(`FETCH ${batch} FROM ${cursor}`);
      if (rows.length === 0) break;
      const inserted = await target.query(
        `INSERT INTO ${quoted(step.table)} (${cols}) OVERRIDING SYSTEM VALUE
         SELECT ${cols} FROM jsonb_populate_recordset(NULL::${quoted(step.table)}, $1::jsonb)
         ON CONFLICT DO NOTHING`,
        [JSON.stringify(rows.map((r) => (step.map ? step.map(r.row) : r.row)))],
      );
      copied += inserted.rowCount ?? 0;
      if (rows.length < batch) break;
    }
  } finally {
    await source.query(`CLOSE ${cursor}`);
  }
  return copied;
}
