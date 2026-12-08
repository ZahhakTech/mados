// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';

export { OWNER, ok, rest };
export const ADMIN = 'Acme Admin';
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const ACME_MAIN = '+12025550100';
const ADDRESS = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

export async function bootBulk(): Promise<Harness> {
  return boot({ template: await acceptanceTemplate(), engine: true });
}

export async function readyToText(
  h: Harness,
  amountMicros = 500_000_000,
  place: { subAccount: string; admin: string; number: string; legalName: string; topUp?: boolean } = { subAccount: 'Acme', admin: ADMIN, number: ACME_MAIN, legalName: 'Acme LLC' },
): Promise<void> {
  if (place.topUp !== false) ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros, currency: 'USD' } }), "topping up Harbor's Wallet");
  const admin = rest(h, place.admin, place.subAccount);
  const brand = ok<{ id: string; status: string }>(
    await admin.call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: place.legalName, taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@acme.example', phone: '+12025550161' } }),
    'registering the A2P brand',
  );
  if (brand.status !== 'approved') await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: place.legalName });
  const bought = ok<{ id: string }>(await rest(h, OWNER, place.subAccount).call('phone-numbers.buy', { number: place.number, name: `${place.subAccount} main number`, emergencyAddress: ADDRESS }), `buying ${place.subAccount} main number`);
  const campaign = ok<{ id: string; status: string }>(await admin.call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'registering the campaign');
  if (campaign.status !== 'approved') await h.fakes.carrier.decide('a2p-campaign', 'approved');
  ok(await admin.call('phone-numbers.link-campaign', { id: bought.id, campaignId: campaign.id }), 'adding the number to the campaign');
}

const PHONE_BASE = Date.now() % 1_000_000;
let phones = 0;
let tags = 0;

export interface Recipients {
  ids: string[];
  phones: string[];
  tag: string;
  filter: { field: 'tags'; op: 'is'; value: string };
}

export async function recipients(h: Harness, n: number): Promise<Recipients> {
  const tag = `bulk-attack-${Date.now().toString(36)}-${++tags}`;
  const owner = rest(h, OWNER);
  const ids: string[] = [];
  const numbers: string[] = [];
  for (let i = 0; i < n; i++) {
    const phone = `+1415${5_000_000 + ((PHONE_BASE * 3 + ++phones) % 4_999_999)}`;
    ids.push(ok<{ id: string }>(await owner.call('contacts.create', { firstName: `Robin${i}`, phone, tags: [tag] }), `adding recipient ${i + 1} of ${n}`).id);
    numbers.push(phone);
  }
  return { ids, phones: numbers, tag, filter: { field: 'tags', op: 'is', value: tag } };
}

export const sms = (body: string) => ({ type: 'send', channel: 'sms', body }) as const;

export interface Job {
  id: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  notStarted: number;
  createdBy: { kind: string; id: string };
  results?: { recordId: string; outcome: string; reason: string | null }[];
}

export const settled = (job: Job): boolean => job.status === 'finished' || job.status === 'cancelled';

export async function poll<T>(check: () => Promise<T | null>, what: string, ms = 120_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function start(h: Harness, input: Record<string, unknown>, what: string, who = 'Sam'): Promise<Job> {
  return ok<Job>(await rest(h, who).call('records.bulk.start', input), what);
}

export async function jobOf(h: Harness, id: string, who = 'Sam'): Promise<Job> {
  return ok<Job>(await rest(h, who).call('records.bulk.get', { id, results: true }), 'reading the bulk job');
}

export async function untilJob(h: Harness, d: { call(tool: string, input: unknown): Promise<Outcome> }, id: string, until: (job: Job) => boolean, what: string): Promise<Job> {
  return poll(async () => {
    await h.engine?.settle();
    const job = ok<Job>(await d.call('records.bulk.get', { id, results: true }), 'reading the bulk job');
    return until(job) ? job : null;
  }, what);
}

export function outcomes(job: Job, outcome: string): Map<string, string> {
  return new Map((job.results ?? []).filter((r) => r.outcome === outcome).map((r) => [r.recordId, r.reason ?? '']));
}

export function textsTo(h: Harness, mark: number, to: readonly string[]): Map<string, number> {
  const wanted = new Set(to);
  const counts = new Map<string, number>();
  for (const m of h.fakes.sms.sent.slice(mark)) if (wanted.has(m.to)) counts.set(m.to, (counts.get(m.to) ?? 0) + 1);
  return counts;
}

export function sentCount(h: Harness, mark: number, to: readonly string[]): number {
  return [...textsTo(h, mark, to).values()].reduce((a, b) => a + b, 0);
}

export async function untilTexts(h: Harness, mark: number, to: readonly string[], n: number, what: string): Promise<void> {
  await poll(async () => {
    await h.engine?.settle();
    return sentCount(h, mark, to) >= n ? true : null;
  }, what);
}

export function onceEach(h: Harness, mark: number, to: readonly string[]): { missing: number; twice: number } {
  const counts = textsTo(h, mark, to);
  return { missing: to.filter((p) => !counts.has(p)).length, twice: [...counts.values()].filter((n) => n > 1).length };
}

export async function later(h: Harness, ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

export async function stops(h: Harness, phone: string): Promise<void> {
  const result = await h.fakes.sms.receive({ from: phone, to: ACME_MAIN, body: 'STOP' });
  if (result.status < 200 || result.status >= 300) throw new Error(`the STOP from ${phone} was not taken: ${result.status}`);
  await h.engine?.settle();
}

export function approvalOf(outcome: Outcome, what: string): string {
  const id = outcome.ok || outcome.error.code !== 'approval_required' ? undefined : outcome.error.approval?.id;
  if (!id) throw new Error(`${what}: expected approval_required with an approval id, got ${JSON.stringify(outcome)}`);
  return id;
}
