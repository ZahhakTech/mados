// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { aggregateRecords, filterEnv, indexTypeOf, resolveField, rows, type FilterEnv, type Place } from '@mados/record-core';
import { addDays, dateOf, startOfDay, type LocalDate } from '@mados/shared/local-time';
import type { RecordVisibility } from '@mados/tools';
import type { ClientBase } from 'pg';
import type pg from 'pg';

export const ROLLUP_MIN = 100_000;
export const TOTAL_DIM = '';
const HOUR = 3_600_000;

const ALL: RecordVisibility = { viewerId: null, onlyAssigned: false, hiddenFields: [] };

export function dimOf(env: FilterEnv, field: string): string | null {
  let ref;
  try {
    ref = resolveField(env, field, 'breakdowns');
  } catch {
    return null;
  }
  switch (ref.type) {
    case 'owner':
      return 'owner';
    case 'typed':
      return ref.list === undefined && !ref.column.startsWith('(') ? `typed:${field}` : null;
    case 'custom':
      return `custom:${ref.def.id}:${indexTypeOf(ref.def.type)}`;
    default:
      return null;
  }
}

function fieldOf(env: FilterEnv, dim: string): string | null | undefined {
  if (dim === TOTAL_DIM) return null;
  if (dim === 'owner') return 'ownerId';
  if (dim.startsWith('typed:')) return dim.slice('typed:'.length);
  const [, id, type] = dim.split(':');
  const def = env.defs.find((d) => d.id === id && d.deletedAt === null);
  return def && indexTypeOf(def.type) === type ? def.key : undefined;
}

export interface RollupWant {
  place: Place;
  kind: string;
  zone: string;
  dims: readonly string[];
}

export interface RollupRead {
  counts: Map<string, { day: LocalDate | null; value: string | null; n: number }[]>;
  rest: { from: number; to: number }[];
}

interface Span {
  from: number;
  to: number;
}

function daysFrom(first: LocalDate, last: LocalDate): LocalDate[] {
  const out: LocalDate[] = [];
  for (let d = first; d <= last; d = addDays(d, 1)) out.push(d);
  return out;
}

function daysOfHour(hour: number, zone: string): LocalDate[] {
  const first = dateOf(hour, zone);
  const last = dateOf(hour + HOUR - 1, zone);
  return first === last ? [first] : [first, last];
}

export interface RollupState {
  since: Map<string, string | null>;
  built: Map<string, Set<string>>;
  marked: number[];
}

export async function rollupState(db: ClientBase, place: Place, kind: string, zone: string): Promise<RollupState> {
  const base = [place.subAccountId, place.accountId, kind];
  const kept = await rows<{ dim: string; since: string | null }>(
    db,
    'SELECT dim, since::text AS since FROM metric_rollup_dims WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND zone = $4',
    [...base, zone],
  );
  const built = await rows<{ dim: string; days: string[] }>(
    db,
    'SELECT dim, array_agg(day::text) AS days FROM metric_rollup_days WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND zone = $4 GROUP BY dim',
    [...base, zone],
  );
  const marks = await rows<{ hour: Date }>(db, 'SELECT DISTINCT hour FROM metric_rollup_marks WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3', base);
  return {
    since: new Map(kept.map((k) => [k.dim, k.since])),
    built: new Map(built.map((b) => [b.dim, new Set(b.days)])),
    marked: marks.map((m) => m.hour.getTime()),
  };
}

