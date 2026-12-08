// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { APP_ROLE, MIGRATOR_ROLE, migrateDatabase, urlForRole } from '@mados/db';
import { WorkflowDefinition, maintain, type WorkflowDefinitionInput } from '@mados/engine';
import pg from 'pg';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const num = (key: string, fallback: number): number => {
  const value = Number(process.env[key] ?? fallback);
  return Number.isFinite(value) ? value : fallback;
};

export const FULL = {
  peakActionsPerSecond: 2_800,
  actionsPerDay: 71_700_000,
  subAccounts: 430_000,
  contactsPerSub: 86,
  historyDays: 90,
  keyDays: 8,
  outboxDays: 7,
  longWaits: 35_000_000,
  backlog: 2_500_000,
} as const;

export const MAIN_ACTIONS = 5;

export interface LoadConfig {
  scale: number;
  runners: number;
  pgCpus: number;
  pgMemoryGb: number;
  out: string;
}

export function loadConfig(): LoadConfig {
  const scale = num('ENGINE_LOAD_SCALE', 1);
  return {
    scale,
    runners: num('ENGINE_LOAD_RUNNERS', 4),
    pgCpus: num('ENGINE_LOAD_PG_CPUS', 12),
    pgMemoryGb: num('ENGINE_LOAD_PG_MEMORY_GB', 40),
    out: process.env['ENGINE_LOAD_OUT'] ?? path.join(HERE, '..', '.check', 'load', `engine-${new Date().toISOString().replace(/[:.]/g, '-')}`),
  };
}

export function sizes(scale: number) {
  const round = (n: number) => Math.max(1, Math.round(n * scale));
  const enrollmentsPerDay = round(FULL.actionsPerDay / MAIN_ACTIONS);
  return {
    subAccounts: Math.max(50, round(FULL.subAccounts)),
    historyPerDay: enrollmentsPerDay * MAIN_ACTIONS,
    enrollmentsPerDay,
    keysPerDay: enrollmentsPerDay,
    operationsPerDay: enrollmentsPerDay * 4,
    outboxPerDay: enrollmentsPerDay * 4,
    longWaits: round(FULL.longWaits),
    backlog: round(FULL.backlog),
  };
}

export function contactId(sub: number, index: number): string {
  const hex = (n: number, width: number) => n.toString(16).padStart(width, '0').slice(-width);
  return `${hex(sub, 8)}-0000-4000-8000-${hex(index, 12)}`;
}

const note = (body: string, tag: string) => ({ kind: 'tool' as const, tool: 'notes.add', input: { body, tags: [`${tag}:{{record.id}}`] } });
const sms = (text: string, purpose: 'transactional' | 'marketing') => ({
  kind: 'send' as const,
  tool: 'sample-messages.compose',
  input: { recordId: '{{record.id}}', to: '+15550100', text },
  purpose,
});

export function mainDefinition(trigger: string, tag: string): WorkflowDefinitionInput {
  return {
    format: 1,
    trigger: { event: trigger },
    steps: [note('e:{{enrollment.id}}:0', tag), sms('Thanks', 'transactional'), { kind: 'wait', seconds: 3 }, note('e:{{enrollment.id}}:3', tag), sms('News', 'marketing')],
  };
}

export const WORKFLOWS = {
  main: { trigger: 'load.lead', definition: mainDefinition('load.lead', 'c') },
  crash: { trigger: 'load.crash', definition: mainDefinition('load.crash', 'k') },
  long: {
    trigger: 'load.long',
    definition: { format: 1, trigger: { event: 'load.long' }, steps: [{ kind: 'wait', seconds: 14 * 86_400 }, note('long', 'l')] } as WorkflowDefinitionInput,
  },
  broadcast: {
    trigger: 'load.broadcast',
    definition: { format: 1, trigger: { event: 'load.broadcast' }, steps: [note('b:{{enrollment.id}}', 'b'), sms('Sale', 'marketing')] } as WorkflowDefinitionInput,
  },
} as const;

export interface Server {
  container: string;
  volume: string;
  port: number;
  admin: string;
  migrator: string;
  app: string;
}

