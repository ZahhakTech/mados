// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fromZonedInput, toZonedInput } from '../../i18n/format.ts';
import type { BusinessHours } from './types.ts';

export type GridView = 'day' | 'week' | 'month';

const DAY_MS = 86_400_000;
const dayIndex = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
const fromIndex = (index: number) => new Date(index * DAY_MS).toISOString().slice(0, 10);

export function addDays(date: string, n: number): string {
  return fromIndex(dayIndex(date) + n);
}

export function weekdayOf(date: string): number {
  return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function weekStart(date: string, firstDay = 1): string {
  return addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() - firstDay + 7) % 7));
}

export function addMonths(date: string, n: number): string {
  const [y = 1970, m = 1, d = 1] = date.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

export function daysOf(view: GridView, anchor: string, firstDay = 1): string[] {
  if (view === 'day') return [anchor];
  if (view === 'week') return Array.from({ length: 7 }, (_, i) => addDays(weekStart(anchor, firstDay), i));
  const first = `${anchor.slice(0, 7)}-01`;
  const start = weekStart(first, firstDay);
  const end = addDays(addMonths(first, 1), -1);
  const weeks = Math.ceil((dayIndex(end) - dayIndex(start) + 1) / 7);
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(start, i));
}

export function step(view: GridView, anchor: string, by: 1 | -1): string {
  if (view === 'day') return addDays(anchor, by);
  if (view === 'week') return addDays(anchor, 7 * by);
  return addMonths(anchor, by);
}

export const dateAt = (date: string) => new Date(`${date}T00:00:00Z`);

const minutesOfTime = (time: string) => {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
};

export function wallClock(iso: string, zone: string): { date: string; minutes: number } {
  const local = toZonedInput(iso, zone);
  return { date: local.slice(0, 10), minutes: minutesOfTime(local.slice(11, 16)) };
}

export function instantOf(date: string, minutes: number, zone: string): string | null {
  const h = String(Math.floor(minutes / 60)).padStart(2, '0');
  const m = String(minutes % 60).padStart(2, '0');
  return fromZonedInput(`${date}T${h}:${m}`, zone);
}

export interface Placed<T> {
  key: string;
  date: string;
  from: number;
  to: number;
  item: T;
}

export function place<T>(items: readonly T[], keyOf: (item: T) => string, span: (item: T) => { start: string; end: string }, zone: string): Placed<T>[] {
  return items.map((item) => {
    const { start, end } = span(item);
    const from = wallClock(start, zone);
    const to = wallClock(end, zone);
    const until = to.date === from.date ? to.minutes : 24 * 60;
    return { key: keyOf(item), date: from.date, from: from.minutes, to: Math.max(until, from.minutes + 15), item };
  });
}

export interface Slotted<T> extends Placed<T> {
  x: number;
  width: number;
  layer: number;
  coveredFrom: number | null;
}

const STAGGER = 30;
const STEP_IN = 0.25;

const overlaps = (a: { from: number; to: number }, b: { from: number; to: number }) => a.from < b.to && b.from < a.to;

export function sideBySide<T>(day: readonly Placed<T>[]): Slotted<T>[] {
  const sorted = [...day].sort((a, b) => a.from - b.from || b.to - a.to || a.key.localeCompare(b.key));
  const out: Slotted<T>[] = [];
  let group: { item: Placed<T>; column: number }[] = [];
  let groupEnd = -1;
  const close = () => {
    const items = group.map((g) => g.item);
    const staggered = items.every((a, i) => items.every((b, j) => i === j || !overlaps(a, b) || Math.abs(a.from - b.from) >= STAGGER));
    if (staggered) {
      const layers: number[] = [];
      items.forEach((item, i) => {
        const under = items.slice(0, i).filter((o) => overlaps(o, item));
        layers[i] = under.reduce((most, o) => Math.max(most, (layers[items.indexOf(o)] ?? 0) + 1), 0);
      });
      items.forEach((item, i) => {
        const layer = layers[i] ?? 0;
        const above = items.filter((o, j) => j > i && (layers[j] ?? 0) > layer && overlaps(o, item)).map((o) => o.from);
        const x = Math.min(layer * STEP_IN, 0.5);
        out.push({ ...item, x, width: 1 - x, layer, coveredFrom: above.reduce<number | null>((least, m) => (least === null ? m : Math.min(least, m)), null) });
      });
    } else {
      const columns = group.reduce((most, g) => Math.max(most, g.column + 1), 1);
      for (const g of group) {
        let span = 1;
        while (g.column + span < columns && !group.some((o) => o.column === g.column + span && overlaps(o.item, g.item))) span++;
        out.push({ ...g.item, x: g.column / columns, width: span / columns, layer: 0, coveredFrom: null });
      }
    }
    group = [];
    groupEnd = -1;
  };
  for (const item of sorted) {
    if (group.length && item.from >= groupEnd) close();
    const ends: number[] = [];
    for (const g of group) ends[g.column] = Math.max(ends[g.column] ?? 0, g.item.to);
    let column = 0;
    while (ends[column] !== undefined && (ends[column] ?? 0) > item.from) column++;
    group.push({ item, column });
    groupEnd = Math.max(groupEnd, item.to);
  }
  if (group.length) close();
  return out;
}

export function opening(hours: readonly (BusinessHours | null)[], date: string, zone: string): number | null {
  const weekday = (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const)[weekdayOf(date)];
  let earliest: number | null = null;
  for (const h of hours) {
    if (!h) continue;
    for (const w of h.weekly.filter((x) => x.day === weekday).flatMap((x) => x.windows)) {
      const at = fromZonedInput(`${date}T${w.opens}`, h.timeZone);
      if (!at) continue;
      const local = wallClock(at, zone);
      const minutes = local.date === date ? local.minutes : local.date < date ? 0 : null;
      if (minutes !== null && (earliest === null || minutes < earliest)) earliest = minutes;
    }
  }
  return earliest;
}
