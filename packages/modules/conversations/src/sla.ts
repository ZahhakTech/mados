// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BusinessHours } from './schemas.ts';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const MINUTE = 60_000;

function offsetAt(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, p.value]),
  );
  const local = Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), Number(parts['hour']), Number(parts['minute']), Number(parts['second']));
  return local - Math.floor(instant / 1000) * 1000;
}

function zoned(date: string, time: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time === '24:00' ? [24, 0] : time.split(':').map(Number);
  const guess = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0);
  const first = guess - offsetAt(guess, timeZone);
  return guess - offsetAt(first, timeZone);
}

function localDate(instant: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant));
}

function nextDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 1)).toISOString().slice(0, 10);
}

function windowsOn(date: string, hours: BusinessHours): [number, number][] {
  const exception = hours.exceptions.find((e) => e.date === date);
  const [y, m, d] = date.split('-').map(Number);
  const day = DAYS[new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).getUTCDay()];
  const windows = exception ? exception.windows : (hours.weekly.find((w) => w.day === day)?.windows ?? []);
  return windows.map((w) => [zoned(date, w.opens, hours.timeZone), zoned(date, w.closes, hours.timeZone)] as [number, number]).filter(([a, b]) => b > a);
}

export function addBusinessMinutes(start: Date, minutes: number, hours: BusinessHours): Date | null {
  let left = minutes * MINUTE;
  let date = localDate(start.getTime() - 86_400_000, hours.timeZone);
  for (let i = 0; i < 400; i++) {
    for (const [open, close] of windowsOn(date, hours)) {
      const from = Math.max(open, start.getTime());
      if (from >= close) continue;
      if (close - from >= left) return new Date(from + left);
      left -= close - from;
    }
    date = nextDate(date);
  }
  return null;
}

export function businessMinutesBetween(from: Date, to: Date, hours: BusinessHours): number {
  if (to <= from) return 0;
  let total = 0;
  let date = localDate(from.getTime() - 86_400_000, hours.timeZone);
  for (let i = 0; i < 400; i++) {
    for (const [open, close] of windowsOn(date, hours)) {
      const a = Math.max(open, from.getTime());
      const b = Math.min(close, to.getTime());
      if (b > a) total += b - a;
    }
    if (zoned(date, '00:00', hours.timeZone) > to.getTime()) break;
    date = nextDate(date);
  }
  return Math.round(total / MINUTE);
}

export function isOpenAt(at: number, hours: BusinessHours): boolean {
  return windowsOn(localDate(at, hours.timeZone), hours).some(([open, close]) => at >= open && at < close);
}

export const ALWAYS_OPEN: BusinessHours = {
  timeZone: 'UTC',
  weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })),
  exceptions: [],
};
