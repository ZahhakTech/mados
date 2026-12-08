// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { ADDRESS, OWNER, bootPhone, buy, code, ok, rest, topUp } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPhone();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Brand {
  id: string;
  type: 'standard' | 'low-volume' | 'sole-proprietor';
  status: string;
  carrierGroup: string;
  rejectionReason: string | null;
  rejectedField: string | null;
  identity: string | null;
  trustScore: number | null;
  feedback: { code: string; field: string | null; message: string }[];
  limits: { perDay: number | null; campaigns: string };
  vetting: { status: string } | null;
  authentication: { status: string; email: string | null; retries: number } | null;
  code: { phone: string; resends: number } | null;
  appeal: { status: string; category: string } | null;
  request: { kind: string; status: string; reason: string | null } | null;
  actions: string[];
  fee: { amountMicros: number };
}

const acme = () => rest(h, OWNER, 'Acme');
const call = (tool: string, input: Record<string, unknown>, operationId?: string): Promise<Outcome> => acme().call(tool, input, operationId === undefined ? {} : { operationId });
const read = async (id: string): Promise<Brand> => ok<Brand>(await call('a2p-brands.get', { id }), 'reading the brand');

const contact = (phone = `+1202555${String(1000 + Math.floor(Math.random() * 8999))}`) => ({ name: 'Pat Lee', email: 'pat@baysidedental.example', phone });

async function register(type: Brand['type'], more: Record<string, unknown> = {}): Promise<{ brand: Brand; legalName: string }> {
  const legalName = `Bayside Dental ${randomUUID().slice(0, 8)} LLC`;
  const input = { type, legalName, ...(type === 'sole-proprietor' ? {} : { taxId: '12-3456789', entityType: 'llc' }), address: ADDRESS, website: 'https://baysidedental.example', contact: contact(), ...more };
  return { brand: ok<Brand>(await call('a2p-brands.create', input), `registering a ${type} brand`), legalName };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const refOf = (legalName: string): string | undefined => h.fakes.carrier.submissions.find((s) => s.kind === 'a2p-brand' && s.subject === legalName)?.ref;
const asksOf = (legalName: string, kind: string) => h.fakes.carrier.brandAsks.filter((a) => a.ask.kind === kind && a.ref === refOf(legalName)).map((a) => a.ask);

async function charges(brandId: string, count: number): Promise<{ item: string; amount: number }[]> {
  for (let i = 0; i < 60 && (await charged(brandId)).length < count; i++) await sleep(250);
  await sleep(750);
  return charged(brandId);
}

async function charged(brandId: string): Promise<{ item: string; amount: number }[]> {
  const out = ok<{ usage: { opId: string; item: string; outcome: string; charge: { amountMicros: number } | null }[] }>(
    await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }),
    "reading Acme's usage",
  );
  return out.usage
    .filter((u) => u.opId.includes(brandId) && u.charge !== null && u.charge.amountMicros > 0)
    .map((u) => ({ item: u.item, amount: u.charge?.amountMicros ?? 0 }))
    .sort((a, b) => a.item.localeCompare(b.item));
}

describe('the three kinds of brand', () => {
  it('a2p-brands.types offers low-volume standard as the suggested kind, each with its fee and limits, and the later fees', async () => {
    const types = ok<{ types: { type: string; suggested: boolean; fee: { amountMicros: number }; perDay: number | null; taxId: boolean; countries: string | null }[]; later: Record<string, { amountMicros: number }> }>(await call('a2p-brands.types', {}), 'reading the kinds');
    expect(types.types.map((k) => [k.type, k.suggested, k.fee.amountMicros, k.perDay, k.taxId, k.countries])).toEqual([
      ['low-volume', true, 4_500_000, 2_000, true, null],
      ['standard', false, 46_000_000, 200_000, true, null],
      ['sole-proprietor', false, 4_500_000, 1_000, false, 'US and Canada'],
    ]);
    expect(Object.fromEntries(Object.entries(types.later).map(([k, v]) => [k, v.amountMicros]))).toEqual({ vetting: 41_500_000, appeal: 11_000_000, authenticationRetry: 12_500_000, resubmission: 0 });
  }, 120_000);

  it('each kind is charged its own fee once it reaches the Registry, and a low-volume brand is filed as a standard one without its vetting, never in the light group', async () => {
    const low = await register('low-volume');
    const standard = await register('standard');
    const sole = await register('sole-proprietor');
    expect([low.brand.carrierGroup, standard.brand.carrierGroup, sole.brand.carrierGroup]).toEqual(['standard', 'standard', 'light']);
    expect(low.brand.limits.perDay).toBe(2_000);
    expect(low.brand.actions).not.toContain('upgrade');
    for (const filed of [low, standard, sole]) await h.fakes.carrier.brandFacts({ status: 'in-review', registryId: `BTCR${filed.brand.id.slice(0, 6)}` }, { subject: filed.legalName });
    expect(await charges(low.brand.id, 1)).toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
    expect(await charges(standard.brand.id, 1)).toEqual([{ item: 'a2p.brand.standard', amount: 46_000_000 }]);
    expect(await charges(sole.brand.id, 1)).toEqual([{ item: 'a2p.brand.sole-proprietor', amount: 4_500_000 }]);
    const filed = h.fakes.carrier.submissions.find((s) => s.kind === 'a2p-brand' && s.subject === low.legalName);
    expect(filed?.details).toMatchObject({ type: 'low-volume', carrierGroup: 'standard' });
  }, 180_000);

  it('a low-volume brand needs a tax id, and a sole proprietor must be in the US or Canada: refused before anything is filed or charged', async () => {
    const before = h.fakes.carrier.submissions.length;
    const noTax = await call('a2p-brands.create', { type: 'low-volume', legalName: 'Bayside Dental No Tax LLC', address: ADDRESS, contact: contact() });
    expect(noTax.ok).toBe(false);
    expect(JSON.stringify(noTax)).toContain('taxId');
    const abroad = await call('a2p-brands.create', { type: 'sole-proprietor', legalName: 'Pat Lee', address: { lines: ['1 Harbour Street'], city: 'London', region: null, postalCode: 'EC1A 1BB', country: 'GB' }, contact: contact() });
    expect(abroad.ok).toBe(false);
    expect(JSON.stringify(abroad)).toContain('US or Canada');
    expect(h.fakes.carrier.submissions.length).toBe(before);
  }, 120_000);
});

