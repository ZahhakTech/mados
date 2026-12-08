// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { SANE_YEAR_PATTERN } from '@mados/shared/local-time';

const TYPE_WORDS: Readonly<Record<string, string>> = {
  string: 'text',
  number: 'a number',
  int: 'a whole number',
  bigint: 'a whole number',
  boolean: 'true or false',
  date: 'a date',
  array: 'a list',
  tuple: 'a list',
  set: 'a list',
  object: 'an object',
  record: 'an object',
  map: 'an object',
  file: 'a file',
};

function givenAs(value: unknown): string | null {
  if (typeof value === 'string') return 'text';
  if (typeof value === 'number') return Number.isFinite(value) ? 'a number' : null;
  if (typeof value === 'boolean') return 'true or false';
  if (typeof value === 'bigint') return 'a whole number';
  if (Array.isArray(value)) return 'a list';
  if (value instanceof Date) return 'a date';
  if (typeof value === 'object' && value !== null) return 'an object';
  return null;
}

function valueSaid(value: unknown): string {
  if (value === '') return '""';
  return typeof value === 'string' ? value : String(value);
}

function oneOf(values: readonly unknown[]): string {
  if (values.length === 1) return `Use ${valueSaid(values[0])}.`;
  return `Choose one of: ${values.map(valueSaid).join(', ')}.`;
}

const characters = (n: string) => `${n} character${n === '1' ? '' : 's'}`;
const dateOf = (limit: number | bigint) => new Date(Number(limit)).toISOString();

function tooSmall(issue: { origin: string; minimum: number | bigint; inclusive?: boolean | undefined; exact?: boolean | undefined }): string | undefined {
  const n = String(issue.minimum);
  const inclusive = issue.inclusive !== false;
  switch (issue.origin) {
    case 'array':
    case 'set':
    case 'map':
      if (issue.exact) return `Use exactly ${n}.`;
      if ((inclusive && n === '1') || (!inclusive && n === '0')) return 'Add at least one.';
      return inclusive ? `Add at least ${n}.` : `Add more than ${n}.`;
    case 'string':
      if (issue.exact) return `Use exactly ${characters(n)}.`;
      if ((inclusive && n === '1') || (!inclusive && n === '0')) return 'This is required.';
      return inclusive ? `Use at least ${characters(n)}.` : `Use more than ${characters(n)}.`;
    case 'number':
    case 'int':
    case 'bigint':
      return inclusive ? `Use ${n} or more.` : `Use more than ${n}.`;
    case 'date':
      return inclusive ? `Use ${dateOf(issue.minimum)} or later.` : `Use a date after ${dateOf(issue.minimum)}.`;
    case 'file':
      return `Use a file of at least ${n} bytes.`;
    default:
      return undefined;
  }
}

function tooBig(issue: { origin: string; maximum: number | bigint; inclusive?: boolean | undefined; exact?: boolean | undefined }): string | undefined {
  const n = String(issue.maximum);
  const inclusive = issue.inclusive !== false;
  switch (issue.origin) {
    case 'array':
    case 'set':
    case 'map':
      if (issue.exact) return `Use exactly ${n}.`;
      return inclusive ? `Use at most ${n}.` : `Use fewer than ${n}.`;
    case 'string':
      if (issue.exact) return `Use exactly ${characters(n)}.`;
      return inclusive ? `Use at most ${characters(n)}.` : `Use fewer than ${characters(n)}.`;
    case 'number':
    case 'int':
    case 'bigint':
      return inclusive ? `Use ${n} or less.` : `Use less than ${n}.`;
    case 'date':
      return inclusive ? `Use ${dateOf(issue.maximum)} or earlier.` : `Use a date before ${dateOf(issue.maximum)}.`;
    case 'file':
      return `Use a file of at most ${n} bytes.`;
    default:
      return undefined;
  }
}

const FORMAT_WORDS: Readonly<Record<string, string>> = {
  email: 'Use an email address, like name@example.com.',
  url: 'Use a web address, like https://example.com.',
  hostname: 'Use a host name, like example.com.',
  uuid: 'Use a valid id.',
  uuidv4: 'Use a valid id.',
  uuidv6: 'Use a valid id.',
  uuidv7: 'Use a valid id.',
  guid: 'Use a valid id.',
  cuid: 'Use a valid id.',
  cuid2: 'Use a valid id.',
  ulid: 'Use a valid id.',
  xid: 'Use a valid id.',
  ksuid: 'Use a valid id.',
  nanoid: 'Use a valid id.',
  datetime: 'Use a date and time, like 2026-11-14T09:30:00Z.',
  date: 'Use a date, like 2026-11-14.',
  time: 'Use a time, like 09:30.',
  duration: 'Use a duration, like P1D for one day.',
  e164: 'Use a phone number with its country code, like +14155550123.',
  ipv4: 'Use an IP address, like 192.0.2.1.',
  ipv6: 'Use an IP address, like 2001:db8::1.',
  cidrv4: 'Use an IP range, like 192.0.2.0/24.',
  cidrv6: 'Use an IP range, like 2001:db8::/32.',
  mac: 'Use a MAC address, like 00:1A:2B:3C:4D:5E.',
  emoji: 'Use an emoji.',
  base64: 'Use base64 text.',
  base64url: 'Use base64url text.',
  json_string: 'Use valid JSON.',
  jwt: 'Use a valid token.',
  lowercase: 'Use lowercase letters only.',
  uppercase: 'Use capital letters only.',
};

