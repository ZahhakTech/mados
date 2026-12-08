// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { INDEXES, indexUid, meili, searchIndexFromEnv } from '@mados/search';
import pg from 'pg';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { ok, rest } from '../test/attack-records.ts';

export { ok, rest };

export function requireTestMachine(): void {
  if (process.env['MADOS_ON_TEST_MACHINE'] !== '1') {
    throw new Error('The scale suites seed millions of rows and run only on a large test machine, with MADOS_ON_TEST_MACHINE=1: pnpm check:one tests/scale/<file>');
  }
}

export const ADMIN = 'Acme Admin';

export const FIRST_NAMES = [
  'Eve', 'Peter', 'Helen', 'Rene', 'Steve', 'Jeremy', 'Chloe', 'Ethan', 'Grace', 'Kate',
  'Lee', 'Mae', 'Pete', 'Rose', 'Wes', 'Abe', 'Elena', 'Felix', 'Irene', 'Joel',
  'Ada', 'Bob', 'Cy', 'Dora', 'Finn', 'Gus', 'Hugo', 'Ivan', 'Jon', 'Kai',
  'Liam', 'Mia', 'Nora', 'Omar', 'Paul', 'Quinn', 'Ravi', 'Sofia', 'Tom', 'Yara',
] as const;
export const LAST_NAMES = [
  'Archer', 'Baker', 'Carter', 'Dalton', 'Ellis', 'Fowler', 'Garcia', 'Hughes', 'Iqbal', 'Jensen',
  'Khan', 'Lopez', 'Moreau', 'Nakamura', 'Okafor', 'Patel', 'Quigley', 'Rossi', 'Silva', 'Tanaka',
  'Usman', 'Varga', 'Walsh', 'Xu', 'Young', 'Zimmer', 'Abbott', 'Brooks', 'Cohen', 'Dubois',
  'Evans', 'Fischer', 'Gray', 'Hayes', 'Ivanov', 'Jones', 'Kowalski', 'Lambert', 'Murphy', 'Novak',
] as const;
export const CITIES = ['Paris', 'Lyon', 'Austin', 'Denver', 'Leeds', 'Porto', 'Turin', 'Ghent', 'Cork', 'Bergen'] as const;

const CONTACT_PREFIX = '00000000-0000-7000-8000-';
const COMPANY_PREFIX = '00000000-0000-7000-9000-';
const LINK_PREFIX = '00000000-0000-7000-a000-';
const hex = (i: number) => i.toString(16).padStart(12, '0');
export const contactId = (i: number) => `${CONTACT_PREFIX}${hex(i)}`;
export const companyId = (j: number) => `${COMPANY_PREFIX}${hex(j)}`;
const sqlId = (prefix: string, i: string) => `('${prefix}' || lpad(to_hex(${i}), 12, '0'))::uuid`;

export function seededIds(kind: 'conversation' | 'message' | 'record' | 'opportunity'): { id(i: number): string; sql(i: string): string } {
  const prefix = { conversation: '00000000-0000-7000-b000-', message: '00000000-0000-7001-8000-', record: '00000000-0000-7001-9000-', opportunity: '00000000-0000-7001-a000-' }[kind];
  return { id: (i) => `${prefix}${hex(i)}`, sql: (i) => sqlId(prefix, i) };
}
export const contactSql = (i: string) => sqlId(CONTACT_PREFIX, i);

export const emailOf = (i: number) => `p${i}@mail${i % 1000}.example`;
export const phoneOf = (i: number) => `+1404${String(i).padStart(7, '0')}`;
export const codeOf = (i: number) => `IC-${i % 5000}`;
export const companyOf = (i: number, companies: number) => (i % companies) + 1;
export const companyName = (j: number) => (j % 2 === 1 ? `Northwind Corp ${j}` : `Fabrikam Labs ${j}`);

export interface SeedSize {
  contacts: number;
  companies: number;
  linked: number;
  valued: number;
}

export interface Seeded extends SeedSize {
  subAccountId: string;
  accountId: string;
  field: { id: string; key: string };
  seconds: number;
}

