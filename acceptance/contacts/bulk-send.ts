// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { In, Out } from '../contracts/shared.ts';
import type { Filter } from '../contracts/shared.ts';
import { localAt, ZONES } from '../consent/support.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, channelAccount, fresh, freshPhone, numberOf, textIn } from '../_support/messaging.ts';
import { C, OWNER, R, done, many, poll, rest, type Job } from '../_support/steps.ts';

export type Start = In<typeof R.BulkStart>;
export type SendAction = Extract<Start['action'], { type: 'send' }>;

export const BULK_TOOLS = ['contacts.create', 'contacts.list', 'contacts.import.start', 'contacts.import.get', 'records.bulk.start', 'records.bulk.get', ...ACCOUNT_TOOLS] as const;

export interface Recipients {
  ids: string[];
  phones: string[];
  emails: (string | null)[];
  firstNames: string[];
  cities: (string | null)[];
  tag: string;
  filter: Filter;
}

export interface RecipientOptions {
  noCity?: number;
  noEmail?: number;
  tag?: string;
  names?: readonly string[];
  cityNames?: readonly string[];
}

export async function recipients(h: Harness, expect: Expect, n: number, options: RecipientOptions = {}): Promise<Recipients> {
  await channelAccount(h, expect, 'Acme main number');
  const tag = options.tag ?? fresh('bulk-send').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  const stamp = `${Date.now().toString(36)}${++sets}`;
  const noCity = options.noCity ?? 0;
  const plain = n - noCity - (options.noEmail ?? 0);
  const phones = Array.from({ length: n }, () => freshPhone());
  const firstNames = Array.from({ length: n }, (_, i) => options.names?.[i] ?? `Robin${i}`);
  const cities = Array.from({ length: n }, (_, i) => (i >= plain && i < plain + noCity ? null : (options.cityNames?.[i] ?? `Town${i}`)));
  const emails = Array.from({ length: n }, (_, i) => (i >= plain + noCity ? null : `bulk.${stamp}.${i}@example.com`));
  const ids = await many(h, expect, plain, (i) => ({ firstName: firstNames[i] ?? 'Robin', phone: phones[i] ?? freshPhone(), email: emails[i] ?? `bulk.${stamp}.${i}@example.com`, city: cities[i] ?? 'Town' }), 'Acme', [tag]);
  for (let i = plain; i < n; i++) {
    const input: In<typeof C.ContactCreate> = { firstName: firstNames[i] ?? 'Robin', phone: phones[i] ?? freshPhone(), tags: [tag] };
    const city = cities[i];
    const email = emails[i];
    if (city) input.city = city;
    if (email) input.email = email;
    ids.push((await done(expect, rest(h, OWNER), C.ContactCreate, input, `adding recipient ${i + 1} of ${n}`)).id);
  }
  return { ids, phones, emails, firstNames, cities, tag, filter: { field: 'tags', op: 'is', value: tag } };
}

let sets = 0;

export const sms = (body: string, purpose?: SendAction['purpose']): SendAction => ({ type: 'send', channel: 'sms', body, ...(purpose === undefined ? {} : { purpose }) });

export async function start(h: Harness, expect: Expect, input: Start, what: string, d: Driver = rest(h, 'Sam')): Promise<Job> {
  return done(expect, d, R.BulkStart, input, what);
}

export async function jobOf(expect: Expect, d: Driver, id: string): Promise<Job> {
  return done(expect, d, R.BulkGet, { id, results: true }, 'reading the bulk send');
}

export async function untilJob(h: Harness, expect: Expect, d: Driver, id: string, until: (job: Job) => boolean, what: string): Promise<Job> {
  return poll(async () => {
    await h.engine?.settle();
    const job = await jobOf(expect, d, id);
    return until(job) ? job : null;
  }, what);
}

export const settled = (job: Job): boolean => job.status === 'finished' || job.status === 'cancelled';

export function textsTo(h: Harness, mark: number, phones: readonly string[]): Map<string, number> {
  const wanted = new Set(phones);
  const counts = new Map<string, number>();
  for (const m of h.fakes.sms.sent.slice(mark)) if (wanted.has(m.to)) counts.set(m.to, (counts.get(m.to) ?? 0) + 1);
  return counts;
}

export function sentCount(h: Harness, mark: number, phones: readonly string[]): number {
  let total = 0;
  for (const n of textsTo(h, mark, phones).values()) total += n;
  return total;
}

export async function untilTexts(h: Harness, mark: number, phones: readonly string[], n: number, what: string): Promise<void> {
  await poll(async () => {
    await h.engine?.settle();
    return sentCount(h, mark, phones) >= n ? true : null;
  }, what);
}

export function exactlyOnce(expect: Expect, h: Harness, mark: number, phones: readonly string[], what: string): void {
  const counts = textsTo(h, mark, phones);
  const missing = phones.filter((p) => !counts.has(p));
  const twice = [...counts].filter(([, n]) => n > 1);
  expect.equal({ missing: missing.length, twice: twice.length }, { missing: 0, twice: 0 }, `${what} (missing ${missing.slice(0, 3).join(', ')}; twice ${twice.slice(0, 3).map(([p, n]) => `${p}×${n}`).join(', ')})`);
}

export async function later(h: Harness, ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const recover = (h: Harness): Promise<void> => later(h, 5 * MINUTE);

export function nineTomorrow(h: Harness): string {
  const day = new Date(h.clock.now() + 24 * HOUR);
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: ZONES.newYork, year: 'numeric', month: '2-digit', day: '2-digit' }).format(day);
  return localAt(date, '09:00', ZONES.newYork);
}

export async function passInstant(h: Harness, instant: string, ms = 0): Promise<void> {
  const wait = Date.parse(instant) + ms - h.clock.now();
  if (wait > 0) await later(h, wait);
}

export async function textsBack(h: Harness, expect: Expect, phone: string, body: string): Promise<void> {
  await textIn(h, expect, { from: phone, to: numberOf('Acme main number'), body }, `${phone} texts '${body}'`);
  await h.engine?.settle();
}

export const stops = (h: Harness, expect: Expect, phone: string): Promise<void> => textsBack(h, expect, phone, 'STOP');

export function outcomes(job: Job, outcome: string): Map<string, string> {
  return new Map((job.results ?? []).filter((r) => r.outcome === outcome).map((r) => [r.recordId, r.reason ?? '']));
}

export const smsFake = (h: Harness) => fake(h, 'sms');

export type Approval = Out<typeof R.ApprovalGet>;