export const MONTH_WORDS = 'A month, like 2026-11.';

export function formatOfPattern(given: string): 'uuid' | 'month' | 'date-time' | 'date' | 'time' | null {
  const pattern = given.replaceAll(SANE_YEAR_PATTERN, '\\d{4}');
  if (/\{8\}-.*\{4\}-.*\{4\}-.*\{12\}/.test(pattern)) return 'uuid';
  if (/\\d\{4\}-(?:\\d\{2\}|\(0\[1-9\]\|1\[0-2\]\))(?:\(-\\d\{2\}\)\?)?\$/.test(pattern)) return 'month';
  const date = /\\d\{4\}-/.test(pattern) || /\[0-9\]\{4\}-/.test(pattern);
  const time = /\\d\{2\}:\\d\{2\}|\[0-9\]\{2\}:\[0-9\]\{2\}|:\[0-5\]/.test(pattern);
  if (date && (time || pattern.includes('T'))) return 'date-time';
  if (date) return 'date';
  if (time) return 'time';
  return null;
}

const PATTERN_WORDS: Readonly<Record<NonNullable<ReturnType<typeof formatOfPattern>>, string>> = {
  uuid: 'Use a valid id.',
  month: 'Use a month, like 2026-11.',
  'date-time': 'Use a date and time, like 2026-11-14T09:30:00Z.',
  date: 'Use a date, like 2026-11-14.',
  time: 'Use a time, like 09:30.',
};

function badFormat(issue: { format: string } & Record<string, unknown>): string {
  if (issue.format === 'regex' && typeof issue['pattern'] === 'string') {
    const format = formatOfPattern(issue['pattern']);
    if (format !== null) return PATTERN_WORDS[format];
  }
  if (issue.format === 'starts_with' && typeof issue['prefix'] === 'string') return `Start it with ${issue['prefix']}.`;
  if (issue.format === 'ends_with' && typeof issue['suffix'] === 'string') return `End it with ${issue['suffix']}.`;
  if (issue.format === 'includes' && typeof issue['includes'] === 'string') return `Include ${issue['includes']}.`;
  return FORMAT_WORDS[issue.format] ?? 'Check how this is written.';
}

function wrongType(expected: string, input: unknown): string | undefined {
  if (input === undefined || input === null) return expected === 'never' ? undefined : 'This is required.';
  if (expected === 'never') return 'Leave this out.';
  if (expected === 'int' && typeof input === 'number') return 'Use a whole number.';
  if (expected === 'number' && typeof input === 'number') return 'Use a number.';
  const wanted = TYPE_WORDS[expected];
  if (wanted === undefined) return undefined;
  const given = givenAs(input);
  return given !== null && given !== wanted ? `Use ${wanted}, not ${given}.` : `Use ${wanted}.`;
}

export const plainWords: z.core.$ZodErrorMap = (issue) => {
  switch (issue.code) {
    case 'invalid_type':
      return wrongType(issue.expected, issue.input);
    case 'too_small':
      return tooSmall(issue);
    case 'too_big':
      return tooBig(issue);
    case 'invalid_value':
      return oneOf(issue.values);
    case 'invalid_format':
      return badFormat(issue);
    case 'not_multiple_of':
      return `Use a multiple of ${issue.divisor}.`;
    case 'unrecognized_keys':
      return issue.keys.length === 1 ? `Leave out ${issue.keys[0] ?? ''}: there is no such field.` : `Leave out ${issue.keys.join(', ')}: there are no such fields.`;
    case 'invalid_key':
      return 'One of its keys is not valid.';
    case 'invalid_element':
      return 'One of its items is not valid.';
    case 'invalid_union':
      if (issue.inclusive === false) return 'It fits more than one of the forms it may take; use one.';
      if (Array.isArray(issue.options) && issue.options.length > 0) return oneOf(issue.options);
      return 'Check this value.';
    case 'custom':
      return 'Check this value.';
    default:
      return undefined;
  }
};

export function sayPlainly(): void {
  if (z.config().customError !== plainWords) z.config({ customError: plainWords });
}