async function chunked(pool: pg.Pool, total: number, chunks: number, sql: (lo: number, hi: number) => string, params: unknown[] = []): Promise<void> {
  const size = Math.ceil(total / chunks);
  const parts: Promise<unknown>[] = [];
  for (let lo = 1; lo <= total; lo += size) {
    const hi = Math.min(total, lo + size - 1);
    parts.push(
      (async () => {
        const client = await pool.connect();
        try {
          await client.query(`SET session_replication_role = replica`);
          await client.query(sql(lo, hi), params);
        } finally {
          await client.query(`RESET session_replication_role`).catch(() => undefined);
          client.release();
        }
      })(),
    );
  }
  await Promise.all(parts);
}

export async function seedAcme(h: Harness, size: SeedSize, subAccount = 'Acme'): Promise<Seeded> {
  const started = Date.now();
  const place = h.world.subAccount(subAccount);
  const admin = rest(h, ADMIN, subAccount);

  const field = ok<{ id: string; key: string }>(await admin.call('custom-fields.create', { kind: 'contact', name: 'Internal code', type: 'text' }), 'adding the field');
  const template = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Template', email: 'template.scale@example.com' }), 'adding the template Contact');
  ok(await admin.call('companies.create', { name: 'Template Corp', domain: 'template-scale.example' }), 'adding the template Company');
  ok(await admin.call('companies.contacts.link', { contactIds: [template.id], domain: 'template-scale.example' }), 'linking the template');
  const link = (
    await h.pools.admin.query<{ label_id: string; from_id: string }>(
      `SELECT label_id, from_id FROM record_links WHERE sub_account_id = $1 AND (from_id = $2 OR to_id = $2) AND deleted_at IS NULL`,
      [place.id, template.id],
    )
  ).rows[0];
  if (!link) throw new Error('companies.contacts.link left no record_links row to copy');
  const contactIsFrom = link.from_id === template.id;

  const pool = new pg.Pool({ connectionString: h.database.admin, max: 16 });
  try {
    const S = `'${place.id}'::uuid`;
    const A = `'${place.accountId}'::uuid`;
    const cid = sqlId(CONTACT_PREFIX, 'i');
    const coid = sqlId(COMPANY_PREFIX, 'j');
    const at = (n: string) => `timestamptz '2026-01-01 00:00:00+00' + ${n} * interval '1 second'`;
    const email = `'p' || i || '@mail' || (i % 1000) || '.example'`;
    const phone = `'+1404' || lpad(i::text, 7, '0')`;
    const company = `((i % ${size.companies}) + 1)`;
    const n = 8;
    const names = [FIRST_NAMES, LAST_NAMES, CITIES];

    await Promise.all([
      chunked(pool, size.contacts, n, (lo, hi) => `INSERT INTO records (sub_account_id, account_id, kind, id, created_at)
        SELECT ${S}, ${A}, 'contact', ${cid}, ${at('i')} FROM generate_series(${lo}, ${hi}) i`),
      chunked(pool, size.companies, 2, (lo, hi) => `INSERT INTO records (sub_account_id, account_id, kind, id, created_at)
        SELECT ${S}, ${A}, 'company', ${coid}, ${at('j')} FROM generate_series(${lo}, ${hi}) j`),
    ]);
    await Promise.all([
      chunked(pool, size.contacts, n, (lo, hi) => `INSERT INTO contacts (sub_account_id, account_id, id, first_name, last_name, email, phone, emails, phones, city)
        SELECT ${S}, ${A}, ${cid}, ($1::text[])[(i * 7) % 40 + 1], ($2::text[])[(i * 13) % 40 + 1], e, p,
          jsonb_build_array(jsonb_build_object('value', e, 'label', null, 'primary', true)),
          jsonb_build_array(jsonb_build_object('value', p, 'label', null, 'primary', true)),
          ($3::text[])[i % 10 + 1]
        FROM (SELECT i, ${email} AS e, ${phone} AS p FROM generate_series(${lo}, ${hi}) i) s`, names),
      chunked(pool, size.contacts, n, (lo, hi) => `INSERT INTO record_state (sub_account_id, account_id, record_id, kind, fields)
        SELECT ${S}, ${A}, ${cid}, 'contact', CASE WHEN i <= ${size.valued} THEN jsonb_build_object('${field.id}', 'IC-' || (i % 5000)) ELSE '{}'::jsonb END
        FROM generate_series(${lo}, ${hi}) i`),
      chunked(pool, size.contacts, n, (lo, hi) => `INSERT INTO contact_values (sub_account_id, account_id, kind, value, contact_id)
        SELECT ${S}, ${A}, k, CASE WHEN k = 'email' THEN ${email} ELSE ${phone} END, ${cid}
        FROM generate_series(${lo}, ${hi}) i CROSS JOIN (VALUES ('email'), ('phone')) v(k)`),
      chunked(pool, size.valued, n, (lo, hi) => `INSERT INTO custom_field_index (sub_account_id, account_id, field_id, record_id, position, kind, index_type, value_text)
        SELECT ${S}, ${A}, '${field.id}'::uuid, ${cid}, 0, 'contact', 'text', 'IC-' || (i % 5000) FROM generate_series(${lo}, ${hi}) i`),
      chunked(pool, size.companies, 2, (lo, hi) => `INSERT INTO companies (sub_account_id, account_id, id, name, domain)
        SELECT ${S}, ${A}, ${coid}, CASE WHEN j % 2 = 1 THEN 'Northwind Corp ' ELSE 'Fabrikam Labs ' END || j, 'co' || j || '.example'
        FROM generate_series(${lo}, ${hi}) j`),
      chunked(pool, size.companies, 2, (lo, hi) => `INSERT INTO record_state (sub_account_id, account_id, record_id, kind)
        SELECT ${S}, ${A}, ${coid}, 'company' FROM generate_series(${lo}, ${hi}) j`),
      chunked(pool, size.linked, n, (lo, hi) => {
        const contact = cid;
        const to = sqlId(COMPANY_PREFIX, company);
        const [from, other] = contactIsFrom ? [contact, to] : [to, contact];
        return `INSERT INTO record_links (sub_account_id, account_id, id, from_id, to_id, label_id, created_at)
          SELECT ${S}, ${A}, ${sqlId(LINK_PREFIX, 'i')}, ${from}, ${other}, '${link.label_id}'::uuid, ${at('i')} FROM generate_series(${lo}, ${hi}) i`;
      }),
    ]);
    const tables = ['records', 'contacts', 'record_state', 'contact_values', 'custom_field_index', 'companies', 'record_links', 'search_values'];
    await Promise.all(tables.map((t) => pool.query(`VACUUM (ANALYZE) ${t}`)));
  } finally {
    await pool.end();
  }
  return { ...size, subAccountId: place.id, accountId: place.accountId, field, seconds: Math.round((Date.now() - started) / 1000) };
}

