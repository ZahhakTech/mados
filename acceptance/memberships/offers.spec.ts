// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { DAY, KIM, M, MISSING, P, USER, asKim, assistant, buyOffer, call, community, course, done, entries, forbidden, freeOffer, gold, grant, home, loggedByAssistant, member, mentions, membersOf, monthly, named, offer, openPortal, portalOf, refused, rest, settle, undo, usd, userId, visitor, without, BIRCH_ADMIN, ADMIN } from '../_support/memberships.ts';

const OFFERS = ['memberships.offers.create', 'memberships.offers.publish', 'memberships.offers.get', 'memberships.offers.list', 'memberships.courses.create', 'memberships.courses.publish'];
const MEMBER = [...OFFERS, 'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send', 'memberships.portal.home'];
const BUY = [...MEMBER, 'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.purchases.grant', 'payments.accounts.list'];

export const uses: BindingFile['uses'] = {
  'memberships.offer.create.ac1': [...OFFERS, 'memberships.communities.create', 'payments.accounts.list'],
  'memberships.offer.create.ac2': [...OFFERS, 'memberships.entitlements.grant', 'contacts.create'],
  'memberships.offer.create.ac4': OFFERS,
  'memberships.offer.create.ac5': OFFERS,
  'memberships.offer.create.ac6': [...MEMBER, 'memberships.offers.update'],
  'memberships.offer.create.ac7': [...BUY, 'memberships.offers.plans.update'],
  'memberships.offer.create.ac8': OFFERS,
  'memberships.offer.create.ac9': [...OFFERS, 'grants.create'],
  'memberships.offer.create.ac10': [...MEMBER, 'memberships.communities.create', 'memberships.offers.update', 'activity-log.undo'],
  'memberships.offer.plans.ac1': [...BUY, 'memberships.offers.plans.create', 'memberships.offers.plans.update'],
  'memberships.offer.plans.ac2': [...OFFERS, 'memberships.offers.plans.create', 'payments.accounts.list'],
  'memberships.offer.plans.ac3': [...OFFERS, 'memberships.offers.plans.withdraw', 'payments.accounts.list'],
  'memberships.offer.plans.ac4': [...BUY, 'memberships.offers.plans.create', 'memberships.portal.invoices.list', 'memberships.portal.subscriptions.switch'],
  'memberships.offer.plans.ac5': [...BUY, 'memberships.offers.plans.create', 'memberships.offers.plans.withdraw', 'memberships.members.list'],
};

const yearly = (n: number) => ({ amount: usd(n), recurring: { interval: 'year' as const, every: 1 } });

async function paidGold(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], extra: Parameters<typeof offer>[4] = {}) {
  const yoga = await course(h, expect, 'Yoga basics');
  return { yoga, gold: await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], { ...monthly(49), ...extra }) };
}

async function visitorBuys(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], offerId: string, email: string, planId?: string) {
  const portal = await portalOf(h, expect);
  const started = await done(expect, visitor(h), M.CheckoutStart, { portal: portal.slug, offerId, ...(planId ? { planId } : {}), customer: { email } }, `${email} starting the checkout`);
  const paid = await done(expect, visitor(h), P.CheckoutComplete, { id: started.checkoutId, card: P.FAKE_CARD }, `${email} paying`);
  return { started, paid };
}