describe('a rejection, its feedback, and the resubmission', () => {
  it("shows the carriers' feedback at the field to fix, resubmits on the same registration at no charge, and is approved and verified", async () => {
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'rejected', {
      subject: legalName,
      brand: { status: 'failed', identity: 'unverified', registryId: 'BTCR123', feedback: ['TAX_ID'], errors: [{ errorCode: '30795', description: 'The tax id does not match the legal name.' }] },
    });
    const failed = await read(brand.id);
    expect(failed.status).toBe('rejected');
    expect(failed.rejectionReason).toContain('does not match the legal name');
    expect(failed.rejectedField).toBe('taxId');
    expect(failed.feedback.map((f) => [f.code, f.field])).toEqual([['tax-id', 'taxId']]);
    expect(failed.identity).toBe('unverified');
    expect(failed.actions).toEqual(expect.arrayContaining(['resubmit', 'appeal', 'delete']));
    const again = ok<Brand>(await call('a2p-brands.update', { id: brand.id, taxId: '98-7654321', resubmit: true }), 'resubmitting');
    expect(again.status).toBe('pending');
    expect(again.feedback).toEqual([]);
    const resubmitted = h.fakes.carrier.submissions.filter((s) => s.kind === 'a2p-brand' && s.subject === legalName);
    expect(resubmitted.at(-1)?.details).toMatchObject({ taxId: '98-7654321', resubmits: resubmitted[0]?.ref });
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName, brand: { status: 'approved', identity: 'verified', registryId: 'BTCR123' } });
    const approved = await read(brand.id);
    expect([approved.status, approved.identity, approved.rejectionReason]).toEqual(['approved', 'verified', null]);
    expect(await charges(brand.id, 1), 'the resubmission costs nothing').toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
  }, 180_000);

  it('a suspended brand says only support can lift it, and is never resubmitted', async () => {
    const { brand, legalName } = await register('standard');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    await h.fakes.carrier.brandFacts({ status: 'suspended' }, { subject: legalName });
    const suspended = await read(brand.id);
    expect(suspended.status).toBe('suspended');
    expect(suspended.rejectionReason).toContain('support');
    expect(suspended.actions).not.toContain('resubmit');
    const refused = await call('a2p-brands.update', { id: brand.id, resubmit: true });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('suspended');
  }, 180_000);
});

describe('upgrading a low-volume brand', () => {
  it('asks the carrier once and charges the vetting fee once, however often asked; a vetting makes it standard with limits by its score', async () => {
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    expect((await read(brand.id)).actions).toContain('upgrade');
    const operation = randomUUID();
    const asked = ok<Brand>(await call('a2p-brands.upgrade', { id: brand.id }, operation), 'upgrading');
    expect(asked.vetting?.status).toBe('pending');
    expect(asked.type).toBe('low-volume');
    ok(await call('a2p-brands.upgrade', { id: brand.id }, operation), 'upgrading again under the same operation');
    ok(await call('a2p-brands.upgrade', { id: brand.id }), 'upgrading again');
    expect(h.fakes.carrier.brandAsks.filter((a) => a.ref === h.fakes.carrier.submissions.find((s) => s.subject === legalName)?.ref && a.ask.kind === 'vet')).toHaveLength(1);
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'vetted-verified', score: 82, vetting: 'vetted' }, { subject: legalName });
    const vetted = await read(brand.id);
    expect([vetted.type, vetted.vetting?.status, vetted.trustScore, vetted.limits.perDay]).toEqual(['standard', 'vetted', 82, 200_000]);
    expect(vetted.actions).not.toContain('upgrade');
    expect(await charges(brand.id, 2)).toEqual([
      { item: 'a2p.brand.low-volume', amount: 4_500_000 },
      { item: 'a2p.brand.vetting', amount: 41_500_000 },
    ]);
  }, 180_000);

  it('a standard or sole proprietor brand is not upgraded, and a refusal by the carrier charges nothing', async () => {
    const standard = await register('standard');
    expect((await call('a2p-brands.upgrade', { id: standard.brand.id })).ok).toBe(false);
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    h.fakes.carrier.refuseNextBrandAsk('The brand is not eligible for vetting.');
    const refused = await call('a2p-brands.upgrade', { id: brand.id });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('not eligible');
    expect(await charges(brand.id, 1)).toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
    expect((await read(brand.id)).vetting).toBeNull();
  }, 180_000);
});

