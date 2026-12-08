// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as K from '../contracts/consent.ts';
import type { In, Out, z } from '../contracts/shared.ts';
import { C, OWNER, cast, done, rest, type Contact } from '../_support/steps.ts';

export { K };

export type Decision = Out<typeof K.ConsentCheck>;
export type Entry = Out<typeof K.ConsentRecord>;
export type Business = Out<typeof K.SendingBusinessCreate>;

export const SAM = 'Sam';

export const CONTACT = ['contacts.create'] as const;
export const BUSINESS = ['sending-businesses.list', 'sending-businesses.create'] as const;
export const RECORD = ['consent.record'] as const;
export const WITHDRAW = ['consent.withdraw'] as const;
export const LIST = ['consent.list'] as const;
export const CHECK = ['consent.check'] as const;
export const UNDO = ['activity-log.undo'] as const;
export const LEDGER = [...CONTACT, ...BUSINESS, ...RECORD, ...WITHDRAW, ...LIST, ...CHECK] as const;

let seq = 0;
const base = 1_000_000 + Math.floor(Math.random() * 8_000_000);

function digits(n: number): string {
  return String(base + ++seq).slice(-n).padStart(n, '0');
}

export function us(area: string): string {
  return `+1${area}${digits(7)}`;
}

export function ukMobile(): string {
  return `+447700${digits(6)}`;
}

export function ukLandline(): string {
  return `+4420${digits(8)}`;
}

export function frMobile(): string {
  return `+336${digits(8)}`;
}

export function deNumber(): string {
  return `+4930${digits(8)}`;
}

export function email(name = 'person', domain = 'example.com'): string {
  return `${name}.${Date.now().toString(36)}${++seq}@${domain}`;
}

export type Address = { lines: string[]; city: string; region: string | null; postalCode: string | null; country: string };