export default {
  'memberships.offer.create.ac1': async ({ h, expect }) => {
    const yoga = await course(h, expect, 'Yoga basics');
    const studio = await community(h, expect, 'Studio');
    const name = named('Gold');
    const draft = await offer(h, expect, name, [{ kind: 'course', id: yoga.id }, { kind: 'community', id: studio.id }], monthly(49), { publish: false });
    const published = await done(expect, rest(h, USER), M.OffersPublish, { id: draft.id }, "publishing 'Gold'");
    expect.equal(published.status, 'published', "'Gold' is published");
    expect.equal(new Set(published.items.map((i) => i.id)), new Set([yoga.id, studio.id]), 'with both items');
    expect.ok(published.paid && published.plans.some((p) => p.amount.amountMicros === 49_000_000 && p.recurring?.interval === 'month'), 'and its 49 USD monthly price');
    const logged = await entries(h, draft.id);
    expect.equal(logged.length, 2, 'one Activity log entry for each change');
    expect.ok(logged.every((e) => e.principalKind === 'user' && e.principalId === userId(h, USER)), 'each naming the User');
  },
  'memberships.offer.create.ac2': async ({ h, expect }) => {
    const c = await course(h, expect, 'Starter');
    const welcome = await offer(h, expect, named('Welcome'), [{ kind: 'course', id: c.id }], {}, { publish: false });
    await openPortal(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const message = refused(expect, await call(rest(h, USER), M.EntitlementsGrant, { offerId: welcome.id, contactIds: [ada.contact.id] }), 'invalid_input', "granting the draft 'Welcome' to Ada", 'offerId');
    mentions(expect, message, ['draft', 'published'], 'a draft Offer cannot be granted until it is published');
  },
  'memberships.offer.create.ac3': async ({ h, expect }) => {
    const name = named('Silver');
    await asKim(h, without('create'), async (kim) => forbidden(expect, await call(kim, M.OffersCreate, { name }), "Kim creating 'Silver'"));
    const listed = await done(expect, rest(h, USER), M.OffersList, {}, 'listing the Offers');
    expect.ok(!listed.offers.some((o) => o.name === name), 'nothing is written');
  },
  'memberships.offer.create.ac4': async ({ h, expect }) => {
    const silver = await offer(h, expect, named('Silver'), [], {}, { publish: false });
    const message = refused(expect, await call(rest(h, USER), M.OffersPublish, { id: silver.id }), 'invalid_input', "publishing 'Silver' with no items");
    mentions(expect, message, ['item'], 'an Offer needs at least one item');
    expect.equal((await done(expect, rest(h, USER), M.OffersGet, { id: silver.id }, "reading 'Silver'")).status, 'draft', 'it stays a draft');
  },
  'memberships.offer.create.ac5': async ({ h, expect }) => {
    const silver = await offer(h, expect, named('Silver'), [], {}, { publish: false });
    const year = new Date(h.clock.now()).getUTCFullYear() + 1;
    const outcome = await call(rest(h, USER), M.OffersUpdate, { id: silver.id, opensAt: `${year}-06-01T00:00:00Z`, closesAt: `${year}-05-01T00:00:00Z` });
    const message = refused(expect, outcome, 'invalid_input', "opening 'Silver' on 1 June and closing it on 1 May");
    const paths = outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path);
    expect.ok((paths.includes('opensAt') && paths.includes('closesAt')) || (message.includes('opensAt') && message.includes('closesAt')) || /open/i.test(message) && /close/i.test(message), `the refusal names both dates, got ${message}`);
    const after = await done(expect, rest(h, USER), M.OffersGet, { id: silver.id }, "reading 'Silver'");
    expect.equal([after.opensAt, after.closesAt, after.version], [silver.opensAt, silver.closesAt, silver.version], 'nothing changes');
  },
  'memberships.offer.create.ac6': async ({ h, expect }) => {
    const { offer: g } = await gold(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const pilates = await course(h, expect, 'Pilates');
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, USER), M.OffersUpdate, { id: g.id, addItems: [{ kind: 'course', id: pilates.id }] }, "adding 'Pilates' to 'Gold'");
    expect.ok((await home(expect, ada, 'Ada reloading her home')).courses.some((c) => c.id === pilates.id), "Ada sees 'Pilates' at once");
    await settle(h);
    expect.equal(h.fakes.email.sent.length - mark, 0, 'with no new purchase or invite');
  },
  'memberships.offer.create.ac7': async ({ h, expect }) => {
    const { gold: g } = await paidGold(h, expect);
    const bob = await member(h, expect, 'Bob');
    await buyOffer(h, expect, bob, g.id);
    const plan = g.plans[0]?.id ?? MISSING;
    await done(expect, rest(h, USER), M.PlansUpdate, { id: plan, amount: usd(59) }, 'changing the monthly price to 59 USD');
    const cy = await member(h, expect, 'Cy');
    const bought = await buyOffer(h, expect, cy, g.id);
    expect.equal(bought.paid.checkout.total.amountMicros, 59_000_000, 'new buyers pay 59 USD');
    const mark = h.fakes.payments.sent.length;
    await h.clock.advance(32 * DAY);
    await settle(h);
    const renewals = h.fakes.payments.sent.slice(mark).map((c) => (c as unknown as { amountMicros: number }).amountMicros);
    expect.ok(renewals.includes(49_000_000), `Bob keeps paying 49 USD at his renewal (charges since: ${JSON.stringify(renewals)})`);
  },
  'memberships.offer.create.ac8': async ({ h, expect }) => {
    const yoga = await course(h, expect, 'Yoga basics');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, M.OffersCreate, { name: named('Birch gold'), items: [{ kind: 'course', id: yoga.id }] });
    const missing = await call(birch, M.OffersCreate, { name: named('Birch gold'), items: [{ kind: 'course', id: MISSING }] });
    expect.ok(!theirs.ok, "adding Acme's 'Yoga basics' to a Birch Offer is refused");
    expect.equal(theirs.ok ? null : [theirs.error.code, theirs.error.message], missing.ok ? null : [missing.error.code, missing.error.message], 'as not found: exactly as for an id that never existed');
  },
  'memberships.offer.create.ac9': async ({ h, expect }) => {
    await openPortal(h, expect);
    const page = await course(h, expect, 'Members page stand-in');
    const { grant: g, driver } = await assistant(h, expect);
    const silver = await done(expect, driver, M.OffersCreate, { name: named('Silver'), items: [{ kind: 'course', id: page.id }] }, "the assistant creating 'Silver'");
    expect.equal(silver.status, 'draft', "'Silver' is saved as a draft");
    await loggedByAssistant(h, expect, silver.id, g.id, USER, 'the creation');
  },
  'memberships.offer.create.ac10': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio');
    const { offer: g } = await gold(h, expect, [{ kind: 'community', id: studio.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    await done(expect, rest(h, USER), M.OffersUpdate, { id: g.id, removeItems: [{ kind: 'community', id: studio.id }] }, "removing 'Studio' from 'Gold'");
    expect.ok(!(await home(expect, ada)).communities.some((c) => c.id === studio.id), "'Studio' closes");
    await undo(h, expect, g.id, USER);
    expect.ok((await home(expect, ada)).communities.some((c) => c.id === studio.id), "'Gold' opens 'Studio' again for everyone who holds it");
  },

  'memberships.offer.plans.ac1': async ({ h, expect }) => {
    const { yoga, gold: g } = await paidGold(h, expect);
    const year = await done(expect, rest(h, USER), M.PlansCreate, { offerId: g.id, ...yearly(490) }, 'adding a 490 USD yearly plan');
    await done(expect, rest(h, USER), M.PlansUpdate, { id: g.plans[0]?.id ?? MISSING, trialDays: 7 }, 'a 7-day free trial on the monthly plan');
    const ada = await member(h, expect);
    const bob = await member(h, expect, 'Bob');
    await buyOffer(h, expect, ada, g.id, year.id);
    await buyOffer(h, expect, bob, g.id, g.plans[0]?.id);
    for (const m of [ada, bob]) expect.ok((await home(expect, m)).courses.some((c) => c.id === yoga.id), `${m.contact.firstName ?? ''}'s plan opens the same items`);
  },
  'memberships.offer.plans.ac2': async ({ h, expect }) => {
    const { gold: g } = await paidGold(h, expect);
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.PlansCreate, { offerId: g.id, ...yearly(490) }), 'Kim adding a yearly plan'));
    expect.equal((await done(expect, rest(h, USER), M.OffersGet, { id: g.id }, "reading 'Gold'")).plans.length, 1, 'nothing changes');
  },
  'memberships.offer.plans.ac3': async ({ h, expect }) => {
    const { gold: g } = await paidGold(h, expect);
    const message = refused(expect, await call(rest(h, USER), M.PlansWithdraw, { id: g.plans[0]?.id ?? MISSING, delete: true }), 'invalid_input', 'deleting the only monthly plan');
    mentions(expect, message, ['plan'], 'a paid Offer needs at least one plan on sale');
    expect.equal((await done(expect, rest(h, USER), M.OffersGet, { id: g.id }, "reading 'Gold'")).plans.map((p) => p.status), ['on-sale'], 'the plan stays on sale');
  },
  'memberships.offer.plans.ac4': async ({ h, expect }) => {
    const { yoga, gold: g } = await paidGold(h, expect);
    const year = await done(expect, rest(h, USER), M.PlansCreate, { offerId: g.id, ...yearly(490) }, 'adding a 490 USD yearly plan');
    const bob = await member(h, expect, 'Bob');
    await buyOffer(h, expect, bob, g.id, g.plans[0]?.id);
    const subscriptions = (await done(expect, bob.d, M.PortalInvoicesList, {}, 'Bob opening his billing')).subscriptions;
    const before = subscriptions.find((s) => s.offerId === g.id) ?? subscriptions[0];
    if (!before) throw new Error("Bob has no subscription for 'Gold'");
    const charges = h.fakes.captured().charges.length;
    const switched = await done(expect, bob.d, M.PortalSubscriptionsSwitch, { id: before.id, planId: year.id }, 'Bob switching to the yearly plan in his portal');
    expect.equal(switched.switching?.planId, year.id, 'the yearly plan is set');
    expect.equal(switched.switching?.at, before.currentPeriodEnd, 'starting at his next renewal date');
    await settle(h);
    expect.equal(h.fakes.captured().charges.length, charges, 'nothing is charged now');
    const after = (await done(expect, bob.d, M.PortalInvoicesList, {}, 'Bob reading his billing again')).subscriptions.find((s) => s.id === before.id);
    expect.ok(after !== undefined && after.status === before.status && after.switching?.planId === year.id, `his subscription goes on, switching at renewal (${JSON.stringify(after ?? null).slice(0, 200)})`);
    expect.ok((await home(expect, bob)).courses.some((c) => c.id === yoga.id), 'and he keeps access without a gap');
  },
  'memberships.offer.plans.ac5': async ({ h, expect }) => {
    const { gold: g } = await paidGold(h, expect);
    await done(expect, rest(h, USER), M.PlansCreate, { offerId: g.id, ...yearly(490) }, 'the yearly plan');
    await openPortal(h, expect);
    for (let i = 0; i < 30; i++) await visitorBuys(h, expect, g.id, `monthly.${i}.${Date.now()}@example.com`, g.plans[0]?.id);
    await settle(h);
    const monthlyPlan = g.plans[0]?.id ?? MISSING;
    const message = refused(expect, await call(rest(h, USER), M.PlansWithdraw, { id: monthlyPlan, delete: true }), 'invalid_input', 'deleting the monthly plan 30 Members pay on');
    mentions(expect, message, ['withdraw'], 'refused while Members pay on it, offering to withdraw it from sale');
    const withdrawn = await done(expect, rest(h, USER), M.PlansWithdraw, { id: monthlyPlan }, 'withdrawing it from sale');
    expect.equal(withdrawn.status, 'withdrawn', 'it is off sale');
    expect.equal((await membersOf(h, expect, { offerId: g.id })).length, 30, 'and the 30 keep it');
  },
} satisfies Bindings;

void [ADMIN, KIM, freeOffer, grant];
