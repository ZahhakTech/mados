// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one } from '@mados/record-core';
import type { ClientBase } from 'pg';

export interface TextRamp {
  newForDays: number;
  perDay: readonly number[];
}

export const DEFAULT_TEXT_RAMP: TextRamp = { newForDays: 30, perDay: [100, 250, 500, 750, 1500, 2250, 3000, 5000] };

const DAY_MS = 86_400_000;
const LOOK_AHEAD_DAYS = 31;

export interface TextVolume {
  perDay: number;
  dueToday: number;
  place: (wanted: number) => { waitUntil: number | null; cap: number | null };
  nextDayAt: number;
}

export function placeWithin(volume: TextVolume, wanted: number, opening: (at: number) => number): { waitUntil: number | null; cap: number | null } {
  let at = wanted;
  for (let turn = 0; turn < LOOK_AHEAD_DAYS; turn++) {
    const placed = volume.place(at);
    if (placed.waitUntil === null) return { waitUntil: at === wanted ? null : at, cap: placed.cap };
    at = opening(placed.waitUntil);
  }
  return { waitUntil: at, cap: null };
}

export async function textVolume(db: ClientBase, ramp: TextRamp): Promise<TextVolume | null> {
  if (ramp.perDay.length === 0) return null;
  const row = await one<{ account_made: Date; first_day: string | null; today: string; counts: number[]; per_day: number[] | null }>(
    db,
    "SELECT account_made, to_char(first_day, 'YYYY-MM-DD') AS first_day, to_char(today, 'YYYY-MM-DD') AS today, counts, per_day FROM public.conversations_text_volume($1, $2)",
    [ramp.newForDays, LOOK_AHEAD_DAYS],
  );
  if (!row) return null;
  const perDay = row.per_day ?? ramp.perDay;
  const today = Date.parse(`${row.today}T00:00:00Z`);
  const first = row.first_day === null ? today : Date.parse(`${row.first_day}T00:00:00Z`);
  const newUntil = row.account_made.getTime() + ramp.newForDays * DAY_MS;
  const capOn = (dayStart: number): number | null => {
    if (dayStart >= newUntil) return null;
    const level = Math.max(0, Math.round((dayStart - first) / DAY_MS));
    return perDay[Math.min(level, perDay.length - 1)] ?? null;
  };
  const counts = row.counts;
  return {
    perDay: capOn(today) ?? 0,
    dueToday: counts[0] ?? 0,
    nextDayAt: today + DAY_MS,
    place(wanted) {
      const from = Math.max(0, Math.floor((wanted - today) / DAY_MS));
      if (from >= counts.length) return { waitUntil: null, cap: null };
      for (let i = from; i < counts.length; i++) {
        const dayStart = today + i * DAY_MS;
        const cap = capOn(dayStart);
        if (cap === null || (counts[i] ?? 0) < cap) return { waitUntil: i === from ? null : dayStart, cap };
      }
      return { waitUntil: today + counts.length * DAY_MS, cap: null };
    },
  };
}
