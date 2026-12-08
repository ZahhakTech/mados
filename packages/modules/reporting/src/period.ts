// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid } from '@mados/record-core';
import { addDays, addMonths, dateOf, firstDateOf, instantAt, nextFirstDate, offsetAt, startOfDay, type LocalDate } from '@mados/shared/local-time';
import type { Compare, Period } from './schemas.ts';

export interface Span {
  from: number;
  to: number;
}

export type Interval = 'day' | 'week' | 'month';

export function bucketOf(date: LocalDate, interval: Interval): LocalDate {
  return firstDateOf(date, interval);
}

export function buckets(span: Span, zone: string, interval: Interval): LocalDate[] {
  const first = bucketOf(dateOf(span.from, zone), interval);
  const last = dateOf(Math.max(span.from, span.to - 1), zone);
  const out: LocalDate[] = [];
  for (let d = first; d <= last && out.length < 2000; d = nextFirstDate(d, interval)) out.push(d);
  return out;
}

export function resolvePeriod(period: Period, zone: string, now: number, path = 'period'): Span {
  if ('from' in period) {
    const from = Date.parse(period.from);
    const to = Date.parse(period.to);
    if (!(to > from)) throw invalid(path, 'The period is not valid: it ends before it starts.');
    return { from, to };
  }
  const today = dateOf(now, zone);
  const days = (first: LocalDate, afterLast: LocalDate): Span => ({ from: startOfDay(first, zone), to: startOfDay(afterLast, zone) });
  const week = firstDateOf(today, 'week');
  const month = firstDateOf(today, 'month');
  const year = `${today.slice(0, 4)}-01-01` as LocalDate;
  switch (period.preset) {
    case 'today':
      return days(today, addDays(today, 1));
    case 'yesterday':
      return days(addDays(today, -1), today);
    case 'this-week':
      return days(week, addDays(week, 7));
    case 'last-week':
      return days(addDays(week, -7), week);
    case 'this-month':
      return days(month, addMonths(month, 1));
    case 'last-month':
      return days(addMonths(month, -1), month);
    case 'last-7-days':
      return days(addDays(today, -6), addDays(today, 1));
    case 'last-30-days':
      return days(addDays(today, -29), addDays(today, 1));
    case 'last-90-days':
      return days(addDays(today, -89), addDays(today, 1));
    case 'this-year':
      return days(year, addMonths(year, 12));
    case 'last-12-months':
      return days(addDays(addMonths(today, -12), 1), addDays(today, 1));
  }
}

const isLeapDay = (date: LocalDate): boolean => date.endsWith('-02-29');

function yearBefore(at: number, zone: string, leapDay: 'back' | 'forward'): number {
  const date = dateOf(at, zone);
  const earlier = isLeapDay(date) && leapDay === 'forward' ? addDays(addMonths(date, -12), 1) : addMonths(date, -12);
  const start = startOfDay(date, zone);
  if (at === start) return startOfDay(earlier, zone);
  const wall = at + offsetAt(at, zone) - Date.parse(`${date}T00:00:00Z`);
  const ms = wall % 1000;
  const seconds = Math.floor(wall / 1000);
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
  return instantAt(earlier, time, zone) + ms;
}

export function previousOf(span: Span, compare: Compare, zone: string): Span {
  if (compare === 'previous-period') return { from: span.from - (span.to - span.from), to: span.from };
  const first = dateOf(span.from, zone);
  const from = yearBefore(span.from, zone, 'back');
  const to = yearBefore(span.to, zone, isLeapDay(first) && dateOf(span.to, zone) === first ? 'back' : 'forward');
  const end = to > from ? to : from + (span.to - span.from);
  return { from, to: Math.min(end, span.from) };
}

export function isoSpan(span: Span): { from: string; to: string } {
  return { from: new Date(span.from).toISOString(), to: new Date(span.to).toISOString() };
}
