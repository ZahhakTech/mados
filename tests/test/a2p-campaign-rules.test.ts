// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { ADDRESS, OWNER, bootPhone, ok, rest } from './attack-phone.ts';

let h: Harness;
let brandId = '';

const call = (tool: string, input: Record<string, unknown>): Promise<Outcome> => rest(h, OWNER, 'Acme').call(tool, input);
const refusal = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code} on ${(o.error.fields ?? []).map((f) => f.path).join(',')}`);
const submitted = (kind: string): number => h.fakes.carrier.submissions.filter((s) => s.kind === kind).length;

const LINKS = { privacyPolicyUrl: 'https://baysidedental.example/privacy', termsUrl: 'https://baysidedental.example/terms' };

const GOOD = {
  ...LINKS,
  useCase: 'customer-care',
  description: 'Answers to questions customers send us and updates on the requests they made.',
  samples: ['Thanks for your message, Sam. Your request is with our team and we reply today. Reply STOP to opt out.', 'Hi Sam, your order is ready to collect from 9:00 tomorrow. Reply STOP to opt out.'],
  optIn: 'Customers text us first, or give their number on our contact form and agree to replies by text.',
  optOutReply: 'You will no longer receive texts from us. Reply START to opt back in.',
  helpReply: 'For help, reply with your question or call us. Reply STOP to opt out.',
};

beforeAll(async () => {
  h = await bootPhone();
  const legalName = 'Bayside Dental Rules LLC';
  brandId = ok<{ id: string }>(
    await call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName, taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@baysidedental.example', phone: '+12025550161' } }),
    'registering a brand in Acme',
  ).id;
  await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("an A2P campaign within the carriers' limits", () => {
  it('regression: a campaign from a starter has two sample messages, as the carriers need, and is filed', async () => {
    const before = submitted('a2p-campaign');
    const made = ok<{ samples: string[]; useCase: string; optOutReply: string; helpReply: string }>(await call('a2p-campaigns.create', { brandId, starter: 'appointment-reminders', ...LINKS }), 'a campaign from the starter');
    expect(made.samples.length).toBeGreaterThanOrEqual(2);
    for (const sample of made.samples) expect(sample.length).toBeGreaterThanOrEqual(20);
    expect(made.useCase).toBe('appointment-reminders');
    expect(submitted('a2p-campaign')).toBe(before + 1);
  }, 120_000);

  it('regression: every starter is within the limits', async () => {
    for (const starter of ['appointment-reminders', 'customer-care', 'marketing']) {
      expect(refusal(await call('a2p-campaigns.create', { brandId, starter, submit: false })), starter).toBe('ok');
      expect(refusal(await call('a2p-campaigns.create', { brandId, starter, ...LINKS })), starter).toBe('ok');
    }
  }, 120_000);

  it('regression: a use case the screen picks with the starter of its name and wording typed over part of it is filed', async () => {
    expect(refusal(await call('a2p-campaigns.create', { brandId, useCase: 'marketing', starter: 'marketing', description: 'Seasonal offers and studio news for customers who asked to receive them.', ...LINKS }))).toBe('ok');
  }, 120_000);

  it('regression: one sample message, a sample too short, a description or opt-in under 40 characters, or a reply under 20 is refused naming the field, and nothing is filed', async () => {
    const before = submitted('a2p-campaign');
    const cases: [Record<string, unknown>, string][] = [
      [{ samples: [GOOD.samples[0]] }, 'invalid_input on samples'],
      [{ samples: [...GOOD.samples, 'x', 'y', 'z', 'w'].slice(0, 6).map((s, i) => (i < 2 ? s : `${GOOD.samples[0]} ${i}`)) }, 'invalid_input on samples'],
      [{ samples: [GOOD.samples[0], 'Reply STOP'] }, 'invalid_input on samples.1'],
      [{ description: 'Texts to customers.' }, 'invalid_input on description'],
      [{ optIn: 'They tick a box.' }, 'invalid_input on optIn'],
      [{ optOutReply: 'Bye.' }, 'invalid_input on optOutReply'],
      [{ helpReply: 'Call us.' }, 'invalid_input on helpReply'],
    ];
    for (const [change, expected] of cases) expect(refusal(await call('a2p-campaigns.create', { brandId, ...GOOD, ...change })), JSON.stringify(change)).toBe(expected);
    expect(submitted('a2p-campaign'), 'nothing filed with the carrier').toBe(before);
    expect(refusal(await call('a2p-campaigns.create', { brandId, ...GOOD }))).toBe('ok');
    expect(submitted('a2p-campaign')).toBe(before + 1);
  }, 120_000);

  it('regression: a use case outside the list is refused, rather than filed as another', async () => {
    expect(refusal(await call('a2p-campaigns.create', { brandId, ...GOOD, useCase: 'Appointment reminders' }))).toBe('invalid_input on useCase');
  }, 120_000);

  it('a draft keeps whatever is typed until it is submitted', async () => {
    expect(refusal(await call('a2p-campaigns.create', { brandId, useCase: 'marketing', samples: ['Hi'], submit: false }))).toBe('ok');
  }, 120_000);
});

describe("an A2P brand's address", () => {
  it('regression: a US brand without its state is refused naming address.region, and nothing is filed', async () => {
    const before = submitted('a2p-brand');
    const outcome = await call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: 'Bayside Dental Stateless LLC', taxId: '12-3456789', address: { ...ADDRESS, region: null }, contact: { name: 'Pat Doe', email: 'pat@baysidedental.example', phone: '+12025550161' } });
    expect(refusal(outcome)).toBe('invalid_input on address.region');
    expect(submitted('a2p-brand')).toBe(before);
  }, 120_000);

  it('regression: a brand without its postal code is refused naming address.postalCode, and nothing is filed', async () => {
    const before = submitted('a2p-brand');
    const outcome = await call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: 'Bayside Dental Postless Ltd', taxId: '15234648', address: { lines: ['1 Harbour Street'], city: 'London', region: null, postalCode: null, country: 'GB' }, contact: { name: 'Pat Doe', email: 'pat@baysidedental.example', phone: '+12025550161' } });
    expect(refusal(outcome)).toBe('invalid_input on address.postalCode');
    expect(submitted('a2p-brand')).toBe(before);
  }, 120_000);

  it('a UK brand needs no region', async () => {
    const outcome = await call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName: 'Bayside Dental UK Ltd', taxId: '15234648', address: { lines: ['1 Harbour Street'], city: 'London', region: null, postalCode: 'EC1A 1BB', country: 'GB' }, contact: { name: 'Pat Doe', email: 'pat@baysidedental.example', phone: '+12025550161' } });
    expect(refusal(outcome)).toBe('ok');
  }, 120_000);
});