describe("a sole proprietor's confirmation", () => {
  it('is texted again with a new code, which confirms the brand; the old code no longer does', async () => {
    const phone = contact().phone;
    const { brand } = await register('sole-proprietor', { contact: contact(phone) });
    expect([brand.status, brand.code?.phone]).toEqual(['awaiting-code', phone]);
    const first = h.fakes.carrier.code(phone);
    const resent = ok<Brand>(await call('a2p-brands.code.resend', { id: brand.id }), 'texting the confirmation again');
    expect(resent.code?.resends).toBe(1);
    const second = h.fakes.carrier.code(phone);
    if (first !== second) expect((await call('a2p-brands.update', { id: brand.id, code: first })).ok, 'the old code is wrong').toBe(false);
    const confirmed = ok<Brand>(await call('a2p-brands.update', { id: brand.id, code: second }), 'confirming with the new code');
    expect(confirmed.status).toBe('pending');
    expect(confirmed.code).toBeNull();
  }, 180_000);

  it("by Twilio's reply: no code is taken, the person replies YES and the carrier reports the brand verified", async () => {
    h.fakes.carrier.confirmsBy('reply');
    try {
      const phone = contact().phone;
      const { brand, legalName } = await register('sole-proprietor', { contact: contact(phone) });
      expect([brand.status, brand.code], 'nothing is texted until the carrier approves the brand').toEqual(['pending', null]);
      await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'unverified', confirmation: 'sent' }, { subject: legalName });
      const waiting = await read(brand.id);
      expect(waiting.status, 'approved by the carrier, still waiting for the reply').toBe('awaiting-code');
      expect(waiting.actions).toEqual(expect.arrayContaining(['resend-code']));
      expect(waiting.actions).not.toContain('confirm-code');
      const byCode = await call('a2p-brands.update', { id: brand.id, code: '123456' });
      expect(byCode.ok).toBe(false);
      expect(JSON.stringify(byCode)).toContain('reply YES');
      await h.fakes.carrier.reply(phone, 'YES');
      const confirmed = await read(brand.id);
      expect([confirmed.status, confirmed.identity, confirmed.code]).toEqual(['approved', 'verified', null]);
    } finally {
      h.fakes.carrier.confirmsBy('code');
    }
  }, 180_000);
});

describe("a public company's Authentication+", () => {
  it('waits for the email, and once it expired is sent again for its fee, each retry once', async () => {
    const { brand, legalName } = await register('standard', { stock: { exchange: 'nasdaq', ticker: 'bysd' } });
    expect(brand.authentication).toMatchObject({ status: 'pending', email: 'pat@baysidedental.example', retries: 0 });
    const filed = h.fakes.carrier.submissions.find((s) => s.subject === legalName);
    expect(filed?.details['stock']).toEqual({ exchange: 'NASDAQ', ticker: 'BYSD' });
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'unverified', authentication: 'expired' }, { subject: legalName });
    expect((await read(brand.id)).actions).toContain('retry-authentication');
    const operation = randomUUID();
    const retried = ok<Brand>(await call('a2p-brands.authentication.retry', { id: brand.id }, operation), 'sending Authentication+ again');
    expect(retried.authentication).toMatchObject({ status: 'pending', retries: 1 });
    expect(asksOf(legalName, 'retry-authentication'), 'the carrier is given the email to send it to').toEqual([{ kind: 'retry-authentication', email: 'pat@baysidedental.example' }]);
    ok(await call('a2p-brands.authentication.retry', { id: brand.id }, operation), 'the same retry asked again');
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'verified', authentication: 'verified' }, { subject: legalName });
    expect((await read(brand.id)).authentication?.status).toBe('verified');
    expect(await charges(brand.id, 2)).toEqual([
      { item: 'a2p.brand.authentication-retry', amount: 12_500_000 },
      { item: 'a2p.brand.standard', amount: 46_000_000 },
    ]);
  }, 180_000);
});