export interface Copy {
  where: string;
  params?: unknown[];
  ids: Record<string, string>;
  token?: string;
  set?: Record<string, string>;
}

export async function copyRows(h: Harness, table: string, n: number, copy: Copy, chunks = 8): Promise<number> {
  const { rows: columns } = await h.pools.admin.query<{ name: string; type: string; identity: string; generated: string; def: string | null }>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attidentity::text AS identity, a.attgenerated::text AS generated,
            pg_get_expr(d.adbin, d.adrelid) AS def
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [table],
  );
  const counted = await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} t WHERE ${copy.where}`, copy.params ?? []);
  const per = counted.rows[0]?.n ?? 0;
  if (per === 0) throw new Error(`copyRows: the template has no row in ${table} where ${copy.where}`);
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
  const kept = columns.filter((c) => c.identity === '' && c.generated === '' && !(c.def ?? '').startsWith('nextval('));
  const expressions = kept.map((c) => {
    const col = `t.${quote(c.name)}`;
    const set = copy.set?.[c.name];
    if (set !== undefined) return set;
    const ids = Object.entries(copy.ids);
    if (c.type === 'uuid' && ids.length > 0) return `CASE ${col} ${ids.map(([from, to]) => `WHEN ${literal(from)}::uuid THEN ${to}`).join(' ')} ELSE ${col} END`;
    if (copy.token !== undefined && (c.type === 'text' || c.type.startsWith('character varying'))) return `replace(${col}, ${literal(copy.token)}, i::text)`;
    if (copy.token !== undefined && (c.type === 'jsonb' || c.type === 'json')) return `replace(${col}::text, ${literal(copy.token)}, i::text)::${c.type}`;
    return col;
  });
  const pool = new pg.Pool({ connectionString: h.database.admin, max: chunks });
  try {
    await chunked(
      pool,
      n,
      chunks,
      (lo, hi) => `INSERT INTO ${table} (${kept.map((c) => quote(c.name)).join(', ')})
        SELECT ${expressions.join(', ')} FROM ${table} t CROSS JOIN generate_series(${lo}, ${hi}) i WHERE ${copy.where}`,
      copy.params ?? [],
    );
    await pool.query(`VACUUM (ANALYZE) ${table}`);
  } finally {
    await pool.end();
  }
  return per;
}

export async function bootedAt(h: Harness): Promise<string> {
  const { rows } = await h.pools.admin.query<{ now: string }>('SELECT now()::text AS now');
  return rows[0]?.now ?? '-infinity';
}

export async function settled(h: Harness, since: string, what: string, capMs = 900_000): Promise<void> {
  const index = searchIndexFromEnv(process.env, h.pools.migrator.options);
  const uids = INDEXES.map((name) => indexUid(index, name)).join(',');
  const started = performance.now();
  let quiet = 0;
  let last: string;
  for (;;) {
    const { rows } = await h.pools.admin.query<{ relay: string }>(
      `SELECT r.relay FROM outbox_relay_positions r
        WHERE r.updated_at >= $1::timestamptz
          AND (r.target IS NOT NULL OR EXISTS (SELECT 1 FROM outbox_events e WHERE NOT pg_visible_in_snapshot(e.txid, r.base)))`,
      [since],
    );
    const tasks = await meili<{ results: unknown[] }>(index, 'GET', `/tasks?statuses=enqueued,processing&indexUids=${uids}&limit=1`).catch(() => ({ results: [] }));
    last = `relays behind: ${rows.map((r) => r.relay).join(', ') || 'none'}; search tasks left: ${tasks.results.length > 0 ? 'some' : 'none'}`;
    quiet = rows.length === 0 && tasks.results.length === 0 ? quiet + 1 : 0;
    if (quiet >= 3) break;
    if (performance.now() - started > capMs) throw new Error(`the background work never caught up before ${what} (${last})`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  note(`settled before ${what} in ${Math.round(performance.now() - started)} ms`);
}

export function keepStatistics(h: Harness): () => Promise<void> {
  let on = true;
  const nap = { wake: (): void => undefined };
  const loop = (async () => {
    const { rows: settings } = await h.pools.admin.query<{ name: string; setting: string }>(
      `SELECT name, setting FROM pg_settings WHERE name IN ('autovacuum_naptime', 'autovacuum_analyze_threshold', 'autovacuum_analyze_scale_factor')`,
    );
    const setting = (name: string, otherwise: number) => Number(settings.find((r) => r.name === name)?.setting ?? otherwise);
    const naptimeMs = setting('autovacuum_naptime', 60) * 1_000;
    while (on) {
      await new Promise<void>((resolve) => {
        nap.wake = resolve;
        setTimeout(resolve, naptimeMs);
      });
      if (!on) break;
      const { rows } = await h.pools.admin.query<{ t: string }>(
        `SELECT format('%I.%I', s.schemaname, s.relname) AS t
           FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
           CROSS JOIN LATERAL (SELECT
             coalesce((SELECT split_part(o, '=', 2) FROM unnest(c.reloptions) o WHERE o LIKE 'autovacuum_analyze_threshold=%')::float8, $1) AS threshold,
             coalesce((SELECT split_part(o, '=', 2) FROM unnest(c.reloptions) o WHERE o LIKE 'autovacuum_analyze_scale_factor=%')::float8, $2) AS scale,
             coalesce((SELECT split_part(o, '=', 2) FROM unnest(c.reloptions) o WHERE o LIKE 'autovacuum_enabled=%')::boolean, true) AS enabled) t
          WHERE t.enabled AND s.n_mod_since_analyze > t.threshold + t.scale * greatest(c.reltuples, 0)`,
        [setting('autovacuum_analyze_threshold', 50), setting('autovacuum_analyze_scale_factor', 0.1)],
      );
      for (const { t } of rows) if (on) await h.pools.admin.query(`ANALYZE ${t}`).catch(() => undefined);
    }
  })();
  return async () => {
    on = false;
    nap.wake();
    await loop.catch(() => undefined);
  };
}

export async function lanes(n: number, width: number, fn: (i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let i = next++; i < n; i = next++) await fn(i);
    }),
  );
}

export const CALL_CAP_MS = 60_000;

export interface Timing {
  n: number;
  p50: number;
  p95: number;
  max: number;
  capped: boolean;
}

export function timing(samples: readonly number[], capped = false): Timing {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? Number.NaN;
  return { n: sorted.length, p50: Math.round(at(50)), p95: Math.round(at(95)), max: Math.round(sorted[sorted.length - 1] ?? Number.NaN), capped };
}

export class Capped extends Error {
  readonly ms: number;
  constructor(what: string, ms: number) {
    super(`${what}: still running after ${Math.round(ms / 1000)} s, cancelled`);
    this.ms = ms;
  }
}

async function cancelSlow(h: Harness, ms: number): Promise<void> {
  await h.pools.admin.query(
    `SELECT pg_cancel_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND now() - query_start > make_interval(secs => $1)`,
    [ms / 1000],
  );
}

async function cancelUntilSettled(h: Harness, call: Promise<unknown>): Promise<void> {
  let settled = false;
  void call.then(
    () => (settled = true),
    () => (settled = true),
  );
  await cancelSlow(h, 0);
  while (!settled) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await cancelSlow(h, 300);
  }
}

export async function within(h: Harness, d: Driver, tool: string, input: unknown, what: string, options: { cap?: number; approvalId?: string } = {}): Promise<{ ms: number; outcome: Outcome }> {
  const cap = options.cap ?? CALL_CAP_MS;
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), cap);
  });
  const call = d.call(tool, input, options.approvalId === undefined ? {} : { approvalId: options.approvalId });
  const first = await Promise.race([call, late]);
  clearTimeout(timer);
  if (first === 'late') {
    note(`CAPPED ${what} after ${Math.round(performance.now() - t0)} ms: cancelling its queries`);
    await cancelUntilSettled(h, call);
    note(`CAPPED ${what}: settled after ${Math.round(performance.now() - t0)} ms`);
    throw new Capped(what, performance.now() - t0);
  }
  if (!first.ok && first.error.code === 'internal') {
    const hidden = h.unexpectedErrors.filter((e) => e.tool === tool).at(-1)?.error;
    note(`INTERNAL ${what} (${tool}): ${hidden instanceof Error ? `${(hidden.stack ?? hidden.message).split('\n').slice(0, 8).join(' | ')} ${JSON.stringify((hidden as { cause?: unknown }).cause ?? null)?.slice(0, 2_000) ?? ''}` : JSON.stringify(hidden)}`);
  }
  return { ms: performance.now() - t0, outcome: first };
}

export async function timedCall<T = Record<string, unknown>>(h: Harness, d: Driver, tool: string, input: unknown, what: string, cap = CALL_CAP_MS): Promise<{ ms: number; data: T }> {
  const { ms, outcome } = await within(h, d, tool, input, what, { cap });
  return { ms, data: ok<T>(outcome, what) };
}

export async function measure(n: number, call: (i: number) => Promise<number>, warm = 2): Promise<Timing> {
  const samples: number[] = [];
  try {
    for (let i = 0; i < warm; i++) await call(-1 - i);
    for (let i = 0; i < n; i++) samples.push(await call(i));
  } catch (error) {
    if (!(error instanceof Capped)) throw error;
    samples.push(error.ms);
    return timing(samples, true);
  }
  return timing(samples);
}

const LOG = path.join(process.cwd(), '.check', 'scale.log');

export function note(line: string): void {
  console.log(line);
  try {
    mkdirSync(path.dirname(LOG), { recursive: true });
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
  }
}

export function report(name: string, t: Timing, targetMs: number, at: 'p95' | 'p50' = 'p95'): string {
  const over = t.capped ? `a call ran past ${CALL_CAP_MS / 1000} s and was cancelled after ${t.n} calls; ` : '';
  const line = `SCALE ${name}: ${over}p50 ${t.p50} ms, p95 ${t.p95} ms, max ${t.max} ms, n ${t.n}; target ${at} <= ${targetMs} ms`;
  note(line);
  return line;
}
