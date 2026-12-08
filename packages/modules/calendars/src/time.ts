// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expandRecurrence, parseRecurrence, type Occurrence as RecurrenceOccurrence, type RecurrenceProblem } from '@mados/shared';
import { clockOf, type Clock } from '@mados/shared/local-time';

const MINUTE = 60_000;
const DAY = 86_400_000;

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const DAY_NAMES: Readonly<Record<Weekday, string>> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

export interface Window {
  opens: string;
  closes: string;
}

export interface Hours {
  timeZone: string;
  weekly: { day: Weekday; windows: Window[] }[];
  exceptions: { date: string; windows: Window[] }[];
}

export interface Span {
  start: number;
  end: number;
}

const offsetFormats = new Map<string, Intl.DateTimeFormat>();

export function offsetAt(timeZone: string, at: number): number {
  let format = offsetFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
    offsetFormats.set(timeZone, format);
  }
  const part = format.formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(part);
  if (!match?.[1]) return 0;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

export function offsetText(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function parseOffset(text: string): number {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(text);
  if (!match) return Number.NaN;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

function wallOf(date: string, time: string): number {
  const [y = 0, mo = 1, d = 1] = date.split('-').map(Number);
  const [hh = 0, mm = 0] = time === '24:00' ? [24, 0] : time.split(':').map(Number);
  return Date.UTC(y, mo - 1, d, hh, mm);
}

export interface Resolved {
  at: number;
  exists: boolean;
  choices: number[];
}

export function resolveLocal(date: string, time: string, timeZone: string, offset?: string): Resolved {
  const wall = wallOf(date, time);
  const before = offsetAt(timeZone, wall - 36 * 3_600_000);
  const after = offsetAt(timeZone, wall + 36 * 3_600_000);
  const choices: number[] = [];
  for (const off of [...new Set([before, after, offsetAt(timeZone, wall)])]) {
    const t = wall - off * MINUTE;
    if (offsetAt(timeZone, t) === off && !choices.includes(t)) choices.push(t);
  }
  choices.sort((a, b) => a - b);
  if (choices.length === 0) return { at: wall - before * MINUTE, exists: false, choices };
  if (offset !== undefined) {
    const wanted = parseOffset(offset);
    const picked = choices.find((t) => offsetAt(timeZone, t) === wanted);
    if (picked !== undefined) return { at: picked, exists: true, choices };
  }
  return { at: choices[0] as number, exists: true, choices };
}

export interface LocalParts {
  date: string;
  time: string;
  weekday: Weekday;
  offset: string;
}

const partFormats = new Map<string, Intl.DateTimeFormat>();

export function localOf(at: number, timeZone: string): LocalParts {
  let format = partFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    partFormats.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  const date = `${parts['year'] ?? ''}-${parts['month'] ?? ''}-${parts['day'] ?? ''}`;
  return { date, time: `${parts['hour'] ?? ''}:${parts['minute'] ?? ''}`, weekday: weekdayOf(date), offset: offsetText(offsetAt(timeZone, at)) };
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] as Weekday;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
}

export function zoneName(at: number, timeZone: string): string {
  for (const locale of ['en-US', 'en-GB', 'en-IN', 'en-AU']) {
    const name = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'short' }).formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName')?.value;
    if (name && !/^(GMT|UTC)[+-]/.test(name)) return name;
  }
  const off = offsetAt(timeZone, at);
  return off === 0 ? 'GMT' : `GMT${offsetText(off)}`;
}

export function label(at: number, timeZone: string): string {
  return `${localOf(at, timeZone).time} ${zoneName(at, timeZone)}`;
}

export function dayWords(at: number, timeZone: string, withYear = true): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).formatToParts(new Date(at)).map((p) => [p.type, p.value]),
  );
  return `${parts['weekday'] ?? ''} ${parts['day'] ?? ''} ${parts['month'] ?? ''}${withYear ? ` ${parts['year'] ?? ''}` : ''}`;
}