export async function readRollups(
  db: ClientBase,
  state: RollupState,
  place: Place,
  kind: string,
  zone: string,
  dims: readonly string[],
  span: Span,
  now: number,
): Promise<{ read: RollupRead; missing: boolean }> {
  const today = dateOf(now, zone);
  const rest: Span[] = [];
  let first = dateOf(span.from, zone);
  if (startOfDay(first, zone) < span.from) first = addDays(first, 1);
  let last = dateOf(span.to - 1, zone);
  if (startOfDay(addDays(last, 1), zone) > span.to) last = addDays(last, -1);
  if (first > last) return { read: { counts: new Map(), rest: [{ ...span }] }, missing: false };
  const firstAt = startOfDay(first, zone);
  const afterLast = startOfDay(addDays(last, 1), zone);
  if (span.from < firstAt) rest.push({ from: span.from, to: firstAt });
  const holds = (dim: string, day: LocalDate) => {
    const since = state.since.get(dim);
    return since !== undefined && since !== null && (day < since || state.built.get(dim)?.has(day) === true);
  };
  const marked = new Set<string>();
  for (const hour of state.marked) if (hour > firstAt - HOUR && hour < afterLast) for (const d of daysOfHour(hour, zone)) marked.add(d);
  const served: LocalDate[] = [];
  let missing = false;
  let open: number | null = null;
  for (const day of daysFrom(first, last)) {
    const ok = !marked.has(day) && dims.every((dim) => holds(dim, day));
    if (!ok && day <= today) missing = true;
    if (ok) {
      served.push(day);
      if (open !== null) rest.push({ from: open, to: startOfDay(day, zone) });
      open = null;
    } else if (open === null) open = startOfDay(day, zone);
  }
  if (open !== null) rest.push({ from: open, to: afterLast });
  if (afterLast < span.to) rest.push({ from: afterLast, to: span.to });
  const counts = new Map<string, { day: LocalDate | null; value: string | null; n: number }[]>(dims.map((d) => [d, []]));
  const earliest = dims.map((d) => state.since.get(d) ?? '').sort()[0] ?? '';
  const counted = served.filter((day) => day >= earliest);
  if (counted.length > 0) {
    const found = await rows<{ dim: string; day: string | null; value: string | null; n: string }>(
      db,
      `SELECT dim, CASE WHEN dim = '' THEN day::text END AS day, value, sum(n) AS n FROM metric_rollups
        WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND zone = $4 AND dim = ANY ($5::text[]) AND day = ANY ($6::date[])
        GROUP BY 1, 2, 3`,
      [place.subAccountId, place.accountId, kind, zone, [...dims], counted],
    );
    for (const f of found) counts.get(f.dim)?.push({ day: f.day as LocalDate | null, value: f.value, n: Number(f.n) });
  }
  return { read: { counts, rest }, missing };
}

export interface Rollups {
  want(want: RollupWant): void;
  settle(): Promise<void>;
  stop(): Promise<void>;
}

export interface RollupOptions {
  migrator: pg.Pool;
  now?: () => number;
  log?: (message: string) => void;
}

