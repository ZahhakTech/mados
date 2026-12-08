// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Harness } from '../src/index.ts';
import { databaseTarget, type DatabaseTarget } from '../src/database.ts';
import { OWNER } from '../test/attack-records.ts';
import { contactId as engineContactId, query, type Server } from './engine.ts';
import { CITIES, FIRST_NAMES, LAST_NAMES, lanes, ok, rest } from './seed.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const num = (key: string, fallback: number): number => {
  const value = Number(process.env[key] ?? fallback);
  return Number.isFinite(value) ? value : fallback;
};

export const TARGET = {
  agencies: 9_000,
  subAccounts: 300_000,
  engineSubAccounts: 430_000,
  contactsPerSubAccount: 3_000,
  workflowActionsPerSecond: { average: 830, peak: 2_800 },
  apiRequestsPerSecond: { average: 4_630, peak: 13_900 },
  messageEventsPerSecond: 2_900,
  messagesSentPerMinute: { average: 19_400, peak: 58_000 },
  inboundEventsPerSecond: 1_390,
  liveConnectionsAtPeak: 300_000,
  mailboxConnections: 450_000,
} as const;

export const BUDGETS = {
  readP95Ms: 300,
  countP95Ms: 1_500,
  writeP95Ms: 300,
  engineStartP95S: 1,
  engineStartMaxS: 60,
  relayLagP95S: 1,
  dispatchLagP95S: 1,
  errorRate: 0.001,
  databaseCpuShare: 0.6,
} as const;

export interface Phase {
  name: string;
  seconds: number;
  apiRate: number;
  tagRate: number;
  inboundRate: number;
  broadcast: number;
}

export interface PlatformConfig {
  out: string;
  pgCpus: number;
  pgMemoryGb: number;
  subAccounts: number;
  contactsPerSub: number;
  bigContacts: number;
  bigConversations: number;
  bigOpportunities: number;
  apiProcesses: number;
  workers: number;
  inFlight: number;
  engineScale: number;
  phases: Phase[];
}

function phasesFromEnv(): Phase[] {
  const given = process.env['PLATFORM_PHASES'];
  if (given) return JSON.parse(given) as Phase[];
  const api = num('PLATFORM_API_RATE', 20);
  const tags = num('PLATFORM_TAG_RATE', 4);
  const inbound = num('PLATFORM_INBOUND_RATE', 1);
  const seconds = num('PLATFORM_PHASE_SECONDS', 40);
  const peak = num('PLATFORM_PEAK_FACTOR', 3);
  return [
    { name: 'warm', seconds: num('PLATFORM_WARM_SECONDS', 10), apiRate: Math.round(api / 4), tagRate: Math.round(tags / 4), inboundRate: inbound, broadcast: 0 },
    { name: 'average', seconds, apiRate: api, tagRate: tags, inboundRate: inbound, broadcast: 0 },
    { name: 'peak', seconds, apiRate: api * peak, tagRate: tags * peak, inboundRate: inbound * peak, broadcast: num('PLATFORM_BROADCAST', 200) },
  ];
}

export function platformConfig(): PlatformConfig {
  return {
    out: process.env['PLATFORM_OUT'] ?? path.join(HERE, '..', '.check', 'load', `platform-${new Date().toISOString().replace(/[:.]/g, '-')}`),
    pgCpus: num('PLATFORM_PG_CPUS', 8),
    pgMemoryGb: num('PLATFORM_PG_MEMORY_GB', 16),
    subAccounts: num('PLATFORM_SUB_ACCOUNTS', 20),
    contactsPerSub: num('PLATFORM_CONTACTS_PER_SUB', 200),
    bigContacts: num('PLATFORM_BIG_CONTACTS', 20_000),
    bigConversations: num('PLATFORM_BIG_CONVERSATIONS', 2_000),
    bigOpportunities: num('PLATFORM_BIG_OPPORTUNITIES', 500),
    apiProcesses: num('PLATFORM_API_PROCESSES', 2),
    workers: num('PLATFORM_WORKERS', 1),
    inFlight: num('PLATFORM_IN_FLIGHT', 256),
    engineScale: num('PLATFORM_ENGINE_SCALE', 0),
    phases: phasesFromEnv(),
  };
}

