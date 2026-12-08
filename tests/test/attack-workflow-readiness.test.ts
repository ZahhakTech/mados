// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, 'Acme Admin', 'Acme');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function warningsFor(step: Record<string, unknown>): Promise<string[]> {
  const definition = { format: 1, triggers: [{ id: 't1', kind: 'tag.added', options: { tag: `ready-${tag()}` }, filter: null, start: 's1' }], steps: [{ id: 's1', next: null, ...step }], settings: {} };
  const made = ok<{ id: string }>(await admin().call('workflows.create', { name: `Readiness ${tag()}`, type: 'marketing', from: definition }), 'the draft');
  const checked = ok<{ problems: { message: string }[]; warnings: { message: string }[] }>(await admin().call('workflows.validate', { id: made.id }), 'validating it');
  return checked.warnings.map((w) => w.message);
}

const NO_NUMBER = /no phone number/i;

it('regression: Acme has no phone number, and a step texting on sms is warned about', async () => {
  const numbers = ok<{ channelAccounts: unknown[] }>(await admin().call('channel-accounts.list', { channel: 'sms' }), 'listing numbers').channelAccounts;
  expect({ numbers: numbers.length, warned: (await warningsFor({ kind: 'send', channel: 'sms', body: 'Hi' })).some((m) => NO_NUMBER.test(m)) }).toEqual({ numbers: 0, warned: true });
}, 5 * 60_000);

it('regression: a step that texts a picture (send on mms) in a Sub-account with no phone number is warned about, as an sms send is', async () => {
  expect((await warningsFor({ kind: 'send', channel: 'mms', body: 'Hi' })).some((m) => NO_NUMBER.test(m))).toBe(true);
}, 5 * 60_000);

it('regression: a review request sent by sms in a Sub-account with no phone number is warned about', async () => {
  expect((await warningsFor({ kind: 'review-request', channel: 'sms' })).some((m) => NO_NUMBER.test(m))).toBe(true);
}, 5 * 60_000);

it('regression: an invoice step that sends by sms in a Sub-account with no phone number is warned about', async () => {
  const step = { kind: 'invoice', document: 'invoice', items: [{ name: 'Visit', unitPrice: { amountMicros: 10_000_000, currency: 'USD' }, quantity: 1 }], channels: ['sms'] };
  expect((await warningsFor(step)).some((m) => NO_NUMBER.test(m))).toBe(true);
}, 5 * 60_000);