describe('an appeal', () => {
  it('of an unverified brand is charged the appeal fee once and accepted when the carriers verify the business', async () => {
    const { brand, legalName } = await register('standard');
    await h.fakes.carrier.decide('a2p-brand', 'rejected', { subject: legalName, brand: { status: 'failed', identity: 'unverified', registryId: 'BTCRAPPEAL', feedback: ['OTHERS'] } });
    const explanation = 'The legal name and EIN match the IRS CP575 letter exactly; please verify them again.';
    const wrong = await call('a2p-brands.appeal', { id: brand.id, category: 'score', explanation });
    expect(wrong.ok, 'an unverified brand has no score to appeal').toBe(false);
    const appealed = ok<Brand>(await call('a2p-brands.appeal', { id: brand.id, category: 'tax-id', explanation }), 'appealing');
    expect(appealed.appeal).toMatchObject({ status: 'requested', category: 'tax-id' });
    expect(appealed.actions).not.toContain('appeal');
    ok(await call('a2p-brands.appeal', { id: brand.id, category: 'tax-id', explanation }), 'appealing again');
    const ask = h.fakes.carrier.brandAsks.filter((a) => a.ask.kind === 'appeal' && a.ref === h.fakes.carrier.submissions.find((s) => s.subject === legalName)?.ref);
    expect(ask).toHaveLength(1);
    expect(ask[0]?.ask).toMatchObject({ category: 'tax-id', explanation });
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'verified' }, { subject: legalName });
    const accepted = await read(brand.id);
    expect([accepted.status, accepted.appeal?.status]).toEqual(['approved', 'accepted']);
    expect(await charges(brand.id, 2)).toEqual([
      { item: 'a2p.brand.appeal', amount: 11_000_000 },
      { item: 'a2p.brand.standard', amount: 46_000_000 },
    ]);
  }, 180_000);
});

describe('a rejection after a resubmission', () => {
  it('regression: the same rejection after a resubmission reaches the brand again, rather than being taken for the first one replayed', async () => {
    const { brand, legalName } = await register('standard');
    const failed = { status: 'failed' as const, identity: 'unverified' as const, feedback: ['TAX_ID'] };
    await h.fakes.carrier.decide('a2p-brand', 'rejected', { subject: legalName, brand: failed });
    ok(await call('a2p-brands.update', { id: brand.id, resubmit: true }), 'resubmitting');
    expect((await read(brand.id)).status).toBe('pending');
    await h.fakes.carrier.brandFacts(failed, { subject: legalName });
    expect((await read(brand.id)).status).toBe('rejected');
  }, 180_000);
});

const LINKS = { privacyPolicyUrl: 'https://baysidedental.example/privacy', termsUrl: 'https://baysidedental.example/terms' };

describe('deleting a brand', () => {
  it('is refused while a campaign stands under it, else asked of the carrier and done when it reports the brand gone', async () => {
    const withCampaign = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: withCampaign.legalName });
    ok(await call('a2p-campaigns.create', { brandId: withCampaign.brand.id, starter: 'appointment-reminders', ...LINKS }), 'registering a campaign');
    const refused = await call('a2p-brands.delete', { id: withCampaign.brand.id });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('campaign');
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    const deleting = ok<Brand>(await call('a2p-brands.delete', { id: brand.id }), 'deleting');
    expect(deleting.status).toBe('deleting');
    expect(deleting.actions).toEqual([]);
    ok(await call('a2p-brands.delete', { id: brand.id }), 'deleting again');
    expect(h.fakes.carrier.brandAsks.filter((a) => a.ask.kind === 'delete' && a.ref === h.fakes.carrier.submissions.find((s) => s.subject === legalName)?.ref)).toHaveLength(1);
    await h.fakes.carrier.brandFacts({ status: 'deleted' }, { subject: legalName });
    expect((await read(brand.id)).status).toBe('deleted');
    expect(await charges(brand.id, 1), 'nothing is refunded or charged').toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
  }, 180_000);
});

async function heldInAcme(): Promise<number> {
  const wallet = ok<{ account: { slices: { subAccountId: string; reserved: { amountMicros: number } }[] } }>(await rest(h, OWNER, null).call('wallet.get', {}), 'reading the Wallet');
  return wallet.account.slices.find((s) => s.subAccountId === h.world.subAccount('Acme').id)?.reserved.amountMicros ?? 0;
}

async function heldComesTo(want: number): Promise<number> {
  for (let i = 0; i < 60 && (await heldInAcme()) !== want; i++) await sleep(250);
  return heldInAcme();
}