export const SERVER_POOLS = { app: 10, migrator: 6, side: 3 } as const;

export interface PlanSub {
  id: string;
  name: string;
  accountId: string;
  brandId: string;
  users: string[];
  contacts: number;
  idScheme: 'acme' | 'indexed';
  index: number;
  workflowId: string | null;
  textable: { number: string } | null;
  conversations: number;
  pipeline: { id: string; stageIds: string[] } | null;
  opportunities: number;
}

export interface Plan {
  target: DatabaseTarget;
  out: string;
  subs: PlanSub[];
  phases: Phase[];
  promotionId: string | null;
  startAt: number;
  inFlight: number;
}

export function readPlan(file: string): Plan {
  return JSON.parse(readFileSync(file, 'utf8')) as Plan;
}

export function writePlan(plan: Plan): string {
  mkdirSync(plan.out, { recursive: true });
  const file = path.join(plan.out, 'plan.json');
  writeFileSync(file, JSON.stringify(plan, null, 2));
  return file;
}

const ACME_PREFIX = '00000000-0000-7000-8000-';
export function contactOf(sub: PlanSub, i: number): string {
  return sub.idScheme === 'acme' ? `${ACME_PREFIX}${i.toString(16).padStart(12, '0')}` : engineContactId(sub.index, i);
}

export function platformTarget(server: Server): DatabaseTarget {
  return databaseTarget('platform', server.admin);
}

export function onPlatform(server: Server, target: DatabaseTarget): Server {
  return { ...server, admin: target.admin, migrator: target.migrator, app: target.app };
}

export async function seedSubAccounts(h: Harness, count: number, perSub: number, say: (line: string) => void): Promise<PlanSub[]> {
  const harbor = h.world.account('Harbor');
  const made: PlanSub[] = [];
  const label = (i: number) => `Load ${String(i + 1).padStart(5, '0')}`;
  const t0 = Date.now();
  await lanes(count, 16, async (i) => {
    const sub = ok<{ id: string; brandId: string }>(await rest(h, OWNER, null).call('clients.create', { name: label(i), timeZone: 'America/New_York' }), `creating ${label(i)}`);
    made[i] = {
      id: sub.id,
      name: label(i),
      accountId: harbor.id,
      brandId: sub.brandId,
      users: [OWNER],
      contacts: perSub,
      idScheme: 'indexed',
      index: i + 1,
      workflowId: null,
      textable: null,
      conversations: 0,
      pipeline: null,
      opportunities: 0,
    };
    h.world.subAccounts.push({ id: sub.id, name: label(i), accountId: harbor.id, brandId: sub.brandId });
  });
  say(`made ${count} Sub-accounts in ${Math.round((Date.now() - t0) / 1000)} s`);
  await seedContacts(h, made, perSub, say);
  return made;
}