export function docker(args: string[], options: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (options.allowFail) return '';
    throw error;
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

function postgresImage(): { image: string; initdbArgs: string } {
  const compose = readFileSync(path.join(HERE, '..', '..', 'compose.yaml'), 'utf8');
  const image = /image:\s*(postgres:\S+)/.exec(compose)?.[1];
  if (!image) throw new Error('compose.yaml names no postgres image');
  return { image, initdbArgs: /POSTGRES_INITDB_ARGS:\s*(.+)/.exec(compose)?.[1]?.trim() ?? '' };
}

export async function startServer(config: LoadConfig): Promise<Server> {
  const id = `${process.pid}-${Date.now().toString(36)}`;
  const container = `mados-load-${id}`;
  const volume = `mados-load-${id}`;
  const port = await freePort();
  const memGb = config.pgMemoryGb;
  const { image, initdbArgs } = postgresImage();
  docker(['volume', 'create', volume]);
  docker([
    'run', '--detach', '--name', container,
    '--network', 'host',
    '--shm-size', `${Math.max(1, Math.floor(memGb / 4))}g`,
    '--cpus', String(config.pgCpus),
    '--memory', `${memGb}g`,
    '--env', 'POSTGRES_USER=mados',
    '--env', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '--env', `POSTGRES_INITDB_ARGS=${initdbArgs}`,
    '--volume', `${volume}:/var/lib/postgresql/data`,
    image,
    'postgres',
    '-c', 'listen_addresses=127.0.0.1',
    '-c', `port=${port}`,
    '-c', `shared_buffers=${Math.floor(memGb / 4)}GB`,
    '-c', `effective_cache_size=${Math.floor((memGb * 3) / 4)}GB`,
    '-c', 'work_mem=16MB',
    '-c', 'maintenance_work_mem=1GB',
    '-c', 'max_connections=600',
    '-c', 'max_locks_per_transaction=256',
    '-c', 'synchronous_commit=on',
    '-c', 'fsync=on',
    '-c', 'full_page_writes=on',
    '-c', 'max_wal_size=16GB',
    '-c', 'checkpoint_timeout=15min',
    '-c', 'idle_in_transaction_session_timeout=60s',
    '-c', 'shared_preload_libraries=pg_stat_statements',
    '-c', 'pg_stat_statements.track_planning=on',
    '-c', `max_worker_processes=${Math.max(8, config.pgCpus)}`,
    '-c', `max_parallel_maintenance_workers=${Math.max(2, Math.floor(config.pgCpus / 2))}`,
  ]);
  const admin = `postgres://mados@127.0.0.1:${port}/mados`;
  const server = { container, volume, port, admin, migrator: urlForRole(admin, MIGRATOR_ROLE), app: urlForRole(admin, APP_ROLE) };
  try {
    await waitForServer(admin, 120_000);
    await query(admin, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  } catch (error) {
    stopServer(server);
    throw error;
  }
  return server;
}

export async function waitForServer(url: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      await query(url, 'SELECT 1');
      return;
    } catch (error) {
      if (Date.now() > until) throw error;
      await sleep(500);
    }
  }
}

export function stopServer(server: Server): void {
  docker(['rm', '--force', '--volumes', server.container], { allowFail: true });
  docker(['volume', 'rm', '--force', server.volume], { allowFail: true });
}

export async function query<T extends pg.QueryResultRow = Record<string, unknown>>(url: string, sql: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql, values)).rows;
  } finally {
    await client.end().catch(() => undefined);
  }
}

export interface SeedPlan {
  scale: number;
  contactsPerSub: number;
  subs: { id: string; accountId: string }[];
  sizes: ReturnType<typeof sizes>;
  seconds: Record<string, number>;
  rows: Record<string, number>;
  bytes: Record<string, number>;
}

async function inParallel(url: string, parallel: number, jobs: string[]): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query('SET synchronous_commit = off');
        for (;;) {
          const job = jobs[next++];
          if (job === undefined) return;
          await client.query(job);
        }
      } finally {
        await client.end().catch(() => undefined);
      }
    }),
  );
}

