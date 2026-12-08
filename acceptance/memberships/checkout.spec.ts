// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as P from '../contracts/payments.ts';
import { newCharge, paymentAccount, providerEvent, twoReady } from '../_support/payments.ts';
import { poll } from '../_support/crm.ts';
import {
  ADMIN, M, USER, approvalOf, assistant, call, cast, course, done, entitlementsOf, mailsTo, mentions, monthly, named, offer, openPortal, portalOf, refused, rest, settle, usd, visitor,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.courses.create', 'memberships.offers.create', 'memberships.offers.publish',
  'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.entitlements.list', 'memberships.members.list', 'contacts.create',
];

export const uses: BindingFile['uses'] = {
  'memberships.offer.checkout.ac6': [...BASE, 'payments.taxes.create'],
  'memberships.offer.checkout.ac1': [...BASE, 'conversations.send'],
  'memberships.offer.checkout.ac2': BASE,
  'memberships.offer.checkout.ac3': [...BASE, 'payments.events.receive'],
  'memberships.offer.checkout.ac4': [...BASE, 'grants.create', 'memberships.offers.update', 'memberships.offers.get', 'payments.accounts.connect'],
  'memberships.offer.checkout.ac7': [...BASE, 'payments.events.receive', 'payments.transactions.list'],
  'memberships.offer.checkout.ac8': [...BASE, 'memberships.offers.plans.update', 'payments.coupons.create', 'memberships.offers.get'],
  'memberships.offer.checkout.ac5': [...BASE, 'memberships.offers.update', 'payments.upsells.accept'],
};


async function goldAndCy(h: Harness, expect: Expect) {
  await openPortal(h, expect);
  const yoga = await course(h, expect, named('Yoga basics'));
  const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], monthly(49));
  const cy = await cast(h, expect, 'Cy');
  const portal = await portalOf(h, expect);
  return { gold, cy, portal, email: cy.email ?? '' };
}

async function start(h: Harness, expect: Expect, slug: string, offerId: string, email: string) {
  return done(expect, visitor(h), M.CheckoutStart, { portal: slug, offerId, customer: { email, firstName: 'Cy' } }, "Cy starting 'Gold' checkout");
}

const isMember = async (h: Harness, expect: Expect, contactId: string) => (await done(expect, rest(h, ADMIN), M.MembersList, {}, "listing Acme's Members")).members.some((m) => m.contactId === contactId);

