// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { ADDRESS, OWNER, bootPhone, buy, contact, ok, rest } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPhone();
  ok(
    await h.staffOperator().driver('internal').call('wallet.promotional.grant', { accountId: h.world.account('Harbor').id, amount: { amountMicros: 3_000_000_000, currency: 'USD' }, reason: 'A2P campaign checks' }),
    "giving Harbor's Wallet credit",
  );
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const call = (tool: string, input: Record<string, unknown>): Promise<Outcome> => rest(h, OWNER, 'Acme').call(tool, input);
const refusal = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code} on ${(o.error.fields ?? []).map((f) => f.path).join(',')}`);
const message = (o: Outcome): string => (o.ok ? '' : o.error.message);
const submitted = (kind: string): number => h.fakes.carrier.submissions.filter((s) => s.kind === kind).length;
const NEVER = ['political', 'sweepstakes'];

const PHONE = '+12025550161';
let brands = 0;

interface Campaign {
  id: string;
  status: string;
  useCase: string;
  numberIds: string[];
  numberRegistrations: { numberId: string; status: string; reason: string | null }[];
  problems: { errorCode: string | null; description: string; fields: string[] }[];
  limits: { carrier: string; perSecond: number | null; perMinute: number | null; perDay: number | null; tier: string | null; shared: boolean }[];
  rejectionReason: string | null;
  rejectedField: string | null;
  filings: number;
  maxNumbers: number | null;
  fees: { vetting: { amountMicros: number }; month: { amountMicros: number }; monthTier: string };
}

interface UseCases {
  soleProprietor: boolean;
  fromCarrier: boolean;
  vettingFee: { amountMicros: number } | null;
  useCases: { useCase: string; kind: string; offered: boolean; why: string | null; review: string | null; starter: boolean; monthTier: string | null; monthlyFee: { amountMicros: number } | null; maxNumbers: number | null }[];
}

async function approvedBrand(type: 'standard' | 'sole-proprietor' = 'standard', more: Record<string, unknown> = {}): Promise<{ id: string; legalName: string }> {
  const legalName = `Bayside Dental Campaigns ${++brands} LLC`;
  const made = ok<{ id: string; status: string }>(
    await call('a2p-brands.create', { type, legalName, ...(type === 'standard' ? { taxId: '12-3456789', entityType: 'llc' } : {}), address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@baysidedental.example', phone: PHONE }, ...more }),
    `registering ${legalName}`,
  );
  if (made.status === 'awaiting-code') ok(await call('a2p-brands.update', { id: made.id, code: h.fakes.carrier.code(PHONE) }), 'confirming the sole proprietor');
  await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
  return { id: made.id, legalName };
}

const GOOD = {
  useCase: 'customer-care',
  description: 'Answers to questions customers send us and updates on the requests they made.',
  samples: ['Thanks for your message, Sam. Your request is with our team and we reply today. Reply STOP to opt out.', 'Hi Sam, your order is ready to collect from 9:00 tomorrow. Reply STOP to opt out.'],
  optIn: 'Customers text us first, or give their number on our contact form and agree to replies by text.',
  optOutReply: 'You will no longer receive texts from us. Reply START to opt back in.',
  helpReply: 'For help, reply with your question or call us. Reply STOP to opt out.',
  privacyPolicyUrl: 'https://baysidedental.example/privacy',
  termsUrl: 'https://baysidedental.example/terms',
};

const campaign = async (id: string): Promise<Campaign> => ok<Campaign>(await call('a2p-campaigns.get', { id }), 'reading the campaign');
const useCases = async (brandId: string): Promise<UseCases> => ok<UseCases>(await call('a2p-campaigns.use-cases', { brandId }), 'reading the use cases');
const offer = (u: UseCases, useCase: string) => {
  const found = u.useCases.find((x) => x.useCase === useCase);
  if (!found) throw new Error(`no ${useCase} in ${JSON.stringify(u.useCases.map((x) => x.useCase))}`);
  return found;
};

async function refOf(id: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ ref: string }>("SELECT data ->> 'ref' AS ref FROM phone.objects WHERE id = $1", [id]);
  const ref = rows[0]?.ref;
  if (ref === undefined) throw new Error(`no campaign ${id}`);
  return ref;
}

async function usage(id: string, atLeast: number): Promise<{ key: string; item: string; quantity: number }[]> {
  const read = async () =>
    (await h.pools.admin.query<{ op_id: string; item: string; quantity: string }>('SELECT op_id, item, quantity::text FROM wallet.usage_event WHERE op_id LIKE $1 ORDER BY op_id', [`phone:a2p-campaign:${id}%`])).rows.map((r) => ({
      key: r.op_id.replace(id, '<id>'),
      item: r.item,
      quantity: Number(r.quantity),
    }));
  const until = Date.now() + 20_000;
  let rows = await read();
  while (rows.length < atLeast && Date.now() < until) {
    await new Promise((go) => setTimeout(go, 200));
    rows = await read();
  }
  await new Promise((go) => setTimeout(go, 500));
  return read();
}

async function attention(kind: string, campaignId: string, present: boolean): Promise<boolean> {
  const until = Date.now() + 20_000;
  for (;;) {
    const { rows } = await h.pools.admin.query("SELECT 1 FROM platform_attention WHERE data ->> 'kind' = $1 AND data -> 'about' ->> 'id' = $2", [kind, campaignId]);
    if ((rows.length > 0) === present || Date.now() > until) return rows.length > 0;
    await new Promise((go) => setTimeout(go, 200));
  }
}

describe('the use cases a brand may register', () => {
  it("without the carrier's own list, a brand is offered every use case, each with its fee, its numbers and what a special one needs, and the carrier decides as it files", async () => {
    const brand = await approvedBrand();
    const u = await useCases(brand.id);
    expect(u.soleProprietor).toBe(false);
    expect(u.fromCarrier).toBe(false);
    expect(u.vettingFee?.amountMicros).toBe(15_000_000);
    expect(u.useCases.filter((x) => !NEVER.includes(x.useCase)).every((x) => x.offered && x.why === null)).toBe(true);
    expect(offer(u, 'customer-care')).toMatchObject({ kind: 'standard', starter: true, monthTier: 'standard', monthlyFee: { amountMicros: 10_000_000 }, maxNumbers: null });
    expect(offer(u, 'low-volume-mixed')).toMatchObject({ monthTier: 'low-volume', monthlyFee: { amountMicros: 1_500_000 } });
    expect(offer(u, 'charity')).toMatchObject({ kind: 'special', review: 'non-profit', monthTier: 'charity', monthlyFee: { amountMicros: 3_000_000 } });
    expect(offer(u, 'emergency')).toMatchObject({ kind: 'special', review: 'post-approval', monthTier: 'emergency', monthlyFee: { amountMicros: 5_000_000 } });
    const before = submitted('a2p-campaign');
    expect(refusal(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, useCase: 'low-volume-mixed' }))).toBe('ok');
    expect(submitted('a2p-campaign')).toBe(before + 1);
  }, 180_000);

  it('a sole proprietor: one kind of campaign for one number at the sole proprietor month, whichever wording it starts from', async () => {
    const brand = await approvedBrand('sole-proprietor');
    const u = await useCases(brand.id);
    expect(u.soleProprietor).toBe(true);
    expect(offer(u, 'appointment-reminders')).toMatchObject({ offered: true, monthTier: 'sole-proprietor', monthlyFee: { amountMicros: 2_000_000 }, maxNumbers: 1 });
    expect(u.useCases.filter((x) => !NEVER.includes(x.useCase)).every((x) => x.monthTier === 'sole-proprietor' && x.maxNumbers === 1)).toBe(true);
  }, 180_000);

  it('a low-volume brand registers what the carrier lists for it, low-volume mixed at the low-volume month', async () => {
    const brand = await approvedBrand();
    await h.pools.migrator.query(`UPDATE phone.objects SET data = jsonb_set(data, '{type}', '"low-volume"') WHERE id = $1`, [brand.id]);
    expect((await useCases(brand.id)).useCases.filter((x) => !NEVER.includes(x.useCase) && x.useCase !== 'mixed').every((x) => x.offered), 'unread, every use case: the carrier decides').toBe(true);
    h.fakes.carrier.useCasesFor(brand.legalName, [{ useCase: 'low-volume-mixed', postApproval: false }]);
    const u = await useCases(brand.id);
    expect(u.useCases.filter((x) => x.offered).map((x) => x.useCase)).toEqual(['low-volume-mixed']);
    expect(offer(u, 'low-volume-mixed')).toMatchObject({ monthTier: 'low-volume', monthlyFee: { amountMicros: 1_500_000 } });
    expect(offer(u, 'customer-care').why).toBe('The carriers do not let this brand register it.');
  }, 180_000);

  it("the carrier's own list for a brand decides what is offered, and what it reviews after vetting; one it leaves out is refused, nothing filed", async () => {
    const brand = await approvedBrand();
    h.fakes.carrier.useCasesFor(brand.legalName, [
      { useCase: 'marketing', postApproval: false },
      { useCase: 'low-volume-mixed', postApproval: false },
      { useCase: 'emergency', postApproval: true },
    ]);
    const u = await useCases(brand.id);
    expect(u.fromCarrier).toBe(true);
    expect(u.useCases.filter((x) => x.offered).map((x) => x.useCase).sort()).toEqual(['emergency', 'low-volume-mixed', 'marketing']);
    expect(offer(u, 'customer-care').why).toBe('The carriers do not let this brand register it.');
    const before = submitted('a2p-campaign');
    expect(refusal(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }))).toBe('invalid_input on useCase');
    expect(submitted('a2p-campaign')).toBe(before);
    expect(refusal(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, useCase: 'marketing' }))).toBe('ok');
  }, 180_000);
});

describe('the fees', () => {
  it('a campaign filed is charged the vetting once, at the carriers\' first vetting decision; a draft nothing; it shows its month by tier', async () => {
    const brand = await approvedBrand();
    const draft = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, submit: false }), 'a draft');
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    expect(made.fees).toMatchObject({ vettingItem: 'a2p.campaign', vetting: { amountMicros: 15_000_000 }, monthItem: 'a2p.campaign.month.standard', month: { amountMicros: 10_000_000 }, monthTier: 'standard' });
    expect(made.filings).toBe(1);
    expect(await usage(made.id, 0), 'nothing charged while the carriers have not vetted it').toEqual([]);
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    expect(await usage(made.id, 1)).toEqual([{ key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 1 }]);
    expect(await usage(draft.id, 0)).toEqual([]);
    const filed = ok<Campaign>(await call('a2p-campaigns.update', { id: draft.id }), 'filing the draft');
    expect(filed.status).toBe('pending');
    expect(await usage(draft.id, 0)).toEqual([]);
    await h.fakes.carrier.decide('a2p-campaign', 'rejected', { subject: brand.id, reason: 'The samples do not match the use case.' });
    expect(await usage(draft.id, 1)).toEqual([{ key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 1 }]);
  }, 180_000);

  it('a failed campaign registered anew in its place is charged the vetting again at its decision; one the carrier corrects in place is not', async () => {
    const brand = await approvedBrand();
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    const first = await refOf(made.id);
    await h.fakes.carrier.decide('a2p-campaign', 'rejected', { subject: brand.id, reason: 'How people opt in is not described.', problems: [{ errorCode: '30897', description: 'How people opt in is not described.', fields: ['optIn'] }] });
    const again = ok<Campaign>(await call('a2p-campaigns.update', { id: made.id, optIn: 'Customers tick an unticked box on our booking form agreeing to receive texts about their requests.' }), 'correcting it');
    expect(again).toMatchObject({ status: 'pending', filings: 2, problems: [] });
    expect(await refOf(made.id)).not.toBe(first);
    expect(h.fakes.carrier.withdrawn).toContain(first);
    h.fakes.carrier.correctsInPlace(true);
    try {
      const second = await refOf(made.id);
      await h.fakes.carrier.decide('a2p-campaign', 'rejected', { subject: brand.id, reason: 'The description is too vague.', problems: [{ errorCode: '30896', description: 'The description is too vague.', fields: ['description'] }] });
      expect(await usage(made.id, 2)).toEqual([
        { key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 1 },
        { key: 'phone:a2p-campaign:<id>:filing-2', item: 'a2p.campaign', quantity: 1 },
      ]);
      const fixed = ok<Campaign>(await call('a2p-campaigns.update', { id: made.id, description: 'Answers to questions our dental patients send us, and updates on the appointments they asked about.' }), 'correcting it in place');
      expect(fixed).toMatchObject({ status: 'pending', filings: 3 });
      expect(await refOf(made.id)).toBe(second);
      expect(await usage(made.id, 3)).toContainEqual({ key: 'phone:a2p-campaign:<id>:filing-3', item: 'a2p.campaign', quantity: 0 });
      await h.fakes.carrier.decide('a2p-campaign', 'rejected', { subject: brand.id, reason: 'The use case does not match the samples.' });
      ok(await call('a2p-campaigns.update', { id: made.id, useCase: 'mixed' }), 'correcting its use case');
      expect(await refOf(made.id)).not.toBe(second);
      await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
      expect(await usage(made.id, 4)).toContainEqual({ key: 'phone:a2p-campaign:<id>:filing-4', item: 'a2p.campaign', quantity: 1 });
    } finally {
      h.fakes.carrier.correctsInPlace(false);
    }
  }, 240_000);
});

describe("a campaign's decisions", () => {
  it('a failed campaign shows each problem with the part to fix; under review, approved or suspended it is not corrected here', async () => {
    const brand = await approvedBrand();
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    expect(refusal(await call('a2p-campaigns.update', { id: made.id, optIn: GOOD.optIn.replace('first', 'to us first') }))).toBe('invalid_input on id');
    await h.fakes.carrier.decide('a2p-campaign', 'rejected', {
      subject: brand.id,
      reason: 'The samples do not show the opt-out language.',
      field: 'samples.1',
      problems: [
        { errorCode: '30898', description: 'The samples do not show the opt-out language.', fields: ['samples.1'] },
        { errorCode: '30909', description: 'The privacy policy does not mention texts.', fields: ['privacyPolicyUrl'] },
      ],
    });
    const failed = await campaign(made.id);
    expect(failed).toMatchObject({ status: 'rejected', rejectedField: 'samples.1', rejectionReason: 'The samples do not show the opt-out language.' });
    expect(failed.problems.map((p) => [p.errorCode, p.fields])).toEqual([
      ['30898', ['samples.1']],
      ['30909', ['privacyPolicyUrl']],
    ]);
  }, 180_000);

  it("approved, it shows the carriers' limits and takes numbers; suspended, its numbers stop and it asks for attention; approved again, the attention goes", async () => {
    const brand = await approvedBrand();
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    const limits = [
      { carrier: 'AT&T', perSecond: 4, perMinute: null, perDay: null, tier: 'T', shared: false },
      { carrier: 'T-Mobile', perSecond: null, perMinute: null, perDay: 2000, tier: 'LOW', shared: true },
    ];
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id, limits });
    expect((await campaign(made.id)).limits).toEqual(limits);
    const number = await buy(h);
    ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: made.id }), 'adding a number');
    expect(h.fakes.carrier.campaignNumbers.get(await refOf(made.id))?.length).toBe(1);
    await h.fakes.carrier.decide('a2p-campaign', 'suspended', { subject: brand.id, reason: 'Texts were sent without consent.' });
    const suspended = await campaign(made.id);
    expect(suspended).toMatchObject({ status: 'suspended', rejectionReason: 'Texts were sent without consent.' });
    expect(await attention('a2p-campaign-suspended', made.id, true)).toBe(true);
    const other = await buy(h);
    expect(message(await call('phone-numbers.link-campaign', { id: other.id, campaignId: made.id }))).toContain('suspended');
    expect(refusal(await call('a2p-campaigns.delete', { id: made.id }))).toBe('invalid_input on id');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id, limits });
    expect((await campaign(made.id)).status).toBe('approved');
    expect(await attention('a2p-campaign-suspended', made.id, false)).toBe(false);
  }, 240_000);

  it('a campaign the carriers end loses its numbers and asks for a new one', async () => {
    const brand = await approvedBrand();
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    const number = await buy(h);
    ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: made.id }), 'adding a number');
    await h.fakes.carrier.decide('a2p-campaign', 'suspended', { subject: brand.id });
    await h.fakes.carrier.decide('a2p-campaign', 'expired', { subject: brand.id, reason: 'The suspension was not lifted within 30 days.' });
    const ended = await campaign(made.id);
    expect(ended).toMatchObject({ status: 'expired', numberIds: [] });
    expect(await attention('a2p-campaign-ended', made.id, true)).toBe(true);
  }, 240_000);
});

describe('deleting a campaign', () => {
  it('deletes it at the carrier too: its numbers leave it, it is gone, and nothing is charged', async () => {
    const brand = await approvedBrand();
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    const ref = await refOf(made.id);
    const number = await buy(h);
    ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: made.id }), 'adding a number');
    h.fakes.carrier.refuseWithdrawNext('The carrier is busy; try again.');
    const refused = await call('a2p-campaigns.delete', { id: made.id });
    expect(message(refused)).toContain('The carrier is busy');
    expect((await campaign(made.id)).numberIds).toEqual([number.id]);
    const deleted = ok<{ id: string; numberIds: string[] }>(await call('a2p-campaigns.delete', { id: made.id }), 'deleting it');
    expect(deleted).toEqual({ id: made.id, numberIds: [number.id] });
    expect(h.fakes.carrier.withdrawn).toContain(ref);
    expect(h.fakes.carrier.campaignNumbers.has(ref)).toBe(false);
    const gone = await call('a2p-campaigns.get', { id: made.id });
    expect(gone.ok ? 'ok' : gone.error.code).toBe('not_found');
    const { rows } = await h.pools.migrator.query<{ campaign: string | null }>("SELECT data ->> 'campaignId' AS campaign FROM phone.objects WHERE id = $1", [number.id]);
    expect(rows[0]?.campaign ?? null).toBeNull();
    expect(await usage(made.id, 1)).toEqual([{ key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 1 }]);
  }, 240_000);

  it('a campaign deleted while its filing is not known releases its held vetting, and is withdrawn at the carrier', async () => {
    const brand = await approvedBrand();
    h.fakes.carrier.loseNextFiling();
    const lost = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign whose answer is lost');
    const ref = await refOf(lost.id);
    ok(await call('a2p-campaigns.delete', { id: lost.id }), 'deleting it');
    expect(h.fakes.carrier.withdrawn).toContain(ref);
    expect(await usage(lost.id, 1)).toEqual([{ key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 0 }]);
  }, 180_000);

  it('a draft is deleted here alone: nothing was filed', async () => {
    const brand = await approvedBrand();
    const draft = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, submit: false }), 'a draft');
    const withdrawn = h.fakes.carrier.withdrawn.length;
    ok(await call('a2p-campaigns.delete', { id: draft.id }), 'deleting the draft');
    expect(h.fakes.carrier.withdrawn.length).toBe(withdrawn);
  }, 180_000);
});

describe('the numbers a campaign takes', () => {
  it("a sole proprietor's campaign takes one number, and the brand one campaign", async () => {
    const brand = await approvedBrand('sole-proprietor');
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: GOOD.privacyPolicyUrl, termsUrl: GOOD.termsUrl }), 'a campaign');
    expect(made.maxNumbers).toBe(1);
    expect(refusal(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }))).toBe('invalid_input on brandId');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    const [first, second] = [await buy(h), await buy(h)];
    ok(await call('phone-numbers.link-campaign', { id: first.id, campaignId: made.id }), 'its number');
    expect(message(await call('phone-numbers.link-campaign', { id: second.id, campaignId: made.id }))).toContain('takes one number');
  }, 240_000);

  it('a number joins one campaign at a time, at the carrier too', async () => {
    const brand = await approvedBrand();
    const a = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'campaign A');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    const b = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, useCase: 'marketing' }), 'campaign B');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    const number = await buy(h);
    ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: a.id }), 'joining A');
    ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: b.id }), 'moving to B');
    const [refA, refB] = [await refOf(a.id), await refOf(b.id)];
    expect(refA).not.toBe(refB);
    expect(h.fakes.carrier.campaignNumbers.get(refA) ?? []).toEqual([]);
    expect(h.fakes.carrier.campaignNumbers.get(refB)?.length).toBe(1);
    expect((await campaign(a.id)).numberIds).toEqual([]);
    expect((await campaign(b.id)).numberIds).toEqual([number.id]);
  }, 240_000);
});

describe('what a filing needs and holds', () => {
  it('a campaign is filed only with public https links to the privacy policy and terms; nothing is filed or charged without them, and a draft may wait for them', async () => {
    const brand = await approvedBrand();
    const before = submitted('a2p-campaign');
    expect(refusal(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, privacyPolicyUrl: undefined }))).toBe('invalid_input on privacyPolicyUrl');
    for (const termsUrl of ['http://baysidedental.example/terms', 'https://localhost/terms', 'https://192.168.1.10/terms', 'https://intranet/terms', 'terms']) {
      expect(refusal(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, termsUrl })), termsUrl).toBe('invalid_input on termsUrl');
    }
    expect(submitted('a2p-campaign')).toBe(before);
    const draft = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, termsUrl: undefined, submit: false }), 'a draft without its terms link');
    expect(refusal(await call('a2p-campaigns.update', { id: draft.id }))).toBe('invalid_input on termsUrl');
    expect(await usage(draft.id, 0)).toEqual([]);
  }, 180_000);

  it('a filing whose answer was lost holds its vetting: released when the carrier never had it, charged once the carrier decides one it had', async () => {
    const brand = await approvedBrand();
    h.fakes.carrier.loseNextFiling();
    const lost = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign whose answer is lost');
    expect(lost.status).toBe('pending');
    expect(await usage(lost.id, 0), 'nothing charged while it is not known').toEqual([]);
    await h.fakes.carrier.decide('a2p-campaign', 'rejected', { subject: brand.id, reason: 'The carrier has no record of this filing, so it was not filed; submit it again.', notFiled: true });
    expect(await usage(lost.id, 1), 'released: it was never filed').toEqual([{ key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 0 }]);
    expect((await campaign(lost.id)).status).toBe('rejected');
    h.fakes.carrier.loseNextFiling();
    const had = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD, useCase: 'marketing' }), 'another whose answer is lost');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    expect(await usage(had.id, 1), 'charged once the carrier decided it').toEqual([{ key: 'phone:a2p-campaign:<id>', item: 'a2p.campaign', quantity: 1 }]);
  }, 240_000);

  it('a number in an approved campaign texts US numbers once the carriers registered it there: until then, and when they fail to, its texts stop before the carrier', async () => {
    const brand = await approvedBrand();
    const made = ok<Campaign>(await call('a2p-campaigns.create', { brandId: brand.id, ...GOOD }), 'a campaign');
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
    h.fakes.carrier.registersNumbersLater(true);
    try {
      const number = await buy(h);
      ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: made.id }), 'adding the number');
      expect((await campaign(made.id)).numberRegistrations, 'the campaign says the number is being registered').toEqual([{ numberId: number.id, status: 'pending', reason: null }]);
      const to = await contact(h, '+12025550188');
      const text = async () => ok<{ status: string; statusDetail: string | null }>(await call('conversations.send', { contactId: to, channel: 'sms', channelAccountId: number.id, body: 'Your appointment is tomorrow at 10:00.' }), 'texting');
      const waiting = await text();
      expect([waiting.status, waiting.statusDetail]).toEqual(['blocked', expect.stringContaining('still registering')]);
      await h.fakes.carrier.registerNumber(number.number, 'failed', 'The carriers did not register the number (Twilio error 30126).');
      const failed = await text();
      expect([failed.status, failed.statusDetail]).toEqual(['blocked', expect.stringContaining('did not register')]);
      ok(await call('phone-numbers.link-campaign', { id: number.id, campaignId: made.id }), 'adding it again');
      expect((await text()).statusDetail).toContain('still registering');
      await h.fakes.carrier.registerNumber(number.number, 'registered');
      expect((await text()).status).not.toBe('blocked');
      expect((await campaign(made.id)).numberRegistrations).toEqual([{ numberId: number.id, status: 'registered', reason: null }]);
    } finally {
      h.fakes.carrier.registersNumbersLater(false);
    }
  }, 240_000);
});