describe('a filing whose answer was lost', () => {
  it('regression: charges nothing until the carrier says it was filed, holding the fee meanwhile: never filed gives the hold back and filing it again is charged once; filed is charged once', async () => {
    const before = await heldInAcme();
    h.fakes.carrier.loseNextBrandAnswer();
    const lost = await register('low-volume');
    expect(lost.brand.status).toBe('pending');
    expect(await charges(lost.brand.id, 0), 'nothing charged while it is not known').toEqual([]);
    expect(await heldComesTo(before + 4_500_000), 'the fee stays held while it is not known').toBe(before + 4_500_000);
    await h.fakes.carrier.neverFiled(lost.legalName);
    expect(await heldComesTo(before), 'never filed: the hold goes back').toBe(before);
    const rejected = await read(lost.brand.id);
    expect([rejected.status, rejected.actions.includes('resubmit')]).toEqual(['rejected', true]);
    expect(await charges(lost.brand.id, 0), 'never filed: nothing owed').toEqual([]);
    ok(await call('a2p-brands.update', { id: lost.brand.id, resubmit: true }), 'filing it again');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: lost.legalName });
    expect(await charges(lost.brand.id, 1), 'filed now: its fee once').toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
    h.fakes.carrier.loseNextBrandAnswer();
    const taken = await register('low-volume');
    expect(await charges(taken.brand.id, 0)).toEqual([]);
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: taken.legalName });
    expect(await charges(taken.brand.id, 1), 'the carrier had it: its fee once').toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
    h.fakes.carrier.loseNextBrandAnswer();
    const failed = await register('low-volume');
    await h.fakes.carrier.brandFacts({ status: 'failed', identity: 'unverified', registryId: 'BTCRLOST', feedback: ['TAX_ID'] }, { subject: failed.legalName });
    expect((await read(failed.brand.id)).status).toBe('rejected');
    expect(await charges(failed.brand.id, 1), 'filed and failed: its fee once').toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
    await h.fakes.carrier.brandFacts({ status: 'failed', identity: 'unverified' }, { subject: taken.legalName });
    ok(await call('a2p-brands.update', { id: taken.brand.id, resubmit: true }), 'resubmitting');
    expect(await charges(taken.brand.id, 1)).toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
  }, 180_000);
});

describe("regression: charged as Twilio charges, once the brand reached The Campaign Registry", () => {
  it('holds the fee until the Registry has the brand: one that failed before it gives the hold back and is charged once filed again; a mock brand costs nothing', async () => {
    await topUp(h);
    const before = await heldInAcme();
    const { brand, legalName } = await register('low-volume');
    expect(await charges(brand.id, 0), 'nothing charged at filing').toEqual([]);
    expect(await heldComesTo(before + 4_500_000), 'the fee is held meanwhile').toBe(before + 4_500_000);
    await h.fakes.carrier.brandFacts({ status: 'failed', registryId: null, errors: [{ errorCode: '30793', description: 'The connected bundles did not pass validation.' }] }, { subject: legalName });
    expect((await read(brand.id)).status).toBe('rejected');
    expect(await heldComesTo(before), 'the hold goes back').toBe(before);
    expect(await charges(brand.id, 0)).toEqual([]);
    ok(await call('a2p-brands.update', { id: brand.id, resubmit: true }), 'filing it again');
    expect(await charges(brand.id, 0), 'filed again: held, not charged').toEqual([]);
    await h.fakes.carrier.brandFacts({ status: 'in-review', registryId: 'BTCR777' }, { subject: legalName });
    expect(await charges(brand.id, 1), 'in the Registry: its fee once').toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);

    h.fakes.carrier.mockBrands(true);
    try {
      const held = await heldInAcme();
      const mock = await register('standard');
      expect(await heldComesTo(held), 'a mock brand holds nothing').toBe(held);
      await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: mock.legalName, brand: { status: 'approved', identity: 'verified', registryId: 'BTCRMOCK' } });
      expect(await charges(mock.brand.id, 0), 'and is charged nothing').toEqual([]);
    } finally {
      h.fakes.carrier.mockBrands(false);
    }
  }, 180_000);

  it('a brand refused before its charge was kept on it (feeCharged missing) is charged its fee when it is filed', async () => {
    h.fakes.carrier.refuseNextBrand('The business address could not be validated.');
    const { brand, legalName } = await register('low-volume');
    expect(brand.status).toBe('rejected');
    await h.pools.migrator.query("UPDATE phone.objects SET data = data - 'feeCharged' - 'feeHold' WHERE id = $1", [brand.id]);
    expect((await read(brand.id)).actions).toContain('resubmit');
    ok(await call('a2p-brands.update', { id: brand.id, resubmit: true }), 'filing it');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    expect(await charges(brand.id, 1)).toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
  }, 180_000);
});

describe('regression: a brand registered before any number', () => {
  it('is filed from a carrier account our server already keeps, as Twilio signs the filing in as it', async () => {
    let kept = -1;
    h.fakes.carrier.whileFilingBrand(async () => {
      const { rows } = await h.pools.migrator.query<{ n: number }>("SELECT count(*)::int AS n FROM phone.objects WHERE sub_account_id = $1 AND kind = 'carrier-account' AND deleted_at IS NULL", [h.world.subAccount('Birch').id]);
      kept = rows[0]?.n ?? 0;
    });
    const before = h.fakes.carrier.submissions.length;
    ok(await rest(h, OWNER, 'Birch').call('a2p-brands.create', { type: 'low-volume', legalName: 'Birch Dental LLC', taxId: '12-3456789', entityType: 'llc', address: ADDRESS, contact: contact() }), 'registering in Birch, which has no number');
    expect(h.fakes.carrier.submissions.length).toBe(before + 1);
    expect(kept, 'the carrier account was kept before the carrier filed the brand').toBe(1);
  }, 120_000);
});