export async function seedContacts(h: Harness, subs: readonly PlanSub[], perSub: number, say: (line: string) => void): Promise<void> {
  const count = subs.length;
  if (perSub <= 0 || count === 0) return;
  const made = subs;
  const t1 = Date.now();
  const pool = new pg.Pool({ connectionString: h.database.admin, max: 12 });
  try {
    await pool.query('DROP TABLE IF EXISTS public.platform_subs');
    await pool.query('CREATE TABLE public.platform_subs (n int PRIMARY KEY, id uuid NOT NULL, account_id uuid NOT NULL)');
    await pool.query(
      'INSERT INTO public.platform_subs (n, id, account_id) SELECT * FROM unnest($1::int[], $2::uuid[], $3::uuid[])',
      [made.map((s) => s.index), made.map((s) => s.id), made.map((s) => s.accountId)],
    );
    const id = `(lpad(to_hex(s.n), 8, '0') || '-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid`;
    const email = `'p' || i || '.s' || s.n || '@mail' || (i % 1000) || '.example'`;
    const phone = `'+1' || (200 + s.n % 700)::text || lpad(i::text, 7, '0')`;
    const at = `timestamptz '2026-01-01 00:00:00+00' + (s.n * ${perSub} + i) * interval '1 second'`;
    const names = [FIRST_NAMES, LAST_NAMES, CITIES];
    const slices: [number, number][] = [];
    const width = Math.max(1, Math.floor(200_000 / perSub));
    const lowest = Math.min(...made.map((x) => x.index));
    const highest = Math.max(...made.map((x) => x.index));
    for (let lo = lowest; lo <= highest; lo += width) slices.push([lo, Math.min(highest, lo + width - 1)]);
    const run = async (sql: (lo: number, hi: number) => string, params: unknown[] = []) => {
      await lanes(slices.length, 12, async (k) => {
        const [lo, hi] = slices[k] ?? [0, -1];
        const client = await pool.connect();
        try {
          await client.query('SET session_replication_role = replica');
          await client.query('SET synchronous_commit = off');
          await client.query(sql(lo, hi), params);
        } finally {
          await client.query('RESET session_replication_role').catch(() => undefined);
          client.release();
        }
      });
    };
    const from = (lo: number, hi: number) => `FROM public.platform_subs s CROSS JOIN generate_series(1, ${perSub}) i WHERE s.n BETWEEN ${lo} AND ${hi}`;
    await run((lo, hi) => `INSERT INTO records (sub_account_id, account_id, kind, id, created_at) SELECT s.id, s.account_id, 'contact', ${id}, ${at} ${from(lo, hi)}`);
    await Promise.all([
      run(
        (lo, hi) => `INSERT INTO contacts (sub_account_id, account_id, id, first_name, last_name, email, phone, emails, phones, city)
          SELECT s.id, s.account_id, ${id}, ($1::text[])[(i * 7) % 40 + 1], ($2::text[])[(i * 13) % 40 + 1], ${email}, ${phone},
            jsonb_build_array(jsonb_build_object('value', ${email}, 'label', null, 'primary', true)),
            jsonb_build_array(jsonb_build_object('value', ${phone}, 'label', null, 'primary', true)),
            ($3::text[])[i % 10 + 1] ${from(lo, hi)}`,
        names,
      ),
      run((lo, hi) => `INSERT INTO record_state (sub_account_id, account_id, record_id, kind, fields) SELECT s.id, s.account_id, ${id}, 'contact', '{}'::jsonb ${from(lo, hi)}`),
      run(
        (lo, hi) => `INSERT INTO contact_values (sub_account_id, account_id, kind, value, contact_id)
          SELECT s.id, s.account_id, k, CASE WHEN k = 'email' THEN ${email} ELSE ${phone} END, ${id}
          FROM public.platform_subs s CROSS JOIN generate_series(1, ${perSub}) i CROSS JOIN (VALUES ('email'), ('phone')) v(k) WHERE s.n BETWEEN ${lo} AND ${hi}`,
      ),
    ]);
    await Promise.all(['records', 'contacts', 'record_state', 'contact_values'].map((t) => pool.query(`VACUUM (ANALYZE) ${t}`)));
  } finally {
    await pool.end();
  }
  say(`seeded ${count * perSub} Contacts in ${count} Sub-accounts in ${Math.round((Date.now() - t1) / 1000)} s`);
}

export function leadWorkflow(textable: boolean): Record<string, unknown> {
  const steps: Record<string, unknown>[] = [
    { id: 'n1', kind: 'note', body: 'New lead {{record.firstName}}', next: 'g1' },
    { id: 'g1', kind: 'tags', action: 'add', tags: ['nurtured'], next: 'w1' },
    { id: 'w1', kind: 'wait', for: { amount: 3, unit: 'seconds' }, next: 'n2' },
    { id: 'n2', kind: 'note', body: 'Followed up', next: textable ? 's1' : null },
  ];
  if (textable) steps.push({ id: 's1', kind: 'send', channel: 'sms', body: 'Thanks for your interest, reply STOP to opt out', next: null });
  return { format: 1, triggers: [{ id: 't1', kind: 'tag.added', options: { tag: 'lead' }, filter: null, start: 'n1' }], steps, settings: {} };
}

