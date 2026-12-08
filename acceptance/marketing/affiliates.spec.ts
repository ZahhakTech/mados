// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/money.ts';
import { ADMIN, entries, lastEntry, undoLast } from '../_support/steps.ts';
import { BIRCH_ADMIN, M, SAM, asLacking, call, done, mentions, refused, rest } from './helpers.ts';
import {
  AFFILIATE_TOOLS,
  BROWSER,
  PAY_TOOLS,
  PROGRAM_TOOLS,
  affiliate,
  commissionsOf,
  commissionsWhen,
  monthly,
  oneTime,
  pays,
  person,
  program,
  referred,
  refOf,
} from './affiliates-support.ts';
import { P as PAY, buy, savedCard } from '../_support/payments.ts';
import { open } from '../_support/sites.ts';

const USD100 = usd(100).amountMicros;
const amount = (n: number) => usd(n).amountMicros;

export const uses: BindingFile['uses'] = {
  'marketing.affiliate.program.ac1': PROGRAM_TOOLS,
  'marketing.affiliate.program.ac2': PROGRAM_TOOLS,
  'marketing.affiliate.program.ac3': PROGRAM_TOOLS,
  'marketing.affiliate.program.ac4': [...PAY_TOOLS, 'affiliates.sales.add'],
  'marketing.affiliate.program.ac5': [...PROGRAM_TOOLS, 'activity-log.undo'],
  'marketing.affiliate.program.ac6': PROGRAM_TOOLS,
  'marketing.affiliate.enrol.ac1': AFFILIATE_TOOLS,
  'marketing.affiliate.enrol.ac2': AFFILIATE_TOOLS,
  'marketing.affiliate.enrol.ac3': AFFILIATE_TOOLS,
  'marketing.affiliate.enrol.ac4': [...PAY_TOOLS, 'affiliates.portal.get'],
  'marketing.affiliate.enrol.ac5': [...PAY_TOOLS, 'affiliates.portal.get', 'affiliates.portal.referrals'],
  'marketing.affiliate.enrol.ac6': [...AFFILIATE_TOOLS, 'affiliates.sales.add', 'affiliates.remove'],
  'marketing.affiliate.attribution.ac1': [...PAY_TOOLS, 'affiliates.clicks.record'],
  'marketing.affiliate.attribution.ac2': [...AFFILIATE_TOOLS, 'affiliates.sales.add'],
  'marketing.affiliate.attribution.ac3': [...AFFILIATE_TOOLS, 'affiliates.sales.add', 'affiliates.update'],
  'marketing.affiliate.attribution.ac4': [...PAY_TOOLS, 'payments.refunds.create'],
  'marketing.affiliate.attribution.ac5': PAY_TOOLS,
  'marketing.affiliate.attribution.ac6': [...PAY_TOOLS, 'affiliates.clicks.record', 'payments.coupons.create', 'payments.checkouts.create', 'payments.checkouts.complete'],
  'marketing.affiliate.attribution.ac7': [...PAY_TOOLS, 'payments.subscriptions.create'],
  'marketing.affiliate.tiers.ac1': [...PAY_TOOLS, 'affiliate-programs.update'],
  'marketing.affiliate.tiers.ac2': [...PROGRAM_TOOLS, 'affiliate-programs.update'],
  'marketing.affiliate.tiers.ac3': [...AFFILIATE_TOOLS, 'affiliates.update'],
  'marketing.affiliate.tiers.ac4': [...AFFILIATE_TOOLS, 'affiliates.sales.add'],
  'marketing.affiliate.tiers.ac5': [...PAY_TOOLS, 'affiliate-programs.update'],
};