describe("a sole proprietor's day to reply", () => {
  it('regression: starts when Twilio approves the brand and texts, after any review, with how to reply', async () => {
    h.fakes.carrier.confirmsBy('reply');
    try {
      const phone = contact().phone;
      const { brand, legalName } = await register('sole-proprietor', { contact: contact(phone) });
      await h.fakes.carrier.brandFacts({ status: 'in-review' }, { subject: legalName });
      expect((await read(brand.id)).status).toBe('in-review');
      await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'unverified', confirmation: 'sent' }, { subject: legalName });
      const waiting = await read(brand.id);
      expect(waiting.status).toBe('awaiting-code');
      expect(waiting.code, 'the text and its clock, from the approval').toMatchObject({ phone, resends: 0 });
      const code = waiting.code as unknown as { sentAt: string; expiresAt: string };
      expect(Date.parse(code.expiresAt) - Date.parse(code.sentAt)).toBe(24 * 3_600_000);
      expect(waiting.actions).toContain('resend-code');
    } finally {
      h.fakes.carrier.confirmsBy('code');
    }
  }, 180_000);
});

describe('limits and campaigns by what the carrier says of the brand', () => {
  it("regression: a low-volume brand of a Russell 3000 business has a standard brand's best limits, and its campaign is filed knowing the brand's kind", async () => {
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'verified', registryId: 'BTCRR3K', russell3000: true }, { subject: legalName });
    expect((await read(brand.id)).limits.perDay).toBe(200_000);
    ok(await call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', ...LINKS }), 'registering a campaign');
    const filed = h.fakes.carrier.submissions.filter((s) => s.kind === 'a2p-campaign' && s.details['brandId'] === brand.id).at(-1);
    expect(filed?.details).toMatchObject({ brandType: 'low-volume' });
  }, 180_000);
});

describe('a suspended brand', () => {
  it("regression: its approved campaign's number texts nothing, and the agency summary says the Sub-account's registration is stopped", async () => {
    const birch = () => rest(h, OWNER, 'Birch');
    const legalName = `Birch Clinic ${randomUUID().slice(0, 6)} LLC`;
    const made = ok<Brand>(await birch().call('a2p-brands.create', { type: 'low-volume', legalName, taxId: '12-3456789', entityType: 'llc', address: ADDRESS, contact: contact() }), 'registering in Birch');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName, brand: { status: 'approved', identity: 'verified', registryId: 'BTCRBIRCH' } });
    const campaign = ok<{ id: string }>(await birch().call('a2p-campaigns.create', { brandId: made.id, starter: 'appointment-reminders', ...LINKS }), 'registering a campaign');
    await h.fakes.carrier.decide('a2p-campaign', 'approved');
    const number = await buy(h, 'Birch');
    ok(await birch().call('phone-numbers.link-campaign', { id: number.id, campaignId: campaign.id }), 'adding the number to the campaign');
    const estimate = async () => ok<{ stop: { reason: string } | null }>(await birch().call('phone.sms.estimate', { body: 'Your appointment is tomorrow at 10:00.', to: '+12025550188', channelAccountId: number.id }), 'estimating a text');
    const summary = async () => ok<{ rows: { subAccount: { name: string }; a2p: string }[] }>(await rest(h, OWNER, null).call('phone.clients.list', { q: 'Birch' }), 'the agency summary').rows.find((r) => r.subAccount.name === 'Birch')?.a2p;
    const phone = `+1312555${String(1000 + Math.floor(Math.random() * 8999))}`;
    const person = ok<{ id: string }>(await birch().call('contacts.create', { firstName: 'Dana', lastName: 'Reyes', phone }), 'adding a Contact in Birch');
    const send = async (body: string) => ok<{ status: string; statusDetail: string | null }>(await birch().call('conversations.send', { contactId: person.id, channel: 'sms', channelAccountId: number.id, body }), 'texting Dana');
    const textsTo = (mark: number) => h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone).map((m) => m.body);
    expect((await estimate()).stop, 'texts while the brand stands').toBeNull();
    expect(await summary()).toBe('approved');
    expect((await send('Your appointment is tomorrow at 10:00.')).status).not.toBe('blocked');
    await h.fakes.carrier.brandFacts({ status: 'suspended', identity: 'verified', registryId: 'BTCRBIRCH' }, { subject: legalName });
    expect((await estimate()).stop?.reason).toContain('suspended');
    const mark = h.fakes.sms.sent.length;
    const held = await send('Your appointment moved to 11:00.');
    expect([held.status, held.statusDetail?.includes('suspended')], 'the text stops before the carrier, saying why').toEqual(['blocked', true]);
    await sleep(1_500);
    expect(textsTo(mark), 'nothing reached the carrier').toEqual([]);
    expect(await summary()).toBe('rejected');
  }, 240_000);
});