const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function seed(server: Server, config: LoadConfig, say: (line: string) => void): Promise<SeedPlan> {
  const s = sizes(config.scale);
  const seconds: Record<string, number> = {};
  const timed = async (name: string, fn: () => Promise<unknown>) => {
    const t0 = Date.now();
    await fn();
    seconds[name] = Math.round((Date.now() - t0) / 100) / 10;
    say(`seeded ${name} in ${seconds[name]} s`);
  };
  const admin = server.admin;
  await timed('migrations', () => migrateDatabase({ admin, migrator: server.migrator }));
  const parallel = Math.max(2, Math.min(12, config.pgCpus));

  await timed('sub-accounts', async () => {
    await query(
      admin,
      `CREATE TABLE public.load_subs AS
         SELECT n, gen_random_uuid() AS id, a.id AS account_id, a.brand_id
           FROM generate_series(0, $1 - 1) n
           JOIN (SELECT k, gen_random_uuid() AS id, gen_random_uuid() AS brand_id FROM generate_series(0, ($1 - 1) / 100) k) a ON a.k = n / 100`,
      [s.subAccounts],
    );
    await query(admin, 'ALTER TABLE public.load_subs ADD PRIMARY KEY (n)');
    await query(admin, `INSERT INTO accounts (id, name, kind) SELECT DISTINCT account_id, 'Load agency', 'agency' FROM public.load_subs`);
    await query(admin, `INSERT INTO brands (account_id, id, name, is_default) SELECT DISTINCT account_id, brand_id, 'Load', true FROM public.load_subs`);
    await query(admin, `INSERT INTO sub_accounts (id, account_id, brand_id, name) SELECT id, account_id, brand_id, 'S' || (n + 1) FROM public.load_subs ORDER BY n`);
  });

  await timed('workflows', async () => {
    const role = JSON.stringify({ builtIn: 'admin' });
    for (const [name, w] of Object.entries(WORKFLOWS)) {
      const definition = JSON.stringify(WorkflowDefinition.parse(w.definition));
      const where = name === 'broadcast' ? 'WHERE n = 0' : '';
      await query(admin, `ALTER TABLE public.load_subs ADD COLUMN ${name}_version uuid`);
      await query(
        admin,
        `UPDATE public.load_subs SET ${name}_version = gen_random_uuid() ${where}`,
      );
      await query(
        admin,
        `SELECT count(engine.publish(id, account_id, gen_random_uuid(), ${name}_version, $1::jsonb, $2, $3::jsonb, NULL))
           FROM public.load_subs ${where}`,
        [definition, w.trigger, role],
      );
    }
    await query(admin, 'INSERT INTO engine.fair_clock (sub_account_id, account_id) SELECT id, account_id FROM public.load_subs ON CONFLICT DO NOTHING');
  });

  const now = Date.now();
  await timed('partitions', async () => {
    await maintainOn(server);
    await query(admin, `SELECT engine.ensure_day_partitions('history', $1::date, $2::date)`, [dayOf(now - (FULL.historyDays - 1) * DAY_MS), dayOf(now)]);
    await query(admin, `SELECT engine.ensure_day_partitions('enrollment', $1::date, $2::date)`, [dayOf(now - (FULL.historyDays - 1) * DAY_MS), dayOf(now)]);
    await query(admin, `SELECT engine.ensure_day_partitions('enrollment_key', $1::date, $2::date)`, [dayOf(now - FULL.keyDays * DAY_MS), dayOf(now)]);
  });

  const pickN = `least(${s.subAccounts} - 1, floor(power(${s.subAccounts} + 1, random()))::int - 1)`;
  const chunk = 250_000;
  const chunks = (total: number) => Array.from({ length: Math.ceil(total / chunk) }, (_, i) => Math.min(chunk, total - i * chunk));

  await timed('history and enrollments', async () => {
    const jobs: string[] = [];
    for (let d = 1; d <= FULL.historyDays - 1; d++) {
      const day = dayOf(now - d * DAY_MS);
      const startMs = Date.parse(`${day}T00:00:00Z`);
      for (const size of chunks(s.enrollmentsPerDay)) {
        jobs.push(`
          WITH e AS MATERIALIZED (
            SELECT gen_random_uuid() AS id, gen_random_uuid() AS event_id, l.id AS sub, l.account_id AS acc, l.main_version AS version,
                   to_timestamp(${startMs / 1000} + random() * 86000) AS at, l.n
              FROM generate_series(1, ${size}) g JOIN public.load_subs l ON l.n = ${pickN}
          ), h AS (
            INSERT INTO engine.history (day, sub_account_id, account_id, enrollment_id, seq, workflow_version_id, step, kind, outcome, attempts, due_at, claimed_at, finished_at, detail)
            SELECT '${day}'::date, e.sub, e.acc, e.id, st, e.version, st,
                   CASE WHEN st IN (1, 4) THEN 2 WHEN st = 2 THEN 3 ELSE 1 END,
                   CASE WHEN st IN (1, 4) THEN 2 ELSE 1 END, 1,
                   e.at + st * interval '1 second', e.at + st * interval '1 second' + interval '50 ms', e.at + st * interval '1 second' + interval '80 ms',
                   CASE WHEN st IN (1, 4) THEN jsonb_build_object('ref', e.id::text || ':' || st, 'providerId', 'm' || st)
                        WHEN st IN (0, 3) THEN jsonb_build_object('output', jsonb_build_object('id', e.event_id, 'body', 'e:' || e.id || ':' || st)) END
              FROM e CROSS JOIN generate_series(0, 4) st
          )
          INSERT INTO engine.enrollment (day, sub_account_id, account_id, id, workflow_id, workflow_version_id, record_id, event_id, started_by, started_at)
          SELECT '${day}'::date, e.sub, e.acc, e.id, v.workflow_id, e.version, gen_random_uuid(), e.event_id,
                 jsonb_build_object('kind', 'trigger', 'eventId', e.event_id, 'type', 'load.lead'), e.at
            FROM e JOIN engine.workflow_version v ON v.account_id = e.acc AND v.id = e.version`);
      }
    }
    await inParallel(admin, parallel, jobs);
  });

  await timed('enrollment keys and operations', async () => {
    const jobs: string[] = [];
    for (let d = 0; d < FULL.keyDays; d++) {
      const day = dayOf(now - (d + 1) * DAY_MS);
      const startMs = Date.parse(`${day}T00:00:00Z`);
      for (const size of chunks(s.keysPerDay)) {
        jobs.push(`
          INSERT INTO engine.enrollment_key (day, sub_account_id, account_id, event_id, workflow_id, enrollment_id)
          SELECT '${day}'::date, l.id, l.account_id, gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
            FROM generate_series(1, ${size}) g JOIN public.load_subs l ON l.n = ${pickN}`);
      }
      for (const size of chunks(s.operationsPerDay)) {
        jobs.push(`
          INSERT INTO tool_operations (account_id, sub_account_id, principal_kind, principal_id, operation_id, tool, input_hash, state, result, created_at, expires_at)
          SELECT l.account_id, l.id, 'workflow', l.main_version::text, 'wf.' || gen_random_uuid() || '.' || (g % 5), 'notes.add', md5(g::text), 'done',
                 jsonb_build_object('ok', true), t, t + interval '8 days'
            FROM generate_series(1, ${size}) g JOIN public.load_subs l ON l.n = ${pickN}
            CROSS JOIN LATERAL (SELECT to_timestamp(${startMs / 1000} + random() * 86000) AS t) x`);
      }
    }
    await inParallel(admin, parallel, jobs);
  });

  await timed('outbox', async () => {
    const jobs: string[] = [];
    for (let d = 0; d < FULL.outboxDays; d++) {
      const startMs = Date.parse(`${dayOf(now - (d + 1) * DAY_MS)}T00:00:00Z`);
      for (const size of chunks(s.outboxPerDay)) {
        jobs.push(`
          INSERT INTO outbox_events (event_id, account_id, sub_account_id, kind, record_kind, record_id, record_version, event_type, schema_version, data, created_at)
          SELECT gen_random_uuid(), l.account_id, l.id, 'change', 'note', gen_random_uuid(), 1, NULL, NULL, NULL, to_timestamp(${startMs / 1000} + random() * 86000)
            FROM generate_series(1, ${size}) g JOIN public.load_subs l ON l.n = ${pickN}`);
      }
    }
    await inParallel(admin, parallel, jobs);
  });

  await timed('long waits', async () => {
    const jobs = chunks(s.longWaits).map(
      (size) => `
        WITH e AS MATERIALIZED (
          SELECT gen_random_uuid() AS id, gen_random_uuid() AS event_id, l.id AS sub, l.account_id AS acc, l.long_version AS version,
                 now() - random() * interval '14 days' AS started
            FROM generate_series(1, ${size}) g JOIN public.load_subs l ON l.n = ${pickN}
        ), p AS (
          INSERT INTO engine.pending (sub_account_id, account_id, enrollment_id, workflow_version_id, event_id, record_id, step, seq, state, run_at, enrolled_at)
          SELECT sub, acc, id, version, event_id, gen_random_uuid(), 1, 1, 0, started + interval '14 days' + interval '3 days', started FROM e
        )
        INSERT INTO engine.enrollment (day, sub_account_id, account_id, id, workflow_id, workflow_version_id, record_id, event_id, started_by, started_at)
        SELECT (started AT TIME ZONE 'UTC')::date, e.sub, e.acc, e.id, v.workflow_id, e.version, NULL, e.event_id,
               jsonb_build_object('kind', 'trigger', 'eventId', e.event_id, 'type', 'load.long'), e.started
          FROM e JOIN engine.workflow_version v ON v.account_id = e.acc AND v.id = e.version`,
    );
    await inParallel(admin, parallel, jobs);
  });

  await timed('vacuum analyze', () => inParallel(admin, parallel, ['engine.pending', 'engine.history', 'engine.enrollment', 'engine.enrollment_key', 'tool_operations', 'outbox_events', 'notes', 'sub_accounts', 'engine.fair_clock', 'engine.workflow_version'].map((t) => `VACUUM ANALYZE ${t}`)));

  const subs = await query<{ id: string; account_id: string }>(admin, 'SELECT id, account_id FROM public.load_subs ORDER BY n');
  const plan: SeedPlan = {
    scale: config.scale,
    contactsPerSub: FULL.contactsPerSub,
    subs: subs.map((r) => ({ id: r.id, accountId: r.account_id })),
    sizes: s,
    seconds,
    rows: await tableRows(admin),
    bytes: await tableBytes(admin),
  };
  writeFileSync(path.join(config.out, 'plan.json'), JSON.stringify(plan));
  writeFileSync(path.join(config.out, 'seed.json'), JSON.stringify({ ...plan, subs: plan.subs.length }, null, 2));
  return plan;
}