export function createRollups(options: RollupOptions): Rollups {
  const queue = new Map<string, RollupWant>();
  let running: Promise<void> | null = null;
  let stopped = false;
  const log = options.log ?? (() => undefined);

  const drain = async () => {
    while (!stopped && queue.size > 0) {
      const [key, want] = queue.entries().next().value as [string, RollupWant];
      queue.delete(key);
      try {
        await build(options.migrator, want, (options.now ?? Date.now)());
      } catch (error) {
        log(`reporting rollups: building ${want.kind} of ${want.place.subAccountId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  const start = () => {
    if (running || stopped) return;
    running = drain().finally(() => {
      running = null;
      if (queue.size > 0) start();
    });
  };
  return {
    want(want) {
      if (stopped) return;
      const key = `${want.place.subAccountId}|${want.kind}|${want.zone}`;
      const held = queue.get(key);
      queue.set(key, held ? { ...want, dims: [...new Set([...held.dims, ...want.dims])] } : want);
      start();
    },
    async settle() {
      while (running) await running;
    },
    async stop() {
      stopped = true;
      queue.clear();
      while (running) await running;
    },
  };
}

async function build(pool: pg.Pool, want: RollupWant, now: number): Promise<void> {
  const { place, kind, zone } = want;
  const base = [place.subAccountId, place.accountId, kind];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO metric_rollup_dims (sub_account_id, account_id, kind, zone, dim)
         SELECT $1, $2, $3, $4, d FROM unnest($5::text[]) d
       ON CONFLICT (sub_account_id, account_id, kind, zone, dim) DO UPDATE SET wanted_at = now() WHERE metric_rollup_dims.wanted_at < now() - interval '1 day'`,
      [...base, zone, [...new Set([TOTAL_DIM, ...want.dims])]],
    );
    await client.query('COMMIT');

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const locked = await rows<{ ok: boolean }>(client, `SELECT pg_try_advisory_xact_lock(hashtextextended('metric_rollups:' || $1 || ':' || $2, 0)) AS ok`, [place.subAccountId, kind]);
    if (!locked[0]?.ok) {
      await client.query('ROLLBACK');
      return;
    }
    await client.query(`DELETE FROM metric_rollup_dims WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND wanted_at < now() - interval '30 days'`, base);
    const marks = await rows<{ id: string; hour: Date }>(client, 'SELECT id::text AS id, hour FROM metric_rollup_marks WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3', base);
    const kept = await rows<{ zone: string; dim: string }>(client, 'SELECT zone, dim FROM metric_rollup_dims WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3', base);
    const bounds = await rows<{ first: Date | null; last: Date | null }>(
      client,
      'SELECT min(created_at) AS first, max(created_at) AS last FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL',
      base,
    );
    const env = await filterEnv(client, place, kind, ALL, { linked: false });
    for (const z of [...new Set(kept.map((k) => k.zone))]) {
      const today = dateOf(now, z);
      const firstAt = bounds[0]?.first?.getTime();
      const since = firstAt === undefined ? today : dateOf(firstAt, z);
      const lastAt = bounds[0]?.last?.getTime();
      const last = lastAt === undefined || dateOf(lastAt, z) < today ? today : dateOf(lastAt, z);
      const days = daysFrom(since < today ? since : today, last);
      const inRange = new Set<string>(days);
      const marked = new Set<string>();
      for (const m of marks) for (const d of daysOfHour(m.hour.getTime(), z)) marked.add(d);
      for (const { dim } of kept.filter((k) => k.zone === z)) {
        const field = fieldOf(env, dim);
        if (field === undefined) continue;
        const have = new Set(
          (await rows<{ day: string }>(client, 'SELECT day::text AS day FROM metric_rollup_days WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND zone = $4 AND dim = $5', [...base, z, dim])).map(
            (r) => r.day,
          ),
        );
        const due = new Set<LocalDate>([...days.filter((d) => !have.has(d)), ...([...marked].filter((d) => have.has(d) || inRange.has(d)) as LocalDate[])]);
        if (due.size > 0) {
          const sorted = [...due].sort();
          const first = sorted[0] as LocalDate;
          const lastDue = sorted[sorted.length - 1] as LocalDate;
          const { groups } = await aggregateRecords(client, env, ALL, {
            createdFrom: new Date(startOfDay(first, z)).toISOString(),
            createdTo: new Date(startOfDay(addDays(lastDue, 1), z)).toISOString(),
            dayIn: z,
            ...(field === null ? {} : { groupBy: [field] }),
          });
          const counted = groups.filter((g) => g.day !== null && due.has(g.day as LocalDate) && g.count > 0);
          await client.query('DELETE FROM metric_rollup_days WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND zone = $4 AND dim = $5 AND day = ANY ($6::date[])', [...base, z, dim, sorted]);
          await client.query(
            `INSERT INTO metric_rollup_days (sub_account_id, account_id, kind, zone, dim, day) SELECT $1, $2, $3, $4, $5, d FROM unnest($6::date[]) d`,
            [...base, z, dim, sorted],
          );
          await client.query(
            `INSERT INTO metric_rollups (sub_account_id, account_id, kind, zone, dim, day, value, n)
               SELECT $1, $2, $3, $4, $5, d, v, n FROM unnest($6::date[], $7::text[], $8::bigint[]) AS x(d, v, n)`,
            [...base, z, dim, counted.map((g) => g.day), counted.map((g) => g.keys[0] ?? null), counted.map((g) => g.count)],
          );
        }
        await client.query(
          `UPDATE metric_rollup_dims SET since = $6::date WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND zone = $4 AND dim = $5 AND since IS DISTINCT FROM $6::date`,
          [...base, z, dim, days[0] ?? today],
        );
      }
    }
    await client.query('DELETE FROM metric_rollup_marks WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::bigint[])', [place.subAccountId, place.accountId, marks.map((m) => m.id)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
