// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { BoundedLocalDate } from '@mados/shared/local-time';

export const BUSINESS_HOURS = 'general.business-hours';

const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time of day as HH:MM, such as 09:30');
const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const OpenWindow = z
  .object({ opens: LocalTime, closes: z.union([LocalTime, z.literal('24:00')]) })
  .refine((w) => w.opens < w.closes, { message: 'A window closes after it opens.' });

export const BusinessHoursValue = z
  .object({
    weekly: z.array(z.object({ day: Weekday, windows: z.array(OpenWindow).min(1) })),
    exceptions: z.array(z.object({ date: BoundedLocalDate, windows: z.array(OpenWindow).default([]), name: z.string().trim().min(1).max(100).optional() })).default([]),
  })
  .refine((h) => new Set(h.weekly.map((d) => d.day)).size === h.weekly.length, { message: 'Give each day once.', path: ['weekly'] })
  .refine((h) => new Set(h.exceptions.map((e) => e.date)).size === h.exceptions.length, { message: 'Give each date once.', path: ['exceptions'] });
export type BusinessHoursValue = z.output<typeof BusinessHoursValue>;

export const BusinessHours = z.object({
  timeZone: z.string(),
  weekly: z.array(z.object({ day: Weekday, windows: z.array(z.object({ opens: z.string(), closes: z.string() })) })),
  exceptions: z.array(z.object({ date: z.string(), windows: z.array(z.object({ opens: z.string(), closes: z.string() })), name: z.string().optional() })),
});
export type BusinessHours = z.output<typeof BusinessHours>;

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const DAY_NAMES: Record<(typeof DAYS)[number], string> = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

const windowsText = (windows: readonly { opens: string; closes: string }[]) => (windows.length === 0 ? 'closed' : windows.map((w) => `${w.opens} to ${w.closes}`).join(' and '));

export function hoursText(hours: BusinessHours, today: string, upcoming = 10): string {
  const byDay = DAYS.map((day) => ({ day, text: windowsText(hours.weekly.find((d) => d.day === day)?.windows ?? []) }));
  const runs: { from: string; to: string; text: string }[] = [];
  for (const { day, text } of byDay) {
    const last = runs[runs.length - 1];
    if (last && last.text === text) last.to = DAY_NAMES[day];
    else runs.push({ from: DAY_NAMES[day], to: DAY_NAMES[day], text });
  }
  const next = (a: string, b: string) => DAYS.findIndex((d) => DAY_NAMES[d] === b) - DAYS.findIndex((d) => DAY_NAMES[d] === a) === 1;
  const week = runs.map((r) => `${r.from === r.to ? r.from : `${r.from} ${next(r.from, r.to) ? 'and' : 'to'} ${r.to}`} ${r.text}`).join('; ');
  const dates = hours.exceptions
    .filter((e) => e.date >= today)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .slice(0, upcoming)
    .map((e) => `${e.windows.length === 0 ? 'Closed on' : 'Open'} ${e.date}${e.windows.length === 0 ? '' : ` ${windowsText(e.windows)}`}${e.name ? ` (${e.name})` : ''}`);
  return `${week} (times in ${hours.timeZone}).${dates.length ? ` ${dates.join('. ')}.` : ''}`;
}

export function todayIn(timeZone: string, now: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}