export async function seedBacklog(server: Server, plan: SeedPlan): Promise<number> {
  const total = plan.sizes.backlog;
  const n = plan.subs.length;
  const pickN = `least(${n} - 1, floor(power(${n} + 1, random()))::int - 1)`;
  const jobs = Array.from({ length: Math.ceil(total / 100_000) }, (_, i) => Math.min(100_000, total - i * 100_000)).map(
    (size) => `
      WITH e AS MATERIALIZED (
        SELECT gen_random_uuid() AS id, gen_random_uuid() AS event_id, l.id AS sub, l.account_id AS acc, l.main_version AS version, l.n
          FROM generate_series(1, ${size}) g JOIN public.load_subs l ON l.n = ${pickN}
      ), p AS (
        INSERT INTO engine.pending (sub_account_id, account_id, enrollment_id, workflow_version_id, event_id, record_id, step, seq, state, run_at)
        SELECT sub, acc, id, version, event_id, ('ffffffff-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, 0, 0, 0, now() - random() * interval '10 minutes' FROM e
      )
      INSERT INTO engine.enrollment (day, sub_account_id, account_id, id, workflow_id, workflow_version_id, record_id, event_id, started_by)
      SELECT (now() AT TIME ZONE 'UTC')::date, e.sub, e.acc, e.id, v.workflow_id, e.version, NULL, e.event_id,
             jsonb_build_object('kind', 'trigger', 'eventId', e.event_id, 'type', 'load.lead')
        FROM e JOIN engine.workflow_version v ON v.account_id = e.acc AND v.id = e.version`,
  );
  await inParallel(server.admin, 8, jobs);
  return total;
}

export async function maintainOn(server: Server): Promise<void> {
  const pool = new pg.Pool({ connectionString: server.migrator, max: 1 });
  try {
    await maintain(pool);
  } finally {
    await pool.end();
  }
}

export async function tableRows(url: string): Promise<Record<string, number>> {
  const rows = await query<{ name: string; n: string }>(
    url,
    `SELECT t.name, (SELECT coalesce(sum(greatest(c.reltuples, 0)), 0)::bigint FROM pg_class c
                      WHERE c.relkind <> 'p' AND (c.oid = t.name::regclass OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = t.name::regclass))) AS n
       FROM unnest(ARRAY['engine.pending', 'engine.history', 'engine.enrollment', 'engine.enrollment_key', 'tool_operations', 'outbox_events', 'notes', 'activity_log', 'sub_accounts']) AS t(name)`,
  );
  return Object.fromEntries(rows.map((r) => [r.name, Number(r.n)]));
}