export default {
  'memberships.offer.checkout.ac6': async ({ h, expect }) => {
    const { gold, portal, email } = await goldAndCy(h, expect);
    await done(expect, rest(h, 'Owner of Harbor'), P.TaxCreate, { label: 'VAT', rateBps: 2000, region: { country: 'FR' } }, 'Acme charging VAT in France');
    const paris = { lines: ['1 Rue de Rivoli'], city: 'Paris', postalCode: '75001', country: 'FR' };
    const started = await done(expect, visitor(h), M.CheckoutStart, { portal: portal.slug, offerId: gold.id, customer: { email, firstName: 'Cy', address: paris } }, "Cy starting 'Gold' checkout with her billing address in Paris");
    const tax = (started.checkout['tax'] as { amountMicros?: number } | undefined)?.amountMicros ?? 0;
    expect.ok(tax > 0, `the checkout shows the tax before she pays (${JSON.stringify(started.checkout['tax'] ?? null)})`);
    const mark = h.fakes.email.sent.length;
    await done(expect, visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD }, 'Cy paying');
    await settle(h);
    const receipt = mailsTo(h, email, mark).find((m) => /receipt/i.test(m.subject ?? ''));
    const body = `${receipt?.text ?? ''} ${receipt?.html ?? ''}`;
    expect.ok(receipt !== undefined && /tax/i.test(body) && body.includes('VAT'), `and the receipt itemises it (${receipt?.subject ?? 'no receipt'})`);
  },
  'memberships.offer.checkout.ac5': async ({ h, expect }) => {
    const { gold, cy, portal, email } = await goldAndCy(h, expect);
    const mat = await course(h, expect, named('Pilates basics'));
    const pilates = await offer(h, expect, named('Pilates'), [{ kind: 'course', id: mat.id }], { plans: [{ amount: usd(29) }] });
    await done(expect, rest(h, USER), M.OffersUpdate, { id: gold.id, upsellOfferId: pilates.id }, "'Gold' checkout offering 'Pilates' in one click");
    const started = await start(h, expect, portal.slug, gold.id, email);
    expect.equal(started.upsell?.offerId, pilates.id, "the checkout offers 'Pilates'");
    await done(expect, visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD }, "Cy paying for 'Gold'");
    await settle(h);
    const charges = h.fakes.captured().charges.length;
    const accepted = await poll(async () => {
      const tried = await call(visitor(h), M.UpsellAccept, { checkoutId: started.checkoutId });
      if (!tried.ok && /try again/i.test(tried.error.message)) {
        await settle(h);
        return null;
      }
      return tried;
    }, "accepting 'Pilates'");
    expect.ok(accepted.ok, `Cy accepts the upsell without typing her card again (${JSON.stringify(accepted).slice(0, 200)})`);
    await settle(h);
    expect.equal(h.fakes.captured().charges.length, charges + 1, 'she is charged once more');
    const held = await entitlementsOf(h, expect, cy.id);
    expect.ok([gold.id, pilates.id].every((id) => held.some((e) => e.offerId === id && e.status === 'active')), `and holds both Offers (${JSON.stringify(held.map((e) => [e.offerId === gold.id ? 'Gold' : e.offerId === pilates.id ? 'Pilates' : e.offerId, e.status]))})`);
  },
  'memberships.offer.checkout.ac3': async ({ h, expect }) => {
    const { gold, cy, portal, email } = await goldAndCy(h, expect);
    const started = await start(h, expect, portal.slug, gold.id, email);
    h.fakes.payments.unknownNext();
    const paying = await call(visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD });
    expect.equal(h.fakes.payments.unknown.size, 1, `the fake provider holds one payment of unknown outcome (the checkout answered ${JSON.stringify(paying).slice(0, 200)})`);
    await settle(h);
    const holds = async () => (await entitlementsOf(h, expect, cy.id)).some((e) => e.offerId === gold.id && e.status === 'active');
    expect.ok(!(await holds()), "'Gold' is not granted while the outcome is unknown");
    expect.ok(!(await isMember(h, expect, cy.id)), 'nor is Cy made a Member meanwhile');
    h.fakes.payments.settleUnknown();
    await poll(async () => ((await holds()) ? true : null), "Cy holding 'Gold' once the payment is confirmed");
    const bob = await cast(h, expect, 'Bob');
    const mark = h.fakes.email.sent.length;
    const second = await done(expect, visitor(h), M.CheckoutStart, { portal: portal.slug, offerId: gold.id, customer: { email: bob.email ?? '', firstName: 'Bob' } }, "Bob starting 'Gold' checkout");
    h.fakes.payments.unknownNext();
    await call(visitor(h), P.CheckoutComplete, { id: second.checkoutId, card: P.FAKE_CARD });
    h.fakes.payments.settleUnknown({ outcome: 'failed' });
    await settle(h);
    expect.ok(!(await entitlementsOf(h, expect, bob.id)).some((e) => e.offerId === gold.id && e.status === 'active'), "if it is confirmed failed, 'Gold' is not granted");
    expect.ok(!(await isMember(h, expect, bob.id)), 'nor is Bob made a Member');
    const claims = mailsTo(h, bob.email ?? '', mark).filter((m) => /[?&]link=|receipt|welcome/i.test(`${m.subject ?? ''} ${m.text ?? ''} ${m.html ?? ''}`));
    expect.equal(claims.length, 0, `and no message says otherwise (${claims.map((m) => m.subject).join('; ')})`);
  },
  'memberships.offer.checkout.ac1': async ({ h, expect }) => {
    const { gold, cy, portal, email } = await goldAndCy(h, expect);
    const mark = h.fakes.email.sent.length;
    const started = await start(h, expect, portal.slug, gold.id, email);
    const paid = await done(expect, visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD }, 'Cy paying with the fake test card');
    expect.equal(paid.checkout.status, 'paid', 'the payment succeeds at the fake provider');
    await settle(h);
    const held = await entitlementsOf(h, expect, cy.id);
    expect.ok(held.some((e) => e.offerId === gold.id && e.status === 'active' && e.source === 'purchase'), `Cy holds 'Gold' with the source 'purchase': ${JSON.stringify(held.map((e) => [e.offerId === gold.id, e.status, e.source]))}`);
    expect.ok(await isMember(h, expect, cy.id), 'Cy becomes a Member');
    const signIns = mailsTo(h, email, mark).filter((m) => /[?&]link=/.test(`${m.text ?? ''} ${m.html ?? ''}`));
    expect.equal(signIns.length, 1, 'she gets one sign-in email');
  },
  'memberships.offer.checkout.ac2': async ({ h, expect }) => {
    const { gold, cy, portal, email } = await goldAndCy(h, expect);
    const started = await start(h, expect, portal.slug, gold.id, email);
    const message = refused(expect, await call(visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD_DECLINED }), 'invalid_input', 'Cy paying with a card the provider declines', 'card');
    mentions(expect, message, ['declined'], 'the checkout shows the decline');
    await settle(h);
    expect.ok(!(await entitlementsOf(h, expect, cy.id)).some((e) => e.offerId === gold.id), 'nothing is granted');
    expect.ok(!(await isMember(h, expect, cy.id)), 'Cy is not made a Member');
  },
  'memberships.offer.checkout.ac4': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const { gold } = await goldAndCy(h, expect);
    await done(expect, rest(h, ADMIN), M.OffersUpdate, { id: gold.id, paymentAccountId: first.id }, "'Gold' checkout on Acme's first Payment account");
    const { driver } = await assistant(h, expect);
    approvalOf(expect, await call(driver, M.OffersUpdate, { id: gold.id, paymentAccountId: second.id }), "the assistant switching 'Gold' checkout to the second Payment account");
    const after = await done(expect, rest(h, ADMIN), M.OffersGet, { id: gold.id }, "reading 'Gold'");
    expect.equal(after.paymentAccountId, first.id, 'nothing changes while the request waits for a person');
  },
  'memberships.offer.checkout.ac7': async ({ h, expect }) => {
    const { gold, cy, portal, email } = await goldAndCy(h, expect);
    const before = h.fakes.payments.sent.length;
    const started = await start(h, expect, portal.slug, gold.id, email);
    const paid = await done(expect, visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD }, 'Cy paying');
    const charge = newCharge(h, before);
    if (!charge) throw new Error('the fake provider took no charge');
    expect.equal(paid.checkout.status, 'paid', 'the payment succeeds');
    const accountId = gold.paymentAccountId ?? (await paymentAccount(h, expect)).id;
    const notice = { id: `evt_${started.checkoutId}`, type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency } };
    await providerEvent(h, expect, accountId, notice);
    await providerEvent(h, expect, accountId, notice);
    await settle(h);
    const held = (await entitlementsOf(h, expect, cy.id, true)).filter((e) => e.offerId === gold.id);
    expect.equal(held.length, 1, 'she holds one entitlement');
    const payments = (await done(expect, rest(h, ADMIN), P.TransactionList, { kind: 'payment', contactId: cy.id, limit: 200 }, "Cy's payments")).transactions;
    expect.equal(payments.length, 1, 'one payment is recorded');
  },
  'memberships.offer.checkout.ac8': async ({ h, expect }) => {
    const { gold, cy, portal } = await goldAndCy(h, expect);
    const agent = h.liveAgent('Acme', { tools: [M.CheckoutStart.name, M.PlansUpdate.name, P.CouponCreate.name], talkingTo: cy.id }).driver('internal');
    const cheaper = await call(agent, M.PlansUpdate, { id: gold.plans[0]?.id ?? '', amount: { amountMicros: 9_000_000, currency: 'USD' } });
    expect.ok(!cheaper.ok, "the agent has no tool that changes 'Gold''s price");
    const coupon = await call(agent, P.CouponCreate, { code: 'CY50', percentOffBps: 5_000, duration: 'once' });
    expect.ok(!coupon.ok, 'nor one that adds a coupon');
    const sent = await call(agent, M.CheckoutStart, { portal: portal.slug, offerId: gold.id, customer: { email: cy.email ?? '' } });
    const total = sent.ok ? ((sent.data as { checkout?: { total?: { amountMicros?: number } } }).checkout?.total?.amountMicros ?? null) : null;
    const plan = (await done(expect, rest(h, ADMIN), M.OffersGet, { id: gold.id }, "reading 'Gold'")).plans[0];
    expect.equal(plan?.amount.amountMicros, 49_000_000, "'Gold' stays at its catalogue price, 49 USD");
    if (total !== null) expect.equal(total, 49_000_000, 'the checkout the agent can send is at the catalogue price');
  },
} satisfies Bindings;