describe('appeals and deletion, as The Campaign Registry takes them', () => {
  it("regression: a verified non-profit the carriers found no tax-exempt status for appeals that status", async () => {
    const { brand, legalName } = await register('low-volume', { entityType: 'non-profit', industry: 'not-for-profit' });
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'verified', registryId: 'BTCRNPO', feedback: ['NONPROFIT'] }, { subject: legalName });
    const found = await read(brand.id);
    expect(found.actions).toContain('appeal');
    const appealed = ok<Brand>(await call('a2p-brands.appeal', { id: brand.id, category: 'nonprofit', explanation: 'The IRS determination letter confirms 501(c)(3) status under this EIN.' }), 'appealing the non-profit status');
    expect(appealed.appeal).toMatchObject({ status: 'requested', category: 'nonprofit' });
    expect(asksOf(legalName, 'appeal')).toHaveLength(1);
  }, 180_000);

  it('regression: a campaign the carrier rejected still stops a deletion, as the carrier holds it until it is deleted', async () => {
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    ok(await call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', ...LINKS }), 'registering a campaign');
    await h.fakes.carrier.decide('a2p-campaign', 'rejected', { reason: 'The opt-in flow could not be verified.' });
    const refused = await call('a2p-brands.delete', { id: brand.id });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('campaign');
    expect(asksOf(legalName, 'delete')).toHaveLength(0);
  }, 180_000);
});

async function dutyOf(brandId: string): Promise<string | undefined> {
  const { rows } = await h.pools.migrator.query<{ id: string }>("SELECT id::text FROM operator_duties WHERE object_id = $1 AND tool = 'a2p-brands.requests.decide' AND done_at IS NULL AND closed_at IS NULL", [brandId]);
  return rows[0]?.id;
}

describe("asks only the carrier's support takes", () => {
  it("are duties in our operations queue, one at a time per brand: done by our Operator moves the brand on; declined with Twilio's reason leaves it as it was, free to ask again, refunding nothing", async () => {
    const { brand, legalName } = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    ok(await call('a2p-brands.upgrade', { id: brand.id }), 'upgrading');
    const asked = await read(brand.id);
    expect(asked.request).toMatchObject({ kind: 'vet', status: 'with-support' });
    expect(asked.actions, 'nothing else goes to the support team meanwhile').not.toContain('delete');
    expect((await call('a2p-brands.delete', { id: brand.id })).ok).toBe(false);
    expect(code(await call('a2p-brands.requests.decide', { id: brand.id, outcome: 'done' }))).toBe('forbidden');
    const duty = await dutyOf(brand.id);
    expect(duty, 'a duty in our operations queue').toBeDefined();
    ok(await h.operator('Harbor', { approved: false }).driver('internal').call('operations.duties.do', { itemId: duty }), 'our Operator doing the duty once Twilio vetted it');
    const vetted = await read(brand.id);
    expect([vetted.type, vetted.vetting?.status, vetted.request?.status]).toEqual(['standard', 'vetted', 'done']);
    expect(await dutyOf(brand.id), 'the duty left the queue').toBeUndefined();

    const other = await register('standard');
    await h.fakes.carrier.decide('a2p-brand', 'rejected', { subject: other.legalName, brand: { status: 'failed', identity: 'unverified', registryId: 'BTCRDUTY', feedback: ['TAX_ID'] } });
    ok(await call('a2p-brands.appeal', { id: other.brand.id, category: 'tax-id', explanation: 'The legal name and EIN match the IRS CP575 letter exactly; please verify them again.' }), 'appealing');
    expect(await dutyOf(other.brand.id)).toBeDefined();
    const operator = h.operator('Harbor', { subAccount: 'Acme', mode: 'change' }).driver('internal');
    expect(code(await operator.call('a2p-brands.requests.decide', { id: other.brand.id, outcome: 'declined' })), 'a decline names its reason').toBe('invalid_input');
    const declined = ok<Brand>(
      await operator.call('a2p-brands.requests.decide', { id: other.brand.id, outcome: 'declined', reason: 'The CP575 letter names a different legal name.' }),
      'our Operator saying Twilio declined the appeal',
    );
    expect(declined.request).toMatchObject({ status: 'declined', reason: 'The CP575 letter names a different legal name.' });
    expect([declined.status, declined.appeal?.status]).toEqual(['rejected', 'declined']);
    expect(declined.actions).toEqual(expect.arrayContaining(['appeal', 'resubmit']));
    expect(await dutyOf(other.brand.id)).toBeUndefined();
    ok(await operator.call('a2p-brands.requests.decide', { id: other.brand.id, outcome: 'declined', reason: 'The CP575 letter names a different legal name.' }), 'said again: nothing changes');
    expect(await charges(other.brand.id, 2), 'the appeal is not refunded here').toEqual([
      { item: 'a2p.brand.appeal', amount: 11_000_000 },
      { item: 'a2p.brand.standard', amount: 46_000_000 },
    ]);

    const kept = await register('low-volume');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: kept.legalName });
    expect((ok<Brand>(await call('a2p-brands.delete', { id: kept.brand.id }), 'deleting')).status).toBe('deleting');
    const back = ok<Brand>(await operator.call('a2p-brands.requests.decide', { id: kept.brand.id, outcome: 'declined', reason: 'The brand still has a campaign at the carrier.' }), 'our Operator saying Twilio declined the deletion');
    expect([back.status, back.actions.includes('delete')]).toEqual(['approved', true]);
  }, 300_000);
});