export async function tableBytes(url: string): Promise<Record<string, number>> {
  const rows = await query<{ name: string; bytes: string }>(
    url,
    `SELECT t.name, (SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint FROM pg_class c
                      WHERE c.oid = t.name::regclass OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = t.name::regclass)) AS bytes
       FROM unnest(ARRAY['engine.pending', 'engine.history', 'engine.enrollment', 'engine.enrollment_key', 'tool_operations', 'outbox_events', 'notes', 'activity_log']) AS t(name)
     UNION ALL SELECT 'database', pg_database_size(current_database())`,
  );
  return Object.fromEntries(rows.map((r) => [r.name, Number(r.bytes)]));
}

export interface Fleet {
  provider: ChildProcess;
  providerUrl: string;
  runners: Map<string, Supervised>;
  stop(): Promise<void>;
}

export interface Supervised {
  name: string;
  current(): ChildProcess | null;
  stop(): Promise<void>;
}

function logTo(out: string, name: string) {
  mkdirSync(out, { recursive: true });
  return createWriteStream(path.join(out, `${name}.log`), { flags: 'a' });
}

export function supervise(name: string, file: string, args: string[], env: NodeJS.ProcessEnv, out: string): Supervised {
  const stream = logTo(out, name);
  let child: ChildProcess | null = null;
  let stopped = false;
  const start = () => {
    if (stopped) return;
    child = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.pipe(stream, { end: false });
    child.stderr?.pipe(stream, { end: false });
    child.on('exit', (code, signal) => {
      stream.write(`${JSON.stringify({ t: Date.now(), ev: 'exit', code, signal })}\n`);
      child = null;
      if (!stopped) setTimeout(start, 500);
    });
  };
  start();
  return {
    name,
    current: () => child,
    async stop() {
      stopped = true;
      const c = child;
      if (!c) return;
      c.kill('SIGTERM');
      const until = Date.now() + 30_000;
      while (child && Date.now() < until) await sleep(100);
      child?.kill('SIGKILL');
    },
  };
}