const bound = {
  'marketing.affiliate.program.ac1': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const got = await done(expect, rest(h, ADMIN), M.AffiliateProgramGet, { id: p.id }, 'reading the program');
    expect.equal(
      { products: got.productIds, type: got.commission.type, percent: got.commission.percent, months: [got.duration.kind, got.duration.months], window: got.referralWindowDays },
      { products: [product.id], type: 'percent', percent: 20, months: ['months', 12], window: 30 },
      'the program exists with those terms',
    );
    const last = await lastEntry(h, p.id);
    expect.equal(last.action, 'affiliate-programs.create', 'and the Activity log records it');
  },

  'marketing.affiliate.program.ac2': async ({ h, expect }) => {
    const { product } = await program(h, expect, 20);
    await asLacking(h, 'marketing', ['manage-settings'], async (d) =>
      refused(expect, await call(d, M.AffiliateProgramCreate, { name: 'partners', productIds: [product.id], commission: { type: 'percent', percent: 20, per: 'sale' } }), 'forbidden', 'creating a program'),
    );
  },

  'marketing.affiliate.program.ac3': async ({ h, expect }) => {
    const { product } = await program(h, expect, 20);
    const message = refused(expect, await call(rest(h, ADMIN), M.AffiliateProgramCreate, { name: 'too generous', productIds: [product.id], commission: { type: 'percent', percent: 120, per: 'sale' } }), 'invalid_input', 'a commission of 120%', 'commission.percent');
    mentions(expect, message, ['100'], 'saying a percentage commission is at most 100%');
  },

  'marketing.affiliate.program.ac4': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    await referred(h, expect, ada, bob.id);
    await pays(h, expect, bob.id, oneTime(product).id);
    await commissionsWhen(h, expect, ada.id, (c) => c.length === 1, 'the commission on the earlier sale');
    await done(expect, rest(h, ADMIN), M.AffiliateProgramUpdate, { id: p.id, commission: { type: 'percent', percent: 25, per: 'sale' } }, 'raising the program to 25%');
    const cy = await person(h, expect, 'Cy');
    await referred(h, expect, ada, cy.id);
    await pays(h, expect, cy.id, oneTime(product).id);
    const all = await commissionsWhen(h, expect, ada.id, (c) => c.length === 2, 'the commission on the new sale');
    const byPayer = all.map((c) => c.commission.amountMicros).sort((a, b) => a - b);
    expect.equal(byPayer, [amount(20), amount(25)], 'the earlier commission stays at 20%, and the new one is 25%');
  },

  'marketing.affiliate.program.ac5': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    await done(expect, rest(h, ADMIN), M.AffiliateProgramUpdate, { id: p.id, referralWindowDays: 60 }, 'changing the referral window to 60 days');
    await undoLast(h, expect, rest(h, ADMIN), p.id, 'undoing the change');
    expect.equal((await done(expect, rest(h, ADMIN), M.AffiliateProgramGet, { id: p.id }, 'reading the program')).referralWindowDays, 30, 'the window is 30 days again');
  },

  'marketing.affiliate.program.ac6': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.AffiliateProgramGet, { id: p.id }), 'not_found', "Birch's Admin fetching Acme's program by id");
  },

  'marketing.affiliate.enrol.ac1': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const { affiliate: ada, contact } = await affiliate(h, expect, p.id, 'Ada');
    expect.ok(/^https:\/\//.test(ada.referralUrl), `Ada has a referral link (${ada.referralUrl})`);
    expect.ok((ada.coupon ?? '').length > 0, 'and a coupon code');
    const listed = (await done(expect, rest(h, SAM), M.AffiliateList, { contactId: contact.id }, "reading Ada's record page")).affiliates;
    expect.equal(listed.map((a) => a.id), [ada.id], 'shown on her record page');
  },

  'marketing.affiliate.enrol.ac2': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const ada = await person(h, expect, 'Ada');
    await asLacking(h, 'marketing', ['edit'], async (d) => refused(expect, await call(d, M.AffiliateCreate, { programId: p.id, contactId: ada.id }), 'forbidden', 'adding Ada to the program'));
  },

  'marketing.affiliate.enrol.ac3': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const code = `BOB${Date.now().toString(36).toUpperCase()}`;
    await affiliate(h, expect, p.id, 'Bob', { coupon: code });
    const ada = await person(h, expect, 'Ada');
    const message = refused(expect, await call(rest(h, SAM), M.AffiliateCreate, { programId: p.id, contactId: ada.id, coupon: code }), 'invalid_input', `giving Ada the coupon '${code}'`, 'coupon');
    mentions(expect, message, ['taken'], 'saying the code is taken');
  },

  'marketing.affiliate.enrol.ac4': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada, contact } = await affiliate(h, expect, p.id, 'Ada');
    const customers = [await person(h, expect, 'Bob'), await person(h, expect, 'Cy')];
    for (const c of customers) {
      await referred(h, expect, ada, c.id);
      await pays(h, expect, c.id, oneTime(product).id);
    }
    await commissionsWhen(h, expect, ada.id, (c) => c.length === 2, 'her two commissions');
    const portal = h.member('Acme', contact.id).driver('internal');
    const tab = (await done(expect, portal, M.PortalAffiliates, {}, 'Ada opening her affiliate tab')).affiliates;
    const mine = tab.find((a) => a.id === ada.id);
    expect.equal([tab.length, mine?.referralUrl], [1, ada.referralUrl], 'she sees her link');
    expect.equal((mine?.referrals ?? []).map((r) => r.firstName).sort(), ['Bob', 'Cy'], "the 2 customers' first names");
    expect.ok((mine?.referrals ?? []).every((r) => r.amount.amountMicros === USD100), 'and amounts');
    expect.equal(mine?.commissions.length, 2, 'and her commissions');
    const seen = JSON.stringify(tab);
    for (const c of customers) expect.ok(!seen.includes(c.email ?? '@') && !seen.includes(c.phone ?? '+') && !seen.includes(c.lastName ?? '-'), `with no email or phone of ${c.firstName}`);
  },

  'marketing.affiliate.enrol.ac5': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { contact: adaContact } = await affiliate(h, expect, p.id, 'Ada');
    const { affiliate: bob } = await affiliate(h, expect, p.id, 'Bob');
    const dee = await person(h, expect, 'Dee');
    await referred(h, expect, bob, dee.id);
    await pays(h, expect, dee.id, oneTime(product).id);
    const portal = h.member('Acme', adaContact.id).driver('internal');
    const missing = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
    const asked = await call(portal, M.PortalReferrals, { affiliateId: bob.id });
    refused(expect, asked, 'not_found', "Ada asking for Bob's referrals by id");
    expect.equal(asked, await call(portal, M.PortalReferrals, { affiliateId: missing }), 'exactly as for an id that never existed');
    const tab = (await done(expect, portal, M.PortalAffiliates, {}, 'her own affiliate tab')).affiliates;
    expect.ok(!JSON.stringify(tab).includes(bob.id) && !JSON.stringify(tab).includes('Dee'), 'nothing about Bob shows');
  },

  'marketing.affiliate.enrol.ac6': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(200) }, 'a sale of 200 credited to Ada by hand');
    await commissionsWhen(h, expect, ada.id, (c) => c.reduce((s, x) => s + x.commission.amountMicros, 0) === amount(40), 'Ada earning 40');
    await done(expect, rest(h, SAM), M.AffiliateRemove, { id: ada.id }, 'removing Ada as an affiliate');
    const eve = await person(h, expect, 'Eve');
    const recorded = await call(rest(h, SAM), M.ReferralRecord, { ref: refOf(ada), contactId: eve.id });
    if (recorded.ok) await pays(h, expect, eve.id, oneTime(product).id);
    const after = await commissionsOf(expect, rest(h, SAM), ada.id);
    expect.equal(after.length, 1, 'her link no longer credits new referrals');
    expect.equal(after.filter((c) => c.status !== 'reversed').reduce((s, x) => s + x.commission.amountMicros, 0), amount(40), 'and the 40 stays owed');
    expect.equal((await done(expect, rest(h, SAM), M.AffiliateGet, { id: ada.id }, 'reading Ada')).owed.amountMicros, amount(40), 'shown as owed');
  },

  'marketing.affiliate.attribution.ac1': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20, { landingUrl: 'https://acme.example/coaching' });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    const link = await open(h, ada.referralUrl, { 'user-agent': BROWSER });
    const landing = new URL(link.response.headers.get('location') ?? 'https://none.invalid/');
    expect.equal([link.status, landing.host, landing.searchParams.get('ref')], [302, 'acme.example', refOf(ada)], "Bob's visit through Ada's link leads to the landing page with her token");
    const visit = await done(expect, h.anonymous('Harbor Digital', 'Acme').driver('rest'), M.ReferralRecord, { ref: refOf(ada), email: bob.email ?? '' }, "Bob arriving through Ada's link and signing up");
    expect.equal([visit.recorded, visit.affiliateId], [true, ada.id], 'the referral is recorded for Ada');
    await pays(h, expect, bob.id, oneTime(product).id);
    const [c] = await commissionsWhen(h, expect, ada.id, (x) => x.length === 1, "Ada's commission");
    expect.equal([c?.commission.amountMicros, c?.status], [amount(20), 'pending'], "Ada has a pending commission of 20 for Bob's payment");
  },

  'marketing.affiliate.attribution.ac2': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    await asLacking(h, 'marketing', ['edit'], async (d) => refused(expect, await call(d, M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }), 'forbidden', 'adding a sale by hand for Ada'));
    expect.equal((await commissionsOf(expect, rest(h, SAM), ada.id)).length, 0, 'no commission is made');
  },

  'marketing.affiliate.attribution.ac3': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    await done(expect, rest(h, SAM), M.AffiliateUpdate, { id: ada.id, status: 'paused' }, 'pausing Ada');
    const message = refused(expect, await call(rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }), 'invalid_input', 'adding a sale by hand for her', 'affiliateId');
    mentions(expect, message, ['paused'], 'saying she is paused');
    expect.equal((await commissionsOf(expect, rest(h, SAM), ada.id)).length, 0, 'no commission is made');
  },

  'marketing.affiliate.attribution.ac4': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    await referred(h, expect, ada, bob.id);
    const payment = await pays(h, expect, bob.id, oneTime(product).id);
    const [c] = await commissionsWhen(h, expect, ada.id, (x) => x.length === 1, 'the pending commission of 20');
    await done(expect, rest(h, ADMIN), PAY.RefundCreate, { paymentId: payment.id, reason: 'requested_by_customer' }, "refunding Bob's payment");
    const after = await commissionsWhen(h, expect, ada.id, (x) => x.every((y) => y.status === 'reversed'), 'the commission reversed');
    const owed = after.filter((x) => x.status !== 'reversed').reduce((s, x) => s + x.commission.amountMicros, 0);
    expect.equal(owed, 0, 'the commission is reversed to 0');
    const log = await entries(h, c?.id ?? '');
    expect.ok(log.some((e) => JSON.stringify(e.lines).includes('reversed')), 'and the reversal is in the Activity log');
  },

  'marketing.affiliate.attribution.ac5': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada, contact } = await affiliate(h, expect, p.id, 'Ada');
    await referred(h, expect, ada, contact.id);
    await pays(h, expect, contact.id, oneTime(product).id);
    await h.engine?.settle();
    expect.equal((await commissionsOf(expect, rest(h, SAM), ada.id)).length, 0, 'no commission is made on her own purchase');
  },

  'marketing.affiliate.attribution.ac6': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20, { landingUrl: 'https://acme.example/coaching' });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const link = await open(h, ada.referralUrl, { 'user-agent': BROWSER, 'x-forwarded-for': '81.2.69.160' });
    expect.equal([link.status, link.response.headers.get('set-cookie')], [302, null], "the visit through Ada's link sets no cookie");
    await done(expect, rest(h, ADMIN), PAY.CouponCreate, { code: ada.coupon ?? '', percentOffBps: 1000 }, "Payments' coupon for Ada's code");
    await buy(h, expect, [{ priceId: oneTime(product).id }], { email: `fr.${Date.now().toString(36)}@example.com`, couponCode: ada.coupon ?? '' });
    const [c] = await commissionsWhen(h, expect, ada.id, (x) => x.length === 1, 'the sale credited to Ada through the coupon');
    expect.equal(c?.commission.amountMicros, amount(18), 'the sale still credits Ada, on what was paid');
  },

  'marketing.affiliate.attribution.ac7': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20, { duration: { kind: 'months', months: 12 } });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    await referred(h, expect, ada, bob.id);
    const card = await savedCard(h, expect, bob.id);
    await done(expect, rest(h, ADMIN), PAY.SubscriptionCreate, { contactId: bob.id, priceId: monthly(product).id, paymentMethodId: card.id }, 'Bob paying monthly');
    for (let month = 2; month <= 13; month++) await h.clock.advance(31 * 86_400_000);
    await h.engine?.settle();
    const all = await commissionsWhen(h, expect, ada.id, (x) => x.length >= 12, 'twelve monthly commissions');
    expect.equal(all.length, 12, 'no commission is made for the 13th payment');
  },

  'marketing.affiliate.tiers.ac1': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20, { levels: [{ percent: 5 }] });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const { affiliate: bob } = await affiliate(h, expect, p.id, 'Bob', { parentAffiliateId: ada.id });
    const customer = await person(h, expect, 'Cara');
    await referred(h, expect, bob, customer.id);
    await pays(h, expect, customer.id, oneTime(product).id);
    const bobs = await commissionsWhen(h, expect, bob.id, (x) => x.length === 1, "Bob's commission");
    const adas = await commissionsWhen(h, expect, ada.id, (x) => x.length === 1, "Ada's share");
    expect.equal([bobs[0]?.commission.amountMicros, adas[0]?.commission.amountMicros], [amount(20), amount(5)], 'Bob earns 20 and Ada earns 5');
  },

  'marketing.affiliate.tiers.ac2': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    await asLacking(h, 'marketing', ['manage-settings'], async (d) => refused(expect, await call(d, M.AffiliateProgramUpdate, { id: p.id, levels: [{ percent: 5 }] }), 'forbidden', 'adding a second level'));
    expect.equal((await done(expect, rest(h, ADMIN), M.AffiliateProgramGet, { id: p.id }, 'reading the program')).levels, [], 'it stays one level');
  },

  'marketing.affiliate.tiers.ac3': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20, { levels: [{ percent: 5 }] });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const { affiliate: bob } = await affiliate(h, expect, p.id, 'Bob', { parentAffiliateId: ada.id });
    const message = refused(expect, await call(rest(h, SAM), M.AffiliateUpdate, { id: ada.id, parentAffiliateId: bob.id }), 'invalid_input', "making Ada Bob's sub-affiliate", 'parentAffiliateId');
    mentions(expect, message, ['loop'], 'because the chain would loop');
    expect.equal((await done(expect, rest(h, SAM), M.AffiliateGet, { id: ada.id }, 'reading Ada')).parentAffiliateId, null, 'nothing changes');
  },

  'marketing.affiliate.tiers.ac4': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20, { rateSteps: [{ afterSales: 10, percent: 25 }] });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    for (let i = 0; i < 11; i++) await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }, `Ada's sale ${i + 1}`);
    const all = await commissionsWhen(h, expect, ada.id, (x) => x.length === 11, 'eleven commissions');
    const sorted = [...all].sort((a, b) => Date.parse(a.earnedAt) - Date.parse(b.earnedAt));
    expect.equal(sorted.slice(0, 10).map((c) => c.commission.amountMicros), Array(10).fill(amount(20)), 'her first 10 stay at 20%');
    expect.equal(sorted[10]?.commission.amountMicros, amount(25), 'the 11th earns 25%');
  },

  'marketing.affiliate.tiers.ac5': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20, { levels: [{ percent: 5 }] });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const { affiliate: bob } = await affiliate(h, expect, p.id, 'Bob', { parentAffiliateId: ada.id });
    const { affiliate: cy } = await affiliate(h, expect, p.id, 'Cy', { parentAffiliateId: bob.id });
    const customer = await person(h, expect, 'Cara');
    await referred(h, expect, cy, customer.id);
    await pays(h, expect, customer.id, oneTime(product).id);
    await commissionsWhen(h, expect, cy.id, (x) => x.length === 1, "Cy's commission");
    await commissionsWhen(h, expect, bob.id, (x) => x.length === 1, "Bob's share");
    expect.equal((await commissionsOf(expect, rest(h, SAM), ada.id)).length, 0, 'Ada earns nothing');
  },
} satisfies Bindings;

const FROM_PAYMENTS = "waits for commissions made from Payments' events (a referred customer's payment, refund or renewal), which come later; its binding waits in `waiting` below";

const WAITING: readonly string[] = [];

const FAILING: Record<string, string> = {
};

export const pending: BindingFile['pending'] = { ...Object.fromEntries(WAITING.map((key) => [key, FROM_PAYMENTS])), ...FAILING };

export const waiting: Bindings = Object.fromEntries(Object.entries(bound).filter(([key]) => WAITING.includes(key)));

export const failing: Bindings = Object.fromEntries(Object.entries(bound).filter(([key]) => key in FAILING));

export default Object.fromEntries(Object.entries(bound).filter(([key]) => !WAITING.includes(key) && !(key in FAILING))) satisfies Bindings;
