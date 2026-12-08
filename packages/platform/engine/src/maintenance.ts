// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';

export const HISTORY_DAYS = 90;
export const ENROLLMENT_KEY_DAYS = 8;
export const DAYS_AHEAD = 7;

export interface MaintenanceResult {
  made: number;
  dropped: string[];
  kept: string[];
}

const DAY_MS = 86_400_000;
const day = (date: Date) => date.toISOString().slice(0, 10);

export async function maintain(system: pg.Pool, given?: Date): Promise<MaintenanceResult> {
  const now = given ?? (await system.query<{ now: Date }>('SELECT now() AS now')).rows[0]?.now;
  if (now === undefined) throw new Error('the database gave no time');
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const ahead = day(new Date(today.getTime() + DAYS_AHEAD * DAY_MS));
  const result: MaintenanceResult = { made: 0, dropped: [], kept: [] };
  let oldest: Promise<Date | null> | undefined;
  const oldestStart = () =>
    (oldest ??= system.query<{ at: Date | null }>('SELECT engine.oldest_pending_start() AS at').then((r) => r.rows[0]?.at ?? null));

  for (const [parent, keepDays] of [
    ['history', HISTORY_DAYS],
    ['enrollment', HISTORY_DAYS],
    ['enrollment_key', ENROLLMENT_KEY_DAYS],
  ] as const) {
    const from = day(new Date(today.getTime() - (parent === 'enrollment_key' ? ENROLLMENT_KEY_DAYS : 1) * DAY_MS));
    const { rows } = await system.query<{ made: number }>('SELECT engine.ensure_day_partitions($1, $2::date, $3::date) AS made', [parent, from, ahead]);
    result.made += rows[0]?.made ?? 0;

    const oldest = new Date(today.getTime() - keepDays * DAY_MS);
    const { rows: partitions } = await system.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_class p ON p.oid = i.inhparent
         JOIN pg_namespace n ON n.oid = p.relnamespace
        WHERE n.nspname = 'engine' AND p.relname = $1
        ORDER BY c.relname`,
      [parent],
    );
    for (const { name } of partitions) {
      const match = /_(\d{4})(\d{2})(\d{2})$/.exec(name);
      if (!match) continue;
      const date = `${match[1]}-${match[2]}-${match[3]}`;
      if (new Date(`${date}T00:00:00Z`) >= oldest) continue;
      const { rows: outcome } = await system.query<{ outcome: string }>('SELECT engine.drop_day($1, $2::date, $3::timestamptz) AS outcome', [
        parent,
        date,
        parent === 'enrollment_key' ? null : await oldestStart(),
      ]);
      if (outcome[0]?.outcome === 'dropped') result.dropped.push(name);
      else if (outcome[0]?.outcome === 'kept') result.kept.push(name);
    }
  }
  return result;
}