export function spoken(at: number, timeZone: string, withYear = true, clock: Clock = '12h'): string {
  const time = new Intl.DateTimeFormat(clock === '24h' ? 'en-GB' : 'en-US', clock === '24h' ? { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { timeZone, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(at));
  return `${dayWords(at, timeZone, withYear)}, ${time} ${zoneName(at, timeZone)}`;
}

export function spokenFor(at: number, timeZone: string, withYear: boolean, locale: string | null): string {
  if (locale === null) return spoken(at, timeZone, withYear);
  try {
    const country = new Intl.Locale(locale).region ?? null;
    const when = new Intl.DateTimeFormat(locale, {
      timeZone,
      calendar: 'gregory',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      ...(withYear ? { year: 'numeric' } : {}),
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: clockOf(country) === '24h' ? 'h23' : 'h12',
    }).format(new Date(at));
    return `${when} ${zoneName(at, timeZone)}`;
  } catch {
    return spoken(at, timeZone, withYear);
  }
}

export function windowsOn(hours: Hours, date: string): Window[] {
  const exception = hours.exceptions.find((e) => e.date === date);
  if (exception) return exception.windows;
  const day = weekdayOf(date);
  return hours.weekly.filter((w) => w.day === day).flatMap((w) => w.windows);
}

export function openSpans(hours: Hours, from: number, to: number): Span[] {
  const first = addDays(localOf(from, hours.timeZone).date, -1);
  const last = addDays(localOf(to, hours.timeZone).date, 1);
  const out: Span[] = [];
  for (let date = first; date <= last; date = addDays(date, 1)) {
    for (const w of windowsOn(hours, date)) {
      const start = resolveLocal(date, w.opens, hours.timeZone).at;
      const end = w.closes === '24:00' ? resolveLocal(addDays(date, 1), '00:00', hours.timeZone).at : resolveLocal(date, w.closes, hours.timeZone).at;
      if (end > start && end > from && start < to) out.push({ start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export function merge(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else out.push({ ...span });
  }
  return out;
}

export function intersect(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const x of a) for (const y of b) {
    const start = Math.max(x.start, y.start);
    const end = Math.min(x.end, y.end);
    if (end > start) out.push({ start, end });
  }
  return merge(out);
}

export function covers(spans: readonly Span[], start: number, end: number): boolean {
  return spans.some((s) => s.start <= start && s.end >= end);
}

export function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

export function hoursProblem(hours: Hours, path: string): { path: string; message: string } | null {
  for (const [n, day] of hours.weekly.entries()) {
    for (const [m, w] of day.windows.entries()) {
      if (!(w.closes === '24:00' || w.closes > w.opens)) {
        return { path: `${path}.weekly.${n}.windows.${m}.closes`, message: `On ${DAY_NAMES[day.day]} the hours close at ${w.closes}, before they open at ${w.opens}.` };
      }
    }
  }
  for (const [n, exception] of hours.exceptions.entries()) {
    for (const [m, w] of exception.windows.entries()) {
      if (!(w.closes === '24:00' || w.closes > w.opens)) {
        return { path: `${path}.exceptions.${n}.windows.${m}.closes`, message: `On ${exception.date} the hours close at ${w.closes}, before they open at ${w.opens}.` };
      }
    }
  }
  return null;
}

export interface Rule {
  rule: string;
  timeZone: string;
  startsOn: string;
  startsAt?: string | undefined;
  count?: number | undefined;
  until?: string | undefined;
}

function expanded(rule: Rule): { ok: true; occurrences: RecurrenceOccurrence[] } | { ok: false; problem: RecurrenceProblem } {
  const parsed = parseRecurrence(rule.rule, { count: rule.count, until: rule.until });
  if (!parsed.ok) return parsed;
  return expandRecurrence(parsed.rule, { date: rule.startsOn, time: rule.startsAt ?? '00:00', timeZone: rule.timeZone });
}

export function ruleProblem(rule: Rule): string | null {
  const result = expanded(rule);
  return result.ok ? null : `${result.problem.part}: ${result.problem.message}`;
}

export function ruleOccurrences(rule: Rule): RecurrenceOccurrence[] {
  const result = expanded(rule);
  if (!result.ok) throw new Error(`a series kept a rule that is not valid: ${result.problem.message}`);
  return result.occurrences;
}

export function ruleEndless(rule: Rule): boolean {
  const parsed = parseRecurrence(rule.rule, { count: rule.count, until: rule.until });
  return parsed.ok && parsed.rule.count === null && parsed.rule.until === null;
}

export { DAY, MINUTE };