describe('a listing on an exchange named with a digit', () => {
  it("regression: a public company listed on B3 is registered with its exchange as Trust Hub names it", async () => {
    const { brand, legalName } = await register('standard', { stock: { exchange: 'b3', ticker: 'bysd3' } });
    expect(brand.status).toBe('pending');
    expect(h.fakes.carrier.submissions.find((s) => s.subject === legalName)?.details['stock']).toEqual({ exchange: 'B3', ticker: 'BYSD3' });
  }, 120_000);
});

describe('paid asks made twice at once', () => {
  it('regression: two Authentication+ retries under different operations at once ask the carrier once and charge once', async () => {
    const { brand, legalName } = await register('standard', { stock: { exchange: 'nasdaq', ticker: 'bysd' } });
    await h.fakes.carrier.brandFacts({ status: 'approved', identity: 'unverified', registryId: 'BTCRTWICE', authentication: 'expired' }, { subject: legalName });
    const both = await Promise.all([call('a2p-brands.authentication.retry', { id: brand.id }, randomUUID()), call('a2p-brands.authentication.retry', { id: brand.id }, randomUUID())]);
    expect(both.some((o) => o.ok), 'one retry goes').toBe(true);
    expect(both.map(code).filter((c) => c !== 'ok' && c !== 'operation_in_progress')).toEqual([]);
    expect(asksOf(legalName, 'retry-authentication'), 'one email from the carrier').toHaveLength(1);
    expect((await read(brand.id)).authentication).toMatchObject({ status: 'pending', retries: 1 });
    expect(await charges(brand.id, 2)).toEqual([
      { item: 'a2p.brand.authentication-retry', amount: 12_500_000 },
      { item: 'a2p.brand.standard', amount: 46_000_000 },
    ]);
  }, 180_000);
});

describe("an appeal of a standard brand's vetting score", () => {
  it('costs an appeal within 45 days of the score, and later a new vetting, held and charged instead', async () => {
    const explanation = 'The score does not reflect the business’s ten years of trading under this name.';
    const recent = await register('standard');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: recent.legalName, brand: { status: 'approved', identity: 'vetted-verified', score: 40 } });
    const old = await register('standard');
    await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: old.legalName, brand: { status: 'approved', identity: 'vetted-verified', score: 35 } });
    expect((await call('a2p-brands.appeal', { id: recent.brand.id, category: 'tax-id', explanation })).ok, 'a verified brand appeals only its score').toBe(false);
    ok(await call('a2p-brands.appeal', { id: recent.brand.id, category: 'score', explanation }), 'appealing a recent score');
    await h.clock.advance(46 * 86_400_000);
    ok(await call('a2p-brands.appeal', { id: old.brand.id, category: 'score', explanation }), 'appealing a score given 46 days ago');
    expect(asksOf(old.legalName, 'appeal'), "regression: the old score's appeal reaches the carrier, for the vetting fee it is charged").toEqual([{ kind: 'appeal', category: 'score', explanation }]);
    expect(await charges(recent.brand.id, 2)).toEqual([
      { item: 'a2p.brand.appeal', amount: 11_000_000 },
      { item: 'a2p.brand.standard', amount: 46_000_000 },
    ]);
    expect(await charges(old.brand.id, 2)).toEqual([
      { item: 'a2p.brand.standard', amount: 46_000_000 },
      { item: 'a2p.brand.vetting', amount: 41_500_000 },
    ]);
  }, 300_000);

  it('regression: an appeal waiting for its answer is never filed or paid again, however long the carriers take', async () => {
    const { brand, legalName } = await register('standard');
    await h.fakes.carrier.decide('a2p-brand', 'rejected', { subject: legalName, brand: { status: 'failed', identity: 'unverified', registryId: 'BTCRWAIT', feedback: ['TAX_ID'] } });
    const explanation = 'The legal name and EIN match the IRS CP575 letter exactly; please verify them again.';
    ok(await call('a2p-brands.appeal', { id: brand.id, category: 'tax-id', explanation }), 'appealing');
    await h.clock.advance(31 * 86_400_000);
    ok(await call('a2p-brands.appeal', { id: brand.id, category: 'tax-id', explanation }), 'appealing again 31 days on, still unanswered');
    expect(asksOf(legalName, 'appeal')).toHaveLength(1);
    expect((await read(brand.id)).actions).not.toContain('appeal');
    expect(await charges(brand.id, 2)).toEqual([
      { item: 'a2p.brand.appeal', amount: 11_000_000 },
      { item: 'a2p.brand.standard', amount: 46_000_000 },
    ]);
  }, 300_000);

  it('a fee held for days, past the Wallet keeping the hold, is still charged once when the brand reaches the Registry, and holds nothing after', async () => {
    const { brand, legalName } = await register('low-volume');
    await h.clock.advance(7 * 86_400_000);
    const week = await heldInAcme();
    await h.fakes.carrier.brandFacts({ status: 'in-review', registryId: 'BTCRWEEK' }, { subject: legalName });
    expect(await charges(brand.id, 1)).toEqual([{ item: 'a2p.brand.low-volume', amount: 4_500_000 }]);
    expect(await heldInAcme(), 'settling holds nothing more').toBeLessThanOrEqual(week);
  }, 300_000);
});
