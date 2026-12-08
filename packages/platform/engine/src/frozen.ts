// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';

export type Frozen = 'trash' | 'paused';

type Queryable = Pick<pg.ClientBase, 'query'>;

interface Place {
  sub_account_id: string | null;
  account_id: string;
}

export const PARKED = 'infinity';

export async function frozenAmong(db: Queryable, rows: readonly Place[]): Promise<Map<string, Frozen>> {
  const places = new Map<string, string>();
  for (const row of rows) if (row.sub_account_id !== null) places.set(row.sub_account_id, row.account_id);
  if (places.size === 0) return new Map();
  const { rows: frozen } = await db.query<{ sub: string; why: Frozen }>(
    `SELECT x.sub::text AS sub, f.why FROM unnest($1::uuid[], $2::uuid[]) AS x(sub, account), LATERAL (SELECT engine.place_frozen(x.account, x.sub) AS why) f
      WHERE f.why IS NOT NULL`,
    [[...places.keys()], [...places.values()]],
  );
  return new Map(frozen.map((row) => [row.sub, row.why]));
}

export async function frozenWhy(db: Queryable, place: Place): Promise<Frozen | null> {
  return place.sub_account_id === null ? null : ((await frozenAmong(db, [place])).get(place.sub_account_id) ?? null);
}

export async function thaw(system: pg.Pool): Promise<number> {
  const { rows } = await system.query<{ n: number }>(
    `WITH back AS MATERIALIZED (
       SELECT p.sub, p.account FROM (
         SELECT sub_account_id AS sub, account_id AS account FROM engine.pending WHERE state = 0 AND run_at = '${PARKED}'
         UNION SELECT sub_account_id, account_id FROM engine.scheduled_event WHERE run_at = '${PARKED}' AND sub_account_id IS NOT NULL
         UNION SELECT sub_account_id, account_id FROM engine.dispatch WHERE state = 0 AND run_at = '${PARKED}') p
        WHERE engine.place_frozen(p.account, p.sub) IS NULL),
     steps AS (
       UPDATE engine.pending p SET run_at = now() FROM back
        WHERE p.sub_account_id = back.sub AND p.account_id = back.account AND p.state IN (0, 3) AND p.run_at = '${PARKED}' RETURNING 1),
     events AS (
       UPDATE engine.scheduled_event s SET run_at = s.missed_at FROM back
        WHERE s.sub_account_id = back.sub AND s.account_id = back.account AND s.run_at = '${PARKED}' AND s.missed_at IS NOT NULL RETURNING 1),
     sends AS (
       UPDATE engine.dispatch d SET run_at = now(), last_error = jsonb_build_object('code', 'missed', 'why', d.last_error ->> 'why') FROM back
        WHERE d.sub_account_id = back.sub AND d.account_id = back.account AND d.state = 0 AND d.run_at = '${PARKED}' RETURNING 1)
     SELECT ((SELECT count(*) FROM steps) + (SELECT count(*) FROM events) + (SELECT count(*) FROM sends))::int AS n`,
  );
  return rows[0]?.n ?? 0;
}
