// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import { instant, local } from '../_support/calendars.ts';
import { clock } from '../_support/steps.ts';

export const PARIS = 'Europe/Paris';
export const DAY = 86_400_000;
export const HOUR = 3_600_000;

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Day = (typeof WEEKDAYS)[number];

export function weekdayOf(at: number, timeZone: string): Day {
  const { date } = local(new Date(at).toISOString(), timeZone);
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? 'sun';
}

export function nextLocal(h: Harness, day: Day | null, time: string, timeZone: string, after = 0): number {
  const from = clock(h) + after;
  for (let i = 0; i < 9; i++) {
    const { date } = local(new Date(from + i * DAY).toISOString(), timeZone);
    const at = Date.parse(instant(date, time, timeZone));
    if (at > from && (day === null || weekdayOf(at, timeZone) === day)) return at;
  }
  throw new Error(`no ${day ?? 'day'} at ${time} in ${timeZone} within 9 days`);
}

export function localText(at: number | string, timeZone: string): string {
  const { date, time } = local(typeof at === 'number' ? new Date(at).toISOString() : at, timeZone);
  return `${date} ${time}`;
}
