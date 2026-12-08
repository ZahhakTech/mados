// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { clockOf } from '@mados/shared/local-time';
import { currencyDisplay } from '@mados/shared/money';
import { decimalMarkOf } from '@mados/shared/money-text';
import { displayPhone } from '@mados/shared/phone';

export type HourCycle = 'h12' | 'h23';

export function hourCycleOf(country: string | null | undefined): HourCycle | null {
  const clock = clockOf(country);
  return clock === null ? null : clock === '24h' ? 'h23' : 'h12';
}

export interface FormatOptions {
  locale: string;
  timeZone: string;
  hourCycle: HourCycle;
}

export interface Formatters {
  date: (value: Date) => string;
  month: (value: Date) => string;
  time: (value: Date) => string;
  dateTime: (value: Date) => string;
  zonedTime: (value: Date) => string;
  number: (value: number) => string;
  money: (value: number, currency: string) => string;
  micros: (amountMicros: number | bigint, currency: string) => string;
  list: (values: readonly string[]) => string;
  phone: (value: string) => string;
}

export function microsToDecimal(amountMicros: number | bigint): string {
  const n = typeof amountMicros === 'bigint' ? amountMicros : BigInt(Math.round(amountMicros));
  const abs = n < 0n ? -n : n;
  const fraction = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${(abs / 1_000_000n).toString()}${fraction ? `.${fraction}` : ''}`;
}

export function addMicros(...amounts: (number | bigint)[]): number {
  return Number(amounts.reduce<bigint>((sum, a) => sum + (typeof a === 'bigint' ? a : BigInt(Math.round(a))), 0n));
}

export type MicrosReading = { micros: number } | { problem: 'malformed' };

export function readMicros(text: string, currency?: string): MicrosReading | null {
  const cleaned = text.replace(/[\s\u00a0\u2007\u2009\u202f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g, '');
  if (cleaned === '') return null;
  const malformed = { problem: 'malformed' } as const;
  const minus = /^[-\u2212]/.test(cleaned);
  const body = minus ? cleaned.slice(1) : cleaned;
  if (!/^[\d.,]+$/.test(body) || !/\d/.test(body)) return malformed;
  const exact = (whole: string, fraction: string): MicrosReading => {
    if (!/^\d*$/.test(whole) || !/^\d{0,6}$/.test(fraction)) return malformed;
    const micros = BigInt(whole || '0') * 1_000_000n + BigInt(fraction.padEnd(6, '0') || '0');
    if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return malformed;
    return { micros: minus ? -Number(micros) : Number(micros) };
  };
  const grouped = (digits: string, mark: string): string | null => (new RegExp(`^\\d{1,3}(?:\\${mark}\\d{3})*$`).test(digits) ? digits.split(mark).join('') : null);
  const at = Math.max(body.lastIndexOf('.'), body.lastIndexOf(','));
  if (at < 0) return exact(body, '');
  const mark = body.charAt(at);
  const other = mark === '.' ? ',' : '.';
  const before = body.slice(0, at);
  const after = body.slice(at + 1);
  const decimal = decimalMarkOf(body, currency) !== null;
  if (!decimal) {
    const whole = body.includes(other) ? null : grouped(body, mark);
    return whole === null ? malformed : exact(whole, '');
  }
  if (before.includes(mark)) return malformed;
  const whole = before.includes(other) ? grouped(before, other) : before;
  return whole === null ? malformed : exact(whole, after);
}

export function typedMicros(amountMicros: number, locale: string): string {
  const exact = microsToDecimal(amountMicros);
  const minimumFractionDigits = exact.split('.')[1]?.length === 3 ? 4 : 0;
  return new Intl.NumberFormat(locale, { numberingSystem: 'latn', useGrouping: false, minimumFractionDigits, maximumFractionDigits: 6 }).format(exact as Intl.StringNumericLiteral);
}

export function parseMicros(text: string, currency?: string): number | null {
  const reading = readMicros(text, currency);
  return reading !== null && 'micros' in reading && reading.micros >= 0 ? reading.micros : null;
}

const wallClockFormats = new Map<string, Intl.DateTimeFormat>();

function zonedParts(at: Date, timeZone: string): Record<string, number> {
  let format = wallClockFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (wallClockFormats.size >= 8) wallClockFormats.clear();
    wallClockFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(at);
  return Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
}

export function toZonedInput(iso: string, timeZone: string): string {
  const p = zonedParts(new Date(iso), timeZone);
  const two = (n: number | undefined) => String(n ?? 0).padStart(2, '0');
  return `${String(p['year'] ?? 1970)}-${two(p['month'])}-${two(p['day'])}T${two(p['hour'])}:${two(p['minute'])}`;
}

export function fromZonedInput(value: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
  let at = wall;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(at), timeZone);
    const seen = Date.UTC(p['year'] ?? 1970, (p['month'] ?? 1) - 1, p['day'] ?? 1, p['hour'] ?? 0, p['minute'] ?? 0, p['second'] ?? 0);
    at += wall - seen;
  }
  return new Date(at).toISOString();
}

export function createFormatters({ locale, timeZone, hourCycle }: FormatOptions): Formatters {
  const date = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium' });
  const month = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'long', year: 'numeric' });
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit', hourCycle });
  const dateTime = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short', hourCycle });
  const zoned = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit', hourCycle, timeZoneName: 'short' });
  const number = new Intl.NumberFormat(locale);
  const list = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' });
  return {
    list: (values) => list.format(values),
    phone: (value) => displayPhone(value),
    date: (v) => date.format(v),
    month: (v) => month.format(v),
    time: (v) => time.format(v),
    dateTime: (v) => dateTime.format(v),
    zonedTime: (v) => zoned.format(v),
    number: (v) => number.format(v),
    money: (v, currency) => new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: currencyDisplay(locale, currency) }).format(v),
    micros: (v, currency) => new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: currencyDisplay(locale, currency) }).format(microsToDecimal(v) as Intl.StringNumericLiteral),
  };
}

export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function deviceRegion(): string | null {
  try {
    const region = typeof navigator === 'undefined' ? undefined : new Intl.Locale(navigator.language).maximize().region;
    return region !== undefined && /^[A-Z]{2}$/.test(region) ? region : null;
  } catch {
    return null;
  }
}

export function deviceHourCycle(): HourCycle {
  try {
    const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
    return cycle === 'h23' || cycle === 'h24' ? 'h23' : 'h12';
  } catch {
    return 'h12';
  }
}