export function promotionWorkflow(): Record<string, unknown> {
  return {
    format: 1,
    triggers: [],
    steps: [
      { id: 'n1', kind: 'note', body: 'Promotion sent', next: 's1' },
      { id: 's1', kind: 'send', channel: 'sms', body: 'Spring sale: 20% off this week, reply STOP to opt out', next: null },
    ],
    settings: {},
  };
}

async function publish(h: Harness, sub: PlanSub, name: string, from: Record<string, unknown>): Promise<string> {
  const d = rest(h, sub.users[0] ?? OWNER, sub.name);
  const made = ok<{ id: string }>(await d.call('workflows.create', { name, type: 'marketing', from }), `making ${name} in ${sub.name}`);
  ok(await d.call('workflows.publish', { id: made.id }), `publishing ${name} in ${sub.name}`);
  return made.id;
}

export async function publishWorkflows(h: Harness, subs: PlanSub[], big: PlanSub, textsLeads: (sub: PlanSub) => boolean, say: (line: string) => void): Promise<string> {
  const t0 = Date.now();
  await lanes(subs.length, 16, async (k) => {
    const sub = subs[k];
    if (sub) sub.workflowId = await publish(h, sub, 'Lead follow-up', leadWorkflow(textsLeads(sub)));
  });
  const promotion = await publish(h, big, 'Spring promotion', promotionWorkflow());
  say(`published ${subs.length + 1} workflows in ${Math.round((Date.now() - t0) / 1000)} s`);
  return promotion;
}

export interface Sample {
  t: number;
  engineDue: number;
  engineOldestS: number;
  dispatchDue: number;
  dispatchOldestS: number;
  relayLagS: Record<string, number>;
  commits: number;
  walBytes: number;
  activeSessions: number;
  waiting: number;
  pgCpuS: number;
  machineCpuS: number;
  machineIdleS: number;
  locks?: { waiting: string; event: string; blocker: string; blockerApp: string; blockerState: string; n: number }[];
}

