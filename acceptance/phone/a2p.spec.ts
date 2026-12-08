// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake, since } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, USER, V, channelAccount, smsTo } from '../_support/messaging.ts';
import { ADDRESS, P, READ_MONEY, attention, bareNumber, brand, charged, fund, spareNumber, wallet } from '../_support/phone.ts';
import { ADMIN, BIRCH_ADMIN, ada, call, done, forbidden, mentions, refused, rest, ident } from '../_support/steps.ts';

let n = 0;

function details(legalName: string, type: 'standard' | 'sole-proprietor' = 'standard') {
  return {
    type,
    legalName,
    ...(type === 'standard' ? { taxId: '12-3456789', entityType: 'llc' as const } : {}),
    address: ADDRESS,
    website: 'https://acme.example',
    contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' as const },
  };
}

async function submitBrand(h: Harness, expect: Expect, type: 'standard' | 'sole-proprietor' = 'standard') {
  await fund(h, expect);
  const legalName = `Acme Holdings ${++n}`;
  return { legalName, brand: await done(expect, rest(h, ADMIN), P.BrandCreate, details(legalName, type), `submitting the brand ${legalName}`) };
}

async function approvedBrand(h: Harness, expect: Expect) {
  const { legalName, brand: b } = await submitBrand(h, expect);
  await fake(h, 'carrier').decide('a2p-brand', 'approved', { subject: legalName });
  return b;
}

const BRAND = ['wallet.topups.create'];