export async function startFleet(server: Server, config: LoadConfig, faults: Record<string, string> = {}): Promise<Fleet> {
  const port = await freePort();
  const providerUrl = `http://127.0.0.1:${port}`;
  const provider = spawn(process.execPath, [path.join(HERE, 'engine-provider.ts')], { env: { ...process.env, PORT: String(port), ...faults }, stdio: ['ignore', 'pipe', 'pipe'] });
  const stream = logTo(config.out, 'provider');
  provider.stdout.pipe(stream);
  provider.stderr.pipe(stream);
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${providerUrl}/lookup?ref=x`)).ok) break;
    } catch {
      await sleep(100);
    }
  }
  const runners = new Map<string, Supervised>();
  for (let i = 1; i <= config.runners; i++) {
    const name = `w${i}`;
    runners.set(
      name,
      supervise(name, path.join(HERE, 'engine-runner.ts'), [name], { LOAD_MIGRATOR_URL: server.migrator, LOAD_APP_URL: server.app, LOAD_PROVIDER_URL: providerUrl }, config.out),
    );
  }
  return {
    provider,
    providerUrl,
    runners,
    async stop() {
      await Promise.all([...runners.values()].map((r) => r.stop()));
      provider.kill('SIGTERM');
    },
  };
}

export async function runLoad(server: Server, config: LoadConfig, env: Record<string, string | number>): Promise<{ eventsFile: string; summary: Record<string, unknown> }> {
  const label = String(env['label'] ?? 'load');
  const eventsFile = path.join(config.out, `${label}-events.txt`);
  const stream = logTo(config.out, `${label}-loadgen`);
  const child = spawn(process.execPath, [path.join(HERE, 'engine-loadgen.ts')], {
    env: {
      ...process.env,
      LOAD_MIGRATOR_URL: server.migrator,
      LOAD_PLAN_FILE: path.join(config.out, 'plan.json'),
      LOAD_EVENTS_FILE: eventsFile,
      ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let last = '';
  child.stdout.on('data', (d: Buffer) => {
    stream.write(d);
    const text = String(d);
    if (text.includes('loadgen_done')) last = text;
  });
  child.stderr.pipe(stream);
  const code = await new Promise<number>((resolve) => child.on('exit', (c) => resolve(c ?? 1)));
  if (code !== 0) throw new Error(`the load generator exited with ${code}; see ${label}-loadgen.log`);
  const line = last.split('\n').find((l) => l.includes('loadgen_done')) ?? '{}';
  return { eventsFile, summary: JSON.parse(line) as Record<string, unknown> };
}

export async function drain(server: Server, ms: number): Promise<number> {
  const until = Date.now() + ms;
  for (;;) {
    let left = -1;
    try {
      const rows = await query<{ n: number }>(server.admin, `SELECT count(*)::int AS n FROM engine.pending WHERE run_at < now() + interval '1 day'`);
      left = rows[0]?.n ?? -1;
    } catch {
    }
    if (left === 0 || Date.now() > until) return left;
    await sleep(2_000);
  }
}

export interface Rate {
  buckets: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  series: number[];
}

export async function actionRate(server: Server, fromMs: number, toMs: number): Promise<Rate> {
  const rows = await query<{ t: number; n: number }>(
    server.admin,
    `SELECT floor(extract(epoch FROM finished_at) / 10)::bigint * 10 AS t, count(*)::int AS n
       FROM engine.history WHERE finished_at >= to_timestamp($1) AND finished_at < to_timestamp($2) GROUP BY 1 ORDER BY 1`,
    [Math.ceil(fromMs / 10_000) * 10, Math.floor(toMs / 10_000) * 10],
  );
  const series = rows.map((r) => r.n / 10);
  const sorted = [...series].sort((a, b) => a - b);
  const mid = sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.ceil((sorted.length - 1) / 2)]!) / 2 : 0;
  return {
    buckets: series.length,
    mean: Math.round(series.reduce((a, b) => a + b, 0) / Math.max(1, series.length)),
    median: Math.round(mid),
    min: Math.round(sorted[0] ?? 0),
    max: Math.round(sorted[sorted.length - 1] ?? 0),
    series,
  };
}

export interface Delays {
  steps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export async function startDelays(server: Server, fromMs: number, toMs: number, where: string, values: unknown[] = []): Promise<Delays> {
  const rows = await query<{ steps: number; p50: number; p95: number; p99: number; max: number }>(
    server.admin,
    `SELECT count(*)::int AS steps,
            coalesce(percentile_cont(0.5) WITHIN GROUP (ORDER BY d), 0)::float8 AS p50,
            coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY d), 0)::float8 AS p95,
            coalesce(percentile_cont(0.99) WITHIN GROUP (ORDER BY d), 0)::float8 AS p99,
            coalesce(max(d), 0)::float8 AS max
       FROM (SELECT extract(epoch FROM claimed_at - due_at) AS d FROM engine.history h
              WHERE finished_at >= to_timestamp($1) AND finished_at < to_timestamp($2) AND ${where}) x`,
    [fromMs / 1000, toMs / 1000, ...values],
  );
  const r = rows[0] ?? { steps: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const round = (n: number) => Math.round(n * 100) / 100;
  return { steps: r.steps, p50: round(r.p50), p95: round(r.p95), p99: round(r.p99), max: round(r.max) };
}

export async function counters(server: Server) {
  const rows = await query<{ commits: string; wal: string; dead: string; vacuums: string }>(
    server.admin,
    `SELECT (SELECT sum(xact_commit) FROM pg_stat_database)::bigint AS commits,
            pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::bigint AS wal,
            (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relid = 'engine.pending'::regclass)::bigint AS dead,
            (SELECT autovacuum_count FROM pg_stat_user_tables WHERE relid = 'engine.pending'::regclass)::bigint AS vacuums`,
  );
  const r = rows[0];
  return { commits: Number(r?.commits ?? 0), walBytes: Number(r?.wal ?? 0), pendingDead: Number(r?.dead ?? 0), pendingVacuums: Number(r?.vacuums ?? 0) };
}

export async function topStatements(server: Server): Promise<unknown[]> {
  return query(
    server.admin,
    `SELECT round(total_exec_time)::bigint AS ms, round(total_plan_time)::bigint AS plan_ms, calls, plans, round((total_exec_time / greatest(calls, 1))::numeric, 3) AS ms_per_call,
            round((total_plan_time / greatest(plans, 1))::numeric, 3) AS plan_ms_per_plan,
            left(regexp_replace(query, '\\s+', ' ', 'g'), 200) AS query
       FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 25`,
  );
}

export function cpuSeconds(server: Server): { postgres: number; machine: number; idle: number } {
  const usage = docker(['exec', server.container, 'cat', '/sys/fs/cgroup/cpu.stat'], { allowFail: true });
  const usec = Number(/usage_usec (\d+)/.exec(usage)?.[1] ?? 0);
  const stat = existsSync('/proc/stat') ? readFileSync('/proc/stat', 'utf8').split('\n')[0] ?? '' : '';
  const fields = stat.trim().split(/\s+/).slice(1).map(Number);
  const total = fields.reduce((a, b) => a + b, 0) / 100;
  const idle = ((fields[3] ?? 0) + (fields[4] ?? 0)) / 100;
  return { postgres: usec / 1e6, machine: total, idle };
}

export interface CrashCheck {
  pass: boolean;
  generated: number;
  missingEnrollments: number;
  doubleEnrollments: number;
  unfinished: number;
  contacts: { checked: number; mismatched: number; effectsMissing: number; effectsExtra: number };
  effects: { once: number; lost: number; doubled: number; withoutOneEntry: number };
  sends: {
    received: number;
    once: number;
    repeated: number;
    refused: number;
    unknown: number;
    noRecord: number;
    sentButRecordedNotSent: number;
    recordedSentNotReceived: number;
  };
  reclaimedSteps: number;
  anomalies: unknown[];
}

const OUT_SENT = new Set([2, 5, 6]);

export async function checkCrash(server: Server, eventsFile: string, providerUrl: string): Promise<CrashCheck> {
  const contactOf = new Map<string, string>();
  for (const line of readFileSync(eventsFile, 'utf8').split('\n')) {
    const [eventId, contact] = line.split(',');
    if (eventId && contact) contactOf.set(eventId, contact);
  }
  const expected = new Map<string, number>();
  for (const contact of contactOf.values()) expected.set(contact, (expected.get(contact) ?? 0) + 2);
  const notesByContact = new Map<string, number>();
  for (const r of await query<{ tag: string; n: number }>(server.admin, `SELECT t AS tag, count(*)::int AS n FROM notes, unnest(tags) t WHERE t LIKE 'k:%' GROUP BY t`)) {
    notesByContact.set(r.tag.slice(2), r.n);
  }
  let mismatched = 0;
  let effectsMissing = 0;
  let effectsExtra = 0;
  for (const [contact, want] of expected) {
    const got = notesByContact.get(contact) ?? 0;
    if (got === want) continue;
    mismatched++;
    if (got < want) effectsMissing += want - got;
    else effectsExtra += got - want;
  }

  const keys = await query<{ event_id: string; enrollment_id: string }>(
    server.admin,
    `SELECT k.event_id, k.enrollment_id FROM engine.enrollment_key k
       JOIN engine.workflow_version v ON v.account_id = k.account_id AND v.workflow_id = k.workflow_id AND v.trigger_event = 'load.crash'`,
  );
  const byEvent = new Map<string, string[]>();
  for (const k of keys) byEvent.set(k.event_id, [...(byEvent.get(k.event_id) ?? []), k.enrollment_id]);
  const missingEnrollments = [...contactOf.keys()].filter((e) => !byEvent.has(e)).length;
  const doubleEnrollments = [...byEvent.values()].filter((v) => v.length > 1).length;
  const enrollments = keys.map((k) => k.enrollment_id);

  const notes = new Map<string, number>();
  for (const r of await query<{ body: string; n: number }>(server.admin, `SELECT body, count(*)::int AS n FROM notes WHERE body LIKE 'e:%' AND tags[1] LIKE 'k:%' GROUP BY body`)) {
    notes.set(r.body, r.n);
  }
  const entries = new Map<string, number>();
  for (const r of await query<{ body: string; n: number }>(
    server.admin,
    `SELECT l.after->>'body' AS body, count(*)::int AS n FROM activity_log e
       JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.action = 'notes.add' AND l.after->>'body' LIKE 'e:%' GROUP BY 1`,
  )) {
    entries.set(r.body, r.n);
  }
  const history = new Map<string, Map<number, { outcome: number; attempts: number }>>();
  for (const r of await query<{ enrollment_id: string; step: number; outcome: number; attempts: number }>(
    server.admin,
    `SELECT h.enrollment_id, h.step, h.outcome, h.attempts FROM engine.history h
       JOIN engine.workflow_version v ON v.account_id = h.account_id AND v.id = h.workflow_version_id AND v.trigger_event = 'load.crash'`,
  )) {
    let m = history.get(r.enrollment_id);
    if (!m) history.set(r.enrollment_id, (m = new Map<number, { outcome: number; attempts: number }>()));
    m.set(r.step, { outcome: r.outcome, attempts: r.attempts });
  }
  const unknown = new Set((await query<{ ref: string }>(server.admin, 'SELECT ref FROM engine.unknown_outcome')).map((r) => r.ref));
  const received = (await (await fetch(`${providerUrl}/dump`)).json()) as Record<string, number[]>;

  const result: CrashCheck = {
    pass: false,
    generated: contactOf.size,
    missingEnrollments,
    doubleEnrollments,
    unfinished: 0,
    contacts: { checked: expected.size, mismatched, effectsMissing, effectsExtra },
    effects: { once: 0, lost: 0, doubled: 0, withoutOneEntry: 0 },
    sends: { received: 0, once: 0, repeated: 0, refused: 0, unknown: 0, noRecord: 0, sentButRecordedNotSent: 0, recordedSentNotReceived: 0 },
    reclaimedSteps: 0,
    anomalies: [],
  };
  const refs = new Set<string>();
  for (const e of enrollments) {
    for (const step of [0, 3]) {
      const n = notes.get(`e:${e}:${step}`) ?? 0;
      if ((entries.get(`e:${e}:${step}`) ?? 0) !== n) result.effects.withoutOneEntry++;
      if (n === 1) result.effects.once++;
      else if (n === 0) result.effects.lost++;
      else result.effects.doubled++;
    }
    const h = history.get(e);
    if (!h || h.size !== MAIN_ACTIONS) result.unfinished++;
    for (const s of h?.values() ?? []) if (s.attempts > 1) result.reclaimedSteps++;
    for (const step of [1, 4]) {
      const ref = `${e}:${step}`;
      refs.add(ref);
      const n = received[ref]?.length ?? 0;
      const outcome = h?.get(step)?.outcome;
      const recordedSent = outcome !== undefined && OUT_SENT.has(outcome);
      let bad = n > 1;
      if (n >= 1 && !recordedSent) {
        result.sends.sentButRecordedNotSent++;
        bad = true;
      }
      if (n === 0 && recordedSent) {
        result.sends.recordedSentNotReceived++;
        bad = true;
      }
      if (n === 1) result.sends.once++;
      else if (n === 0 && outcome === 3) result.sends.refused++;
      else if (n === 0 && outcome === 4 && unknown.has(ref)) result.sends.unknown++;
      else if (n === 0 && !recordedSent) {
        result.sends.noRecord++;
        bad = true;
      }
      if (bad && result.anomalies.length < 50) result.anomalies.push({ ref, step, received: received[ref] ?? [], outcome, attempts: h?.get(step)?.attempts });
    }
  }
  result.sends.received = Object.keys(received).filter((ref) => refs.has(ref)).length;
  result.sends.repeated = Object.entries(received).filter(([ref, times]) => refs.has(ref) && times.length > 1).length;
  result.pass =
    missingEnrollments === 0 &&
    doubleEnrollments === 0 &&
    result.unfinished === 0 &&
    mismatched === 0 &&
    result.effects.lost === 0 &&
    result.effects.doubled === 0 &&
    result.effects.withoutOneEntry === 0 &&
    result.sends.repeated === 0 &&
    result.sends.noRecord === 0 &&
    result.sends.sentButRecordedNotSent === 0 &&
    result.sends.recordedSentNotReceived === 0;
  return result;
}

export interface ChaosPlan {
  durationS: number;
  pauses: number;
  pauseS: number;
  pauseStartS: number;
  pauseEveryS: number;
  freezesAtS: number[];
  kills: boolean;
  postgresKillAtS: number;
  gracefulAtS: number;
  postgresRestartAtS: number;
}

export async function chaos(server: Server, fleet: Fleet, plan: ChaosPlan, say: (line: string) => void): Promise<string[]> {
  const log: string[] = [];
  const t0 = Date.now();
  const el = () => Math.round((Date.now() - t0) / 1000);
  const note = (line: string) => {
    const entry = `t=${el()} ${line}`;
    log.push(entry);
    say(`chaos ${entry}`);
  };
  const held = new Set<string>();
  const names = [...fleet.runners.keys()];
  const pidOf = (name: string) => fleet.runners.get(name)?.current()?.pid;
  const until = async (s: number) => {
    while (el() < s) await sleep(250);
  };
  const childrenOf = (pid: number) =>
    execFileSync('ps', ['-o', 'pid=', '--ppid', String(pid)], { encoding: 'utf8' })
      .split('\n')
      .map((l) => Number(l.trim()))
      .filter((n) => n > 0);
  const signal = (pid: number | undefined, sig: NodeJS.Signals | 0) => {
    if (!pid) return false;
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  };

  const pauses = (async () => {
    for (let k = 0; k < plan.pauses; k++) {
      await until(plan.pauseStartS + k * plan.pauseEveryS);
      const name = names[k % names.length] ?? 'w1';
      held.add(name);
      const pid = pidOf(name);
      if (k % 2 === 0) {
        note(`pause ${k + 1}: SIGSTOP ${name} pid=${pid} alone for ${plan.pauseS}s`);
        signal(pid, 'SIGSTOP');
        await sleep(plan.pauseS * 1000);
        note(signal(pid, 'SIGCONT') ? `SIGCONT ${name}: it was still alive` : `${name} pid=${pid} is gone (killed by its watchdog)`);
      } else {
        const kids = pid ? childrenOf(pid) : [];
        note(`pause ${k + 1}: SIGSTOP ${name} pid=${pid} and its watchdog ${kids.join(' ')} for ${plan.pauseS}s`);
        for (const kid of kids) signal(kid, 'SIGSTOP');
        signal(pid, 'SIGSTOP');
        await sleep(plan.pauseS * 1000);
        for (const kid of kids) signal(kid, 'SIGCONT');
        note(signal(pid, 'SIGCONT') ? `SIGCONT ${name} and its watchdog: both woke` : `${name} pid=${pid} is gone`);
      }
      held.delete(name);
    }
  })();

  const freezes = (async () => {
    let i = 0;
    for (const at of plan.freezesAtS) {
      await until(at);
      const name = names.find((n) => !held.has(n)) ?? 'w1';
      held.add(name);
      const pid = pidOf(name);
      i++;
      note(`freeze ${i}: ${name} pid=${pid} blocks its event loop right after its next passed lease check`);
      signal(pid, 'SIGUSR2');
      void sleep(105_000).then(() => {
        note(signal(pid, 0) ? `${name} pid=${pid} is still alive after its freeze` : `${name} pid=${pid} is gone (killed by its watchdog)`);
        held.delete(name);
      });
    }
  })();

  const kills = (async () => {
    if (!plan.kills) return;
    let pgKill = false;
    let graceful = false;
    let pgRestart = false;
    while (el() < plan.durationS - 30) {
      await sleep((15 + Math.floor(Math.random() * 16)) * 1000);
      const t = el();
      if (!pgKill && t >= plan.postgresKillAtS) {
        pgKill = true;
        note('postgres kill -9');
        docker(['kill', '--signal', 'KILL', server.container], { allowFail: true });
        await sleep(2_000);
        docker(['start', server.container], { allowFail: true });
        note('postgres started');
        continue;
      }
      if (!graceful && t >= plan.gracefulAtS) {
        const name = names.find((n) => !held.has(n));
        if (name) {
          graceful = true;
          note(`graceful restart ${name}`);
          signal(pidOf(name), 'SIGTERM');
          continue;
        }
      }
      if (!pgRestart && t >= plan.postgresRestartAtS) {
        pgRestart = true;
        note('postgres restart');
        docker(['restart', server.container], { allowFail: true });
        note('postgres restarted');
        continue;
      }
      const name = names[Math.floor(Math.random() * names.length)] ?? 'w1';
      if (held.has(name)) continue;
      const pid = pidOf(name);
      note(`kill -9 ${name} pid=${pid}`);
      signal(pid, 'SIGKILL');
    }
  })();

  await Promise.all([pauses, freezes, kills]);
  note('chaos done');
  return log;
}

export function runnerEvents(out: string, names: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of names) {
    const file = path.join(out, `${name}.log`);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const ev = /"ev":"([a-z_]+)"/.exec(line)?.[1];
      if (ev && ev !== 'stats') counts[ev] = (counts[ev] ?? 0) + 1;
      if (/Unhandled .error. event/.test(line)) counts['unhandled_error'] = (counts['unhandled_error'] ?? 0) + 1;
    }
  }
  return counts;
}