export async function sample(admin: pg.Pool, cpu: () => { postgres: number; machine: number; idle: number }): Promise<Sample> {
  const { rows } = await admin.query<{
    engine_due: number;
    engine_oldest: number | null;
    dispatch_due: number;
    dispatch_oldest: number | null;
    commits: string;
    wal: string;
    active: number;
    waiting: number;
  }>(
    `SELECT (SELECT count(*)::int FROM engine.pending WHERE run_at <= now()) AS engine_due,
            (SELECT extract(epoch FROM now() - min(run_at))::float8 FROM engine.pending WHERE run_at <= now()) AS engine_oldest,
            (SELECT count(*)::int FROM engine.dispatch WHERE state = 0 AND run_at <= now()) AS dispatch_due,
            (SELECT extract(epoch FROM now() - min(run_at))::float8 FROM engine.dispatch WHERE state = 0 AND run_at <= now()) AS dispatch_oldest,
            (SELECT sum(xact_commit) FROM pg_stat_database)::bigint AS commits,
            pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::bigint AS wal,
            (SELECT count(*)::int FROM pg_stat_activity WHERE state = 'active' AND backend_type = 'client backend') AS active,
            (SELECT count(*)::int FROM pg_stat_activity WHERE wait_event_type = 'Lock') AS waiting`,
  );
  const lag = await admin.query<{ relay: string; lag: number | null }>(
    `SELECT p.relay, (SELECT extract(epoch FROM now() - min(e.created_at))::float8 FROM outbox_events e
                       WHERE e.created_at > now() - interval '10 minutes' AND NOT pg_visible_in_snapshot(e.txid, p.base)) AS lag
       FROM outbox_relay_positions p`,
  );
  const r = rows[0];
  const c = cpu();
  const locks =
    (r?.waiting ?? 0) > 0
      ? (
          await admin.query<{ waiting: string; event: string; blocker: string; blocker_app: string; blocker_state: string; n: number }>(
            `SELECT left(regexp_replace(w.query, '\\s+', ' ', 'g'), 180) AS waiting, coalesce(w.wait_event, '') AS event,
                    left(regexp_replace(b.query, '\\s+', ' ', 'g'), 180) AS blocker, coalesce(b.application_name, '') AS blocker_app,
                    coalesce(b.state, '') AS blocker_state, count(*)::int AS n
               FROM pg_stat_activity w CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) bp JOIN pg_stat_activity b ON b.pid = bp
              WHERE w.wait_event_type = 'Lock' GROUP BY 1, 2, 3, 4, 5 ORDER BY n DESC LIMIT 6`,
          )
        ).rows.map((x) => ({ waiting: x.waiting, event: x.event, blocker: x.blocker, blockerApp: x.blocker_app, blockerState: x.blocker_state, n: x.n }))
      : undefined;
  return {
    ...(locks ? { locks } : {}),
    t: Date.now(),
    engineDue: r?.engine_due ?? 0,
    engineOldestS: Math.max(0, r?.engine_oldest ?? 0),
    dispatchDue: r?.dispatch_due ?? 0,
    dispatchOldestS: Math.max(0, r?.dispatch_oldest ?? 0),
    relayLagS: Object.fromEntries(lag.rows.map((x) => [x.relay, Math.max(0, x.lag ?? 0)])),
    commits: Number(r?.commits ?? 0),
    walBytes: Number(r?.wal ?? 0),
    activeSessions: r?.active ?? 0,
    waiting: r?.waiting ?? 0,
    pgCpuS: c.postgres,
    machineCpuS: c.machine,
    machineIdleS: c.idle,
  };
}

export interface Pct {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function pct(values: readonly number[]): Pct {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;
  const round = (x: number) => Math.round(x * 100) / 100;
  return { n: sorted.length, p50: round(at(0.5)), p95: round(at(0.95)), p99: round(at(0.99)), max: round(sorted[sorted.length - 1] ?? 0) };
}

export interface ApiReport {
  process: string;
  phases: Record<string, { offered: number; notSent: number; lateStartsMs: number[]; ops: Record<string, { ms: number[]; errors: Record<string, number> }> }>;
}

export const OP_KIND: Record<string, 'read' | 'count' | 'write' | 'webhook' | 'sync'> = {
  'contacts.list page': 'read',
  'contacts.list with count': 'count',
  'contacts.list contains': 'read',
  'contacts.list starts-with': 'read',
  'contacts.get': 'read',
  'records.timeline.list': 'read',
  'conversations.list': 'read',
  'conversations.messages.list': 'read',
  'opportunities.list board': 'read',
  'tasks.list': 'read',
  'calendars.bookings.list': 'read',
  'search.query': 'read',
  'notifications.list': 'read',
  'workflows.list': 'read',
  'account.home.get': 'read',
  'app sync working set': 'sync',
  'contacts.create': 'write',
  'contacts.update': 'write',
  'records.tags.add': 'write',
  'records.tags.add lead': 'write',
  'records.notes.create': 'write',
  'conversations.send sms': 'write',
  'opportunities.move': 'write',
  'tasks.create': 'write',
  'conversations.mark-read': 'write',
  'inbound sms webhook': 'webhook',
};

export async function dbSize(admin: string): Promise<Record<string, unknown>> {
  const [size] = await query<{ bytes: string }>(admin, 'SELECT pg_database_size(current_database())::bigint AS bytes');
  const top = await query(
    admin,
    `SELECT relname AS table, n_live_tup AS rows, pg_total_relation_size(relid) AS bytes FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 20`,
  );
  return { bytes: Number(size?.bytes ?? 0), top };
}