export const uses: BindingFile['uses'] = {
  'phone.a2p.brand.ac1': [...BRAND, ...READ_MONEY],
  'phone.a2p.brand.ac2': BRAND,
  'phone.a2p.brand.ac3': [...BRAND, ...READ_MONEY],
  'phone.a2p.brand.ac5': BRAND,
  'phone.a2p.brand.ac6': BRAND,
  'phone.a2p.campaign.ac1': [...BRAND, 'a2p-brands.create', ...ACCOUNT_TOOLS],
  'phone.a2p.campaign.ac2': [...BRAND, 'a2p-brands.create'],
  'phone.a2p.campaign.ac3': [...BRAND, 'a2p-brands.create'],
  'phone.a2p.campaign.ac4': [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.send', 'needs-attention.list'],
  'phone.a2p.campaign.ac5': [...ACCOUNT_TOOLS],
  'phone.a2p.campaign.ac6': [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.send'],
};

export default {
  'phone.a2p.brand.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const before = await wallet(h, expect, null);
    const { legalName, brand: b } = await submitBrand(h, expect);
    expect.equal(b.status, 'pending', 'it shows as pending');
    await fake(h, 'carrier').decide('a2p-brand', 'approved', { subject: legalName });
    expect.equal((await done(expect, rest(h, ADMIN), P.BrandGet, { id: b.id }, 'reading the brand')).status, 'approved', 'then approved when the fake carrier approves it');
    await charged(h, expect, before, 'the fee to be charged to the Wallet', null);
  },
  'phone.a2p.brand.ac2': async ({ h, expect }) => {
    const { legalName, brand: b } = await submitBrand(h, expect);
    await fake(h, 'carrier').decide('a2p-brand', 'rejected', { reason: 'The tax id does not match the legal name.', field: 'taxId', subject: legalName });
    const opened = await done(expect, rest(h, ADMIN), P.BrandGet, { id: b.id }, 'opening the brand');
    expect.ok(opened.status === 'rejected' && /tax id/i.test(opened.rejectionReason ?? '') && opened.rejectedField === 'taxId', 'it shows failed with that reason in plain words');
    const again = await done(expect, rest(h, ADMIN), P.BrandUpdate, { id: b.id, taxId: '98-7654321', resubmit: true }, 'correcting and resubmitting');
    expect.equal(again.status, 'pending', 'the corrected brand is resubmitted');
  },
  'phone.a2p.brand.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const before = await wallet(h, expect);
    const noAddress = { type: 'standard' as const, legalName: 'Acme No Address', taxId: '12-3456789', contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' } };
    const message = refused(expect, await call(rest(h, ADMIN), P.BrandCreate, noAddress), 'invalid_input', 'a brand with no address', 'address');
    mentions(expect, message, ['address'], 'the error names the missing address');
    expect.equal(await wallet(h, expect), before, 'nothing is charged');
  },
  'phone.a2p.brand.ac4': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, USER), P.BrandCreate, details('Acme By Sam')), 'a User submits a brand');
  },
  'phone.a2p.brand.ac5': async ({ h, expect }) => {
    const { brand: b } = await submitBrand(h, expect, 'sole-proprietor');
    const confirmed = await done(expect, rest(h, ADMIN), P.BrandUpdate, { id: b.id, code: fake(h, 'carrier').code('+12025550161') }, 'confirming the one-time code');
    expect.equal(confirmed.carrierGroup, 'light', 'it is the group for lightly verified brands');
    expect.equal(confirmed.carrierGroupChangeable, false, 'no way to change it is offered');
  },
  'phone.a2p.brand.ac6': async ({ h, expect }) => {
    const acme = await brand(h, expect, 'Acme', 'standard');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.BrandCreate, { ...details('Birch Ltd'), shareFrom: acme.id }), 'not_found', "the Admin of Birch links Acme's brand to Birch");
  },

  'phone.a2p.campaign.ac1': async ({ h, expect }) => {
    const b = await approvedBrand(h, expect);
    const made = await done(expect, rest(h, ADMIN), P.CampaignCreate, { brandId: b.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }, 'submitting the ready-made appointment reminders campaign');
    expect.ok(made.status === 'pending' && made.samples.length > 0 && made.optIn.length > 0, 'it is filled in and shows pending');
    await fake(h, 'carrier').decide('a2p-campaign', 'approved');
    expect.equal((await done(expect, rest(h, ADMIN), P.CampaignGet, { id: made.id }, 'reading it')).status, 'approved', 'then approved');
    const main = await channelAccount(h, expect, 'Acme main number');
    await done(expect, rest(h, ADMIN), P.LinkCampaign, { id: main.id, campaignId: made.id }, 'adding Acme main number');
    expect.ok((await done(expect, rest(h, ADMIN), P.CampaignGet, { id: made.id }, 'reading it again')).numberIds.includes(main.id), 'Acme main number joins it');
  },
  'phone.a2p.campaign.ac2': async ({ h, expect }) => {
    const b = await approvedBrand(h, expect);
    const made = await done(expect, rest(h, ADMIN), P.CampaignCreate, { brandId: b.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }, 'submitting a campaign');
    await fake(h, 'carrier').decide('a2p-campaign', 'rejected', { reason: 'How people opt in is not described.', field: 'optIn' });
    const opened = await done(expect, rest(h, ADMIN), P.CampaignGet, { id: made.id }, 'opening the campaign');
    expect.ok(opened.status === 'rejected' && /opt in/i.test(opened.rejectionReason ?? ''), 'it shows rejected with that reason');
    expect.equal(opened.rejectedField, 'optIn', 'pointing to the opt-in field');
  },
  'phone.a2p.campaign.ac3': async ({ h, expect }) => {
    const { brand: pendingBrand } = await submitBrand(h, expect);
    const message = refused(expect, await call(rest(h, ADMIN), P.CampaignCreate, { brandId: pendingBrand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'invalid_input', 'a campaign on a pending brand', 'brandId');
    mentions(expect, message, ['approved'], 'the error says the brand must be approved first');
  },
  'phone.a2p.campaign.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const outside = await bareNumber(h, expect, ['sms', 'voice']);
    const mark = h.fakes.sms.sent.length;
    const sent = await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: outside.id, body: 'Hi Ada' }, 'texting Ada from a number in no campaign');
    expect.equal(sent.status, 'blocked', 'the text stops before the carrier');
    expect.equal(since(h.fakes.sms.sent, mark).length, 0, 'nothing reaches the carrier');
    expect.ok((await attention(h, expect, ADMIN)).includes('campaign'), "Needs attention offers to add the number to Acme's campaign");
  },
  'phone.a2p.campaign.ac5': async ({ h, expect }) => {
    const b = await brand(h, expect, 'Acme', 'standard', true);
    forbidden(expect, await call(rest(h, USER), P.CampaignCreate, { brandId: b.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'a User submits a campaign');
  },
  'phone.a2p.campaign.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const n_ = spareNumber(h, ['sms', 'voice'], 'toll-free');
    const tollFree = await bareNumber(h, expect, ['sms', 'voice'], n_);
    const verifying = await done(
      expect,
      rest(h, ADMIN),
      P.TollFreeVerify,
      { id: tollFree.id, useCase: 'Appointment reminders', samples: ['Your appointment is tomorrow at 9am. Reply STOP to opt out.'], optIn: 'Customers tick a box when they book.' },
      'submitting its toll-free verification',
    );
    expect.equal(verifying.status, 'pending', 'it shows pending');
    await fake(h, 'carrier').decide('toll-free', 'approved', { subject: n_ });
    const mark = h.fakes.sms.sent.length;
    await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: tollFree.id, body: 'From our toll-free line' }, 'texting from the toll-free number');
    expect.equal(smsTo(h, mark, ident(h, '+12025550143'))[0]?.from, n_, 'once verified, texts from it go');
  },
} satisfies Bindings;