export const ADDRESSES = {
  ohio: { lines: ['1 High Street'], city: 'Columbus', region: 'OH', postalCode: '43215', country: 'US' },
  florida: { lines: ['1 Ocean Drive'], city: 'Miami', region: 'FL', postalCode: '33139', country: 'US' },
  germany: { lines: ['Unter den Linden 1'], city: 'Berlin', region: null, postalCode: '10117', country: 'DE' },
  dc: { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' },
  paris: { lines: ['1 Rue de Rivoli'], city: 'Paris', region: null, postalCode: '75001', country: 'FR' },
  london: { lines: ['1 Strand'], city: 'London', region: null, postalCode: 'WC2N 5HR', country: 'GB' },
} satisfies Record<string, Address>;

export async function person(
  h: Harness,
  expect: Expect,
  details: { phone?: string; email?: string; address?: Address; subAccount?: string; firstName?: string },
): Promise<Contact> {
  const sub = details.subAccount ?? 'Acme';
  const input: In<typeof C.ContactCreate> = {
    firstName: details.firstName ?? `Person${++seq}`,
    ...(details.phone === undefined ? {} : { phone: details.phone }),
    ...(details.email === undefined ? {} : { email: details.email }),
    ...(details.address === undefined ? {} : { address: details.address }),
  };
  if (input.phone === undefined && input.email === undefined) throw new Error('a Contact needs a phone or an email');
  const what = `adding a Contact${details.phone ? ` with ${details.phone}` : ''} in ${sub}`;
  return done(expect, rest(h, OWNER, sub), C.ContactCreate, input, what);
}

export async function adaNew(h: Harness, expect: Expect, area = '202', phone = us(area)): Promise<Contact & { phone: string }> {
  const made = await cast(h, expect, 'Ada Lovelace', { phone, email: email('ada') });
  return { ...made, phone };
}

export function subId(h: Harness, name: string): string {
  return h.world.subAccount(name).id;
}

export const ZONES = {
  newYork: 'America/New_York',
  chicago: 'America/Chicago',
  losAngeles: 'America/Los_Angeles',
  toronto: 'America/Toronto',
  london: 'Europe/London',
  paris: 'Europe/Paris',
  berlin: 'Europe/Berlin',
} as const;

interface Parts {
  weekday: string;
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

function parts(at: number, zone: string): Parts {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const all = format.formatToParts(new Date(at));
  const get = (type: Intl.DateTimeFormatPartTypes) => all.find((p) => p.type === type)?.value ?? '';
  return { weekday: get('weekday'), year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

function offset(at: number, zone: string): number {
  const p = parts(at, zone);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - at;
}

export function localAt(date: string, time: string, zone: string): string {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  const [hh = 0, mm = 0] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  const first = wall - offset(wall, zone);
  return new Date(wall - offset(first, zone)).toISOString();
}

const HOLIDAYS = ['01-01', '05-01', '05-08', '07-04', '07-14', '08-15', '11-01', '11-11', '12-24', '12-25', '12-26', '12-31'];

export function nextTuesday(zone: string, time = '14:00'): string {
  for (let day = 2; day < 30; day++) {
    const p = parts(Date.now() + day * 86_400_000, zone);
    if (p.weekday !== 'Tue' || HOLIDAYS.includes(`${p.month}-${p.day}`)) continue;
    return localAt(`${p.year}-${p.month}-${p.day}`, time, zone);
  }
  throw new Error('no Tuesday found');
}

export function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

export function dateDaysAgo(days: number): string {
  return daysAgo(days).slice(0, 10);
}

export function monthsAgo(months: number): string {
  const at = new Date();
  at.setUTCMonth(at.getUTCMonth() - months);
  return at.toISOString();
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function sameInstant(expect: Expect, actual: string | null, expected: string, what: string): void {
  expect.ok(actual !== null && Date.parse(actual) === Date.parse(expected), `${what}: expected ${expected}, got ${String(actual)}`);
}

type Legal = In<typeof K.SendingBusinessCreate>;

export const LEGAL = {
  Acme: { name: 'Acme Ltd', companyNumber: 'US-ACME-0001', country: 'US', postalAddress: ADDRESSES.dc },
  Birch: { name: 'Birch Ltd', companyNumber: 'US-BIRCH-0002', country: 'US', postalAddress: ADDRESSES.dc },
  Cedar: { name: 'Cedar Ltd', companyNumber: 'US-CEDAR-0003', country: 'US', postalAddress: ADDRESSES.dc },
} satisfies Record<string, Legal>;

export function adminOf(sub: string): string {
  return `${sub} Admin`;
}

export async function own(h: Harness, expect: Expect, sub = 'Acme', who = adminOf(sub)): Promise<Business> {
  const list = await done(expect, rest(h, who, sub), K.SendingBusinessList, {}, `reading ${sub}'s Sending business`);
  const found = list.sendingBusinesses.find((b) => b.subAccountIds.includes(subId(h, sub)));
  if (!found) throw new Error(`${sub} sends under no Sending business: ${JSON.stringify(list.sendingBusinesses).slice(0, 300)}`);
  return found;
}

export async function ready(h: Harness, expect: Expect, sub = 'Acme', reader = adminOf(sub)): Promise<Business> {
  const now = await own(h, expect, sub, reader);
  if (now.setUp) return now;
  if (!(sub in LEGAL)) throw new Error(`no legal details for ${sub}`);
  const legal: Legal = LEGAL[sub as keyof typeof LEGAL];
  return done(expect, rest(h, adminOf(sub), sub), K.SendingBusinessCreate, legal, `setting up ${sub}'s Sending business`);
}

export async function restore(h: Harness, d: Driver, recordId: string, action?: string): Promise<void> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT e.id FROM activity_log e
     WHERE EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1)
       AND e.undo_of IS NULL
       AND ($2::text IS NULL OR e.action = $2)
       AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.undo_of = e.id)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [recordId, action ?? null],
  );
  const entryId = rows[0]?.id;
  if (entryId) await d.call('activity-log.undo', { entryId });
}

const WEB_FORM = { pageUrl: 'https://acme.example/offers', ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0 (acceptance step)' };

export async function written(
  h: Harness,
  expect: Expect,
  contactId: string,
  channel: In<typeof K.ConsentRecord>['channel'],
  purpose = 'marketing',
  more: Partial<In<typeof K.ConsentRecord>> & { who?: string; sub?: string } = {},
): Promise<Entry> {
  const { who = SAM, sub = 'Acme', ...rest_ } = more;
  return record(
    h,
    expect,
    {
      contactId,
      channel,
      purpose,
      source: 'web-form',
      wording: `Yes, I agree that ${sub} Ltd may contact me by ${String(channel)} about its offers, including by automated means. Consent is not a condition of purchase.`,
      wordingVersion: 'v1',
      evidence: WEB_FORM,
      ...rest_,
    },
    `recording written ${purpose} consent on ${String(channel)}`,
    who,
    sub,
  );
}

export async function record(h: Harness, expect: Expect, input: In<typeof K.ConsentRecord>, what: string, who = SAM, sub = 'Acme'): Promise<Entry> {
  return done(expect, rest(h, who, sub), K.ConsentRecord, input, what);
}

export async function withdraw(h: Harness, expect: Expect, input: In<typeof K.ConsentWithdraw>, what: string, who = SAM, sub = 'Acme'): Promise<Out<typeof K.ConsentWithdraw>> {
  return done(expect, rest(h, who, sub), K.ConsentWithdraw, input, what);
}

export async function stopped(h: Harness, expect: Expect, contactId: string, at = daysAgo(1), sub = 'Acme', who = SAM): Promise<void> {
  await withdraw(h, expect, { contactId, channel: 'sms', method: 'keyword', words: 'STOP', at }, 'the STOP reply', who, sub);
  await withdraw(h, expect, { contactId, kind: 'carrier-block', channel: 'sms', method: 'carrier', at }, "the carrier's block after STOP", who, sub);
}

export async function ledger(h: Harness, expect: Expect, input: In<typeof K.ConsentList>, who = SAM, sub = 'Acme'): Promise<Out<typeof K.ConsentList>> {
  return done(expect, rest(h, who, sub), K.ConsentList, { limit: 200, ...input }, 'reading the consent ledger');
}

export async function check(h: Harness, expect: Expect, input: In<typeof K.ConsentCheck>, what: string, who = SAM, sub = 'Acme'): Promise<Decision> {
  await ready(h, expect, sub, who);
  return done(expect, rest(h, who, sub), K.ConsentCheck, input, what);
}

export function allowed(expect: Expect, decision: Decision, what: string): void {
  expect.ok(decision.allowed && decision.refusal === null, `${what}: expected it allowed, got ${decision.refusal ?? ''} ${decision.rule ?? ''}: ${decision.message}`);
}

export function blocked(expect: Expect, decision: Decision, refusal: z.output<typeof K.ConsentRefusal>, what: string, rule?: string): string {
  expect.ok(!decision.allowed, `${what}: expected it blocked, but it is allowed (${decision.message})`);
  expect.equal(decision.refusal, refusal, `${what}: the reason (${decision.rule ?? ''}: ${decision.message})`);
  if (rule !== undefined) expect.equal(decision.rule, rule, `${what}: the rule (${decision.message})`);
  return `${decision.message} ${decision.fix ?? ''}`;
}
