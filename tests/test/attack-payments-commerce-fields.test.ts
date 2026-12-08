// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, checkout, code, complete, monthly, ok, rest, said, tokenOf, usd, visitor, type Money, type Payment } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, declineFor, everyMonth, passPeriodEnd, person, plan, readSub, saveCard, subscribe, type Sub } from './attack-payments-lifecycle.ts';

interface Coupon {
  id: string;
  code: string;
  name: string | null;
  percentOffBps: number | null;
  amountOff: Money | null;
  productIds: string[];
  maxRedemptions: number | null;
  duration: string;
  redemptions: number;
  active: boolean;
}
interface SubRead extends Sub {
  startsAt: string | null;
  productName: string | null;
  unitAmount: Money | null;
  recurring: { interval: string; every: number } | null;
  card: { id: string } | null;
  nextCharge: { at: string; listed: Money; tax: Money; total: Money } | null;
  payments: Payment[];
  invoices: unknown[];
}
interface Details {
  id: string;
  name: string;
  imageUrl: string | null;
  collection: string | null;
  taxCode: string | null;
  seo: { title: string | null; description: string | null; handle: string | null };
  prices: { id: string; amount: Money }[];
}

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
  ok(await rest(h).call('payments.settings.update', { retries: { afterDays: [3], thenCancel: false } }), 'retries after 3 days');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const unique = () => randomUUID().slice(0, 6).toUpperCase();
const couponNow = async (id: string, subAccount = 'Acme') => ok<{ coupons: Coupon[] }>(await owner(subAccount).call('payments.coupons.list', { limit: 200 }), 'listing coupons').coupons.find((c) => c.id === id) as Coupon;
const getSub = async (id: string, by = owner()) => ok<SubRead>(await by.call('payments.subscriptions.get', { id }), 'reading the subscription');
const paidBy = (contactId: string, since = 0) => chargesOf(h, contactId).slice(since).map((c) => c.amountMicros / 10_000);
const settle = async () => {
  await h.engine?.settle();
  await h.clock.advance(2 * 60_000);
};
function monthAfter(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target.toISOString().slice(0, 10);
}

describe("a coupon's name and its change", () => {
  it('regression: a coupon is found and sorted by its name; once two orders used it, its name, limit and switch still change, its code, what it takes off, its products and how long it lasts do not, the same terms sent again are kept, and its limit is never set below its two uses', async () => {
    const tag = unique();
    const kit = await plan(h, [{ amount: usd(60) }], 'Acme', 'Copper watering can');
    const priceId = kit.prices[0]?.id ?? '';
    const coupon = ok<Coupon>(await owner().call('payments.coupons.create', { code: `ORCHARD${tag}`, name: `Orchard week ${tag}`, percentOffBps: 2000, maxRedemptions: 5 }), 'adding the coupon');
    const second = ok<Coupon>(await owner().call('payments.coupons.create', { code: `MEADOW${tag}`, name: `Allotment week ${tag}`, percentOffBps: 1000 }), 'adding a second');
    const byName = ok<{ coupons: Coupon[] }>(await owner().call('payments.coupons.list', { query: `orchard week ${tag.toLowerCase()}` }), 'finding by name').coupons.map((c) => c.id);
    const sorted = ok<{ coupons: Coupon[] }>(await owner().call('payments.coupons.list', { query: tag, sort: [{ field: 'name', direction: 'asc' }] }), 'sorting by name').coupons.map((c) => c.name);
    const orders: (number | null)[] = [];
    for (let n = 0; n < 2; n++) {
      const started = await checkout(h, [{ priceId }], { couponCode: coupon.code });
      const done = ok<{ order: { discount: Money } | null }>(await complete(h, started.id), 'paying the order');
      orders.push(cents(done.order?.discount));
    }
    const used = (await couponNow(coupon.id)).redemptions;
    const renamed = await mcp().call('payments.coupons.update', { id: coupon.id, name: `Orchard fortnight ${tag}` });
    const terms = [
      await owner().call('payments.coupons.update', { id: coupon.id, code: `GROVE${tag}` }),
      await owner().call('payments.coupons.update', { id: coupon.id, percentOffBps: 5000 }),
      await owner().call('payments.coupons.update', { id: coupon.id, amountOff: usd(30) }),
      await owner().call('payments.coupons.update', { id: coupon.id, productIds: [kit.id] }),
      await owner().call('payments.coupons.update', { id: coupon.id, duration: 'forever' }),
      await owner().call('payments.coupons.update', { id: coupon.id, maxRedemptions: 1 }),
    ];
    const same = await owner().call('payments.coupons.update', { id: coupon.id, code: coupon.code, percentOffBps: 2000, productIds: [], duration: 'once' });
    const atUses = await owner().call('payments.coupons.update', { id: coupon.id, maxRedemptions: 2 });
    const third = await checkout(h, [{ priceId }], { couponCode: coupon.code }).then((c) => cents(c.discount), () => 'refused');
    const off = await owner().call('payments.coupons.update', { id: coupon.id, maxRedemptions: null, active: false });
    const whileOff = await checkout(h, [{ priceId }], { couponCode: coupon.code }).then((c) => cents(c.discount), () => 'refused');
    const cleared = ok<Coupon>(await owner().call('payments.coupons.update', { id: coupon.id, name: null, active: true }), 'clearing its name and switching it on');
    const after = await couponNow(coupon.id);
    expect(
      JSON.stringify({
        byName: byName.length === 1 && byName[0] === coupon.id,
        sorted: sorted.map((n) => n?.replace(` ${tag}`, '')),
        orders,
        used,
        renamed: code(renamed),
        terms: terms.map(code),
        named: terms.map((o) => (o.ok ? '' : (o.error.fields?.[0]?.path ?? ''))),
        same: code(same),
        atUses: code(atUses),
        third: third === 0 || third === 'refused',
        off: code(off),
        whileOff: whileOff === 0 || whileOff === 'refused',
        cleared: [cleared.name, cleared.active, cleared.maxRedemptions],
        after: [after.code, after.percentOffBps, after.amountOff, after.productIds.length, after.duration, after.redemptions],
        second: (await couponNow(second.id)).redemptions,
      }),
      [renamed, ...terms, same, atUses, off].map(said).join(' | ').slice(0, 1600),
    ).toBe(
      JSON.stringify({
        byName: true,
        sorted: ['Allotment week', 'Orchard week'],
        orders: [1200, 1200],
        used: 2,
        renamed: 'ok',
        terms: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'],
        named: ['code', 'percentOffBps', 'percentOffBps', 'productIds', 'duration', 'maxRedemptions'],
        same: 'ok',
        atUses: 'ok',
        third: true,
        off: 'ok',
        whileOff: true,
        cleared: [null, true, null],
        after: [coupon.code, 2000, null, 0, 'once', 2],
        second: 0,
      }),
    );
  });

  it("regression: a coupon never used takes a new code and a new amount off, but not another coupon's code; one a subscription started with keeps its terms; and Birch's coupon is not found from Acme", async () => {
    const tag = unique();
    const fresh = ok<Coupon>(await owner().call('payments.coupons.create', { code: `HARVEST${tag}`, name: 'Harvest supper', percentOffBps: 1500 }), 'adding a coupon');
    const other = ok<Coupon>(await owner().call('payments.coupons.create', { code: `SOLSTICE${tag}`, amountOff: usd(5) }), 'adding another');
    const changed = ok<Coupon>(await owner().call('payments.coupons.update', { id: fresh.id, code: `CIDER${tag}`, amountOff: usd(7.5) }), 'changing the unused one');
    const taken = await owner().call('payments.coupons.update', { id: fresh.id, code: other.code.toLowerCase() });
    const both = await owner().call('payments.coupons.update', { id: fresh.id, percentOffBps: 1000, amountOff: usd(2) });
    const nothing = await owner().call('payments.coupons.update', { id: fresh.id, amountOff: usd(0) });
    const forSub = ok<Coupon>(await owner().call('payments.coupons.create', { code: `MEMBER${tag}`, percentOffBps: 5000, duration: 'forever' }), 'adding a coupon for a subscription');
    const member = await person(h, 'Isadora', 'Whitlock');
    const { payment } = await subscribe(h, member, 40, { couponCode: forSub.code });
    const dearer = await owner().call('payments.coupons.update', { id: forSub.id, percentOffBps: 100 });
    const theirs = ok<Coupon>(await owner('Birch').call('payments.coupons.create', { code: `BIRCH${tag}`, name: 'Sauna club', percentOffBps: 1000 }), "adding Birch's coupon");
    const foreign = await owner().call('payments.coupons.update', { id: theirs.id, name: 'Taken over', active: false });
    const birchNow = await couponNow(theirs.id, 'Birch');
    expect(
      JSON.stringify({ changed: [changed.code, changed.percentOffBps, cents(changed.amountOff)], taken: code(taken), both: code(both), nothing: code(nothing), first: cents(payment?.amount), used: (await couponNow(forSub.id)).redemptions, dearer: code(dearer), still: (await couponNow(forSub.id)).percentOffBps, foreign: code(foreign), birch: [birchNow.name, birchNow.active] }),
      [taken, both, nothing, dearer, foreign].map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ changed: [`CIDER${tag}`, null, 750], taken: 'invalid_input', both: 'invalid_input', nothing: 'invalid_input', first: 2000, used: 1, dearer: 'invalid_input', still: 5000, foreign: 'not_found', birch: ['Sauna club', true] }));
  });
});

describe('payments.subscriptions.get', () => {
  it("regression: answers what it was sold at, its card, its charges newest first and what its next charge asks; the renewal then takes exactly that, with a coupon that lasts and without one that came off once; a cancelled one has no next charge, and Birch's is not found from Acme", async () => {
    const tag = unique();
    const once = ok<Coupon>(await owner().call('payments.coupons.create', { code: `WELCOME${tag}`, percentOffBps: 5000 }), 'a coupon that comes off once');
    const forever = ok<Coupon>(await owner().call('payments.coupons.create', { code: `LOYAL${tag}`, percentOffBps: 2500, duration: 'forever' }), 'a coupon that lasts');
    const first = await person(h, 'Percival', 'Eastwood');
    const second = await person(h, 'Winifred', 'Calloway');
    const a = await subscribe(h, first, 30, { couponCode: once.code });
    const b = await subscribe(h, second, 30, { couponCode: forever.code });
    const readA = await getSub(a.subscription.id);
    const readB = await getSub(b.subscription.id, mcp());
    await passPeriodEnd(h, a.subscription.id);
    await settle();
    const afterA = await getSub(a.subscription.id);
    const afterB = await getSub(b.subscription.id);
    ok(await owner().call('payments.subscriptions.cancel', { id: a.subscription.id, at: 'now' }), 'cancelling the first now');
    const cancelled = await getSub(a.subscription.id);
    const foreign = await owner('Birch').call('payments.subscriptions.get', { id: a.subscription.id });
    expect(
      JSON.stringify({
        a: { product: readA.productName === a.product.name, unit: cents(readA.unitAmount), every: readA.recurring, card: readA.card?.id === a.card.id, paid: readA.payments.map((p) => cents(p.amount)), next: [readA.nextCharge?.at === readA.currentPeriodEnd, cents(readA.nextCharge?.listed), cents(readA.nextCharge?.total)], invoices: readA.invoices.length },
        b: { paid: readB.payments.map((p) => cents(p.amount)), next: [cents(readB.nextCharge?.listed), cents(readB.nextCharge?.total)] },
        charged: [paidBy(first.id), paidBy(second.id)],
        afterA: [afterA.payments.map((p) => cents(p.amount)), Date.parse(afterA.nextCharge?.at ?? '') > Date.parse(readA.nextCharge?.at ?? ''), cents(afterA.nextCharge?.total)],
        afterB: afterB.payments.map((p) => cents(p.amount)),
        cancelled: [cancelled.status, cancelled.nextCharge],
        foreign: code(foreign),
      }),
      said(foreign),
    ).toBe(
      JSON.stringify({
        a: { product: true, unit: 3000, every: { interval: 'month', every: 1 }, card: true, paid: [1500], next: [true, 3000, 3000], invoices: 0 },
        b: { paid: [2250], next: [2250, 2250] },
        charged: [[1500, 3000], [2250, 2250]],
        afterA: [[3000, 1500], true, 3000],
        afterB: [2250, 2250],
        cancelled: ['cancelled', null],
        foreign: 'not_found',
      }),
    );
  });
});

describe('a subscription with a bill start date', () => {
  it('regression: charges nothing as it starts nor the day before, takes its first charge on that day, counts its periods from it, and says so before: active, starting then, its next charge that day at its price', async () => {
    const who = await person(h, 'Octavia', 'Hargreaves');
    const startsOn = day(10);
    const { subscription, payment } = await subscribe(h, who, 45, { startsOn });
    const before = await getSub(subscription.id);
    await h.clock.advance(9 * DAY);
    const dayBefore = paidBy(who.id);
    await h.clock.advance(DAY + HOUR);
    const onTheDay = paidBy(who.id);
    const first = await getSub(subscription.id);
    await passPeriodEnd(h, subscription.id);
    await settle();
    const second = await getSub(subscription.id);
    expect(
      JSON.stringify({
        atStart: [payment, subscription.status, before.startsAt === `${startsOn}T00:00:00.000Z`, before.nextCharge?.at === `${startsOn}T00:00:00.000Z`, cents(before.nextCharge?.total), before.payments.length],
        dayBefore,
        onTheDay,
        firstPeriodEnds: first.currentPeriodEnd.slice(0, 10) === monthAfter(startsOn),
        secondPeriodEnds: second.currentPeriodEnd.slice(0, 10) === monthAfter(monthAfter(startsOn)) || second.currentPeriodEnd.slice(8, 10) === startsOn.slice(8, 10),
        inAll: paidBy(who.id),
        status: second.status,
      }),
    ).toBe(JSON.stringify({ atStart: [null, 'active', true, true, 4500, 0], dayBefore: [], onTheDay: [4500], firstPeriodEnds: true, secondPeriodEnds: true, inAll: [4500, 4500], status: 'active' }));
  });

  it('regression: with a coupon that comes off once takes it off the first charge on that day and not the second; one cancelled before its day is never charged; and a start today, in the past or on no day at all is refused and starts nothing', async () => {
    const tag = unique();
    const once = ok<Coupon>(await owner().call('payments.coupons.create', { code: `FIRSTBOX${tag}`, percentOffBps: 5000 }), 'a coupon that comes off once');
    const who = await person(h, 'Lysander', 'Pemberton');
    const quitter = await person(h, 'Rosamund', 'Thackeray');
    const refusedFor = await person(h, 'Barnaby', 'Whitcombe');
    const { subscription } = await subscribe(h, who, 50, { startsOn: day(5), couponCode: once.code });
    const promised = cents((await getSub(subscription.id)).nextCharge?.total);
    const gone = await subscribe(h, quitter, 50, { startsOn: day(5) });
    ok(await owner().call('payments.subscriptions.cancel', { id: gone.subscription.id, at: 'now' }), 'cancelling before its day');
    const card = await saveCard(h, refusedFor.id);
    const product = await plan(h, [everyMonth(usd(50))], 'Acme', 'Vegetable box');
    const refused = [
      await owner().call('payments.subscriptions.create', { contactId: refusedFor.id, priceId: monthly(product).id, paymentMethodId: card.id, startsOn: day(0) }),
      await owner().call('payments.subscriptions.create', { contactId: refusedFor.id, priceId: monthly(product).id, paymentMethodId: card.id, startsOn: day(-3) }),
      await owner().call('payments.subscriptions.create', { contactId: refusedFor.id, priceId: monthly(product).id, paymentMethodId: card.id, startsOn: '2027-02-30' }),
      await cli().call('payments.subscriptions.create', { contactId: refusedFor.id, priceId: monthly(product).id, paymentMethodId: card.id, startsOn: day(0) }),
    ];
    await h.clock.advance(6 * DAY);
    const first = paidBy(who.id);
    await passPeriodEnd(h, subscription.id);
    await settle();
    const started = ok<{ subscriptions: Sub[] }>(await owner().call('payments.subscriptions.list', { limit: 200 }), 'listing').subscriptions.filter((s) => s.contactId === refusedFor.id).length;
    expect(JSON.stringify({ promised, first, inAll: paidBy(who.id), quitter: paidBy(quitter.id), refused: refused.map(code), started, charged: paidBy(refusedFor.id) }), refused.map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ promised: 2500, first: [2500], inAll: [2500, 5000], quitter: [], refused: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], started: 0, charged: [] }),
    );
  });
});

describe('a card link for a subscription', () => {
  it("regression: the card saved through it becomes that subscription's card and not her other subscription's, and its next renewal is paid once; a link for another Contact's subscription, a cancelled one or Birch's is refused", async () => {
    const who = await person(h, 'Philippa', 'Nightingale');
    const stranger = await person(h, 'Ignatius', 'Rowntree');
    const a = await subscribe(h, who, 22);
    const b = await subscribe(h, who, 33);
    const gone = await subscribe(h, who, 11);
    ok(await owner().call('payments.subscriptions.cancel', { id: gone.subscription.id, at: 'now' }), 'cancelling the third now');
    const theirs = await person(h, 'Solveig', 'Aaltonen', 'Birch');
    const refused = [
      await owner().call('payments.card-links.create', { contactId: stranger.id, subscriptionId: a.subscription.id }),
      await owner().call('payments.card-links.create', { contactId: who.id, subscriptionId: gone.subscription.id }),
      await owner('Birch').call('payments.card-links.create', { contactId: theirs.id, subscriptionId: a.subscription.id }),
      await owner().call('payments.card-links.create', { contactId: who.id, subscriptionId: randomUUID() }),
    ];
    const link = ok<{ url: string }>(await owner().call('payments.card-links.create', { contactId: who.id, subscriptionId: a.subscription.id }), 'the link for the first subscription');
    const confirmed = await visitor(h).call('payments.card-links.confirm', { token: tokenOf(link.url), card: 'tok_fake_visa' }, { operationId: randomUUID() });
    await settle();
    const afterA = await getSub(a.subscription.id);
    const afterB = await getSub(b.subscription.id);
    const mark = chargesOf(h, who.id).length;
    await passPeriodEnd(h, a.subscription.id);
    await settle();
    const renewed = await getSub(a.subscription.id);
    expect(
      JSON.stringify({ refused: refused.map(code), confirmed: code(confirmed), newCard: afterA.card !== null && afterA.card.id !== a.card.id && afterA.card.id !== b.card.id, others: afterB.card?.id === b.card.id, renewedOn: renewed.payments[0]?.amount.amountMicros === 22_000_000 && renewed.status === 'active', charged: paidBy(who.id, mark).filter((c) => c === 2200) }),
      [...refused, confirmed].map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ refused: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], confirmed: 'ok', newCard: true, others: true, renewedOn: true, charged: [2200] }));
  });

  it('regression: for a subscription that is past due pays what it owes at once on the new card, once, and it is active again', async () => {
    const who = await person(h, 'Leander', 'Fitzwilliam');
    const { subscription, card } = await subscribe(h, who, 27);
    const stop = declineFor(h, who.id, 1);
    try {
      await passPeriodEnd(h, subscription.id);
    } finally {
      stop();
    }
    const pastDue = (await readSub(h, subscription.id)).status;
    const mark = chargesOf(h, who.id).length;
    const link = ok<{ url: string }>(await cli().call('payments.card-links.create', { contactId: who.id, subscriptionId: subscription.id }), 'the link, over the CLI');
    const confirmed = await visitor(h).call('payments.card-links.confirm', { token: tokenOf(link.url), card: 'tok_fake_visa' }, { operationId: randomUUID() });
    await settle();
    const after = await getSub(subscription.id);
    await h.clock.advance(4 * DAY);
    expect(JSON.stringify({ pastDue, confirmed: code(confirmed), status: after.status, newCard: after.card !== null && after.card.id !== card.id, charged: paidBy(who.id, mark), ahead: Date.parse(after.currentPeriodEnd) > h.clock.now() }), said(confirmed)).toBe(
      JSON.stringify({ pastDue: 'past-due', confirmed: 'ok', status: 'active', newCard: true, charged: [2700], ahead: true }),
    );
  });
});

describe("a product's picture, collection, tax code and search-engine fields", () => {
  const apron = { imageUrl: 'https://media.example.com/acme/linen-apron.jpg', collection: 'Kitchen', taxCode: 'txcd_99999999', seo: { title: 'Linen apron | Harbour Kitchen', description: 'A heavy linen apron with a split leg.', handle: 'Linen-Apron' } };
  const seen = (p: Details) => [p.imageUrl, p.collection, p.taxCode, p.seo.title, p.seo.description, p.seo.handle];

  it("regression: are kept as given (the handle in lower case), answered by get, changed one at a time with the others kept, and cleared by null; a handle with spaces, a picture that is no address and Birch's product from Acme are refused", async () => {
    const tag = unique().toLowerCase();
    const made = ok<Details>(await owner().call('payments.products.create', { name: 'Linen apron', prices: [{ amount: usd(38) }], ...apron, seo: { ...apron.seo, handle: `Linen-Apron-${tag}` } }), 'adding the product');
    const got = ok<Details>(await owner().call('payments.products.get', { id: made.id }), 'reading it');
    const one = ok<Details>(await mcp().call('payments.products.update', { id: made.id, collection: null, seo: { title: 'Linen apron, hand finished' } }), 'clearing the collection and changing the title over MCP');
    const named = ok<Details>(await owner().call('payments.products.update', { id: made.id, name: 'Linen chef apron' }), 'renaming it');
    const theirs = await plan(h, [{ amount: usd(12) }], 'Birch', 'Birch whisk');
    const bad = [
      await owner().call('payments.products.update', { id: made.id, seo: { handle: 'linen apron!' } }),
      await owner().call('payments.products.update', { id: made.id, imageUrl: 'not an address' }),
      await owner().call('payments.products.create', { name: 'Tea towel', prices: [{ amount: usd(9) }], seo: { handle: '-tea-towel' } }),
    ];
    const foreign = await owner().call('payments.products.update', { id: theirs.id, collection: 'Taken over', seo: { handle: 'taken-over' } });
    const birch = ok<Details>(await owner('Birch').call('payments.products.get', { id: theirs.id }), "reading Birch's product");
    const end = ok<Details>(await owner().call('payments.products.get', { id: made.id }), 'reading it again');
    expect(JSON.stringify({ made: seen(made), same: JSON.stringify(seen(got)) === JSON.stringify(seen(made)), one: seen(one), named: seen(named), bad: bad.map(code), foreign: code(foreign), birch: seen(birch), end: JSON.stringify(seen(end)) === JSON.stringify(seen(named)) }), [...bad, foreign].map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({
        made: [apron.imageUrl, 'Kitchen', 'txcd_99999999', apron.seo.title, apron.seo.description, `linen-apron-${tag}`],
        same: true,
        one: [apron.imageUrl, null, 'txcd_99999999', 'Linen apron, hand finished', apron.seo.description, `linen-apron-${tag}`],
        named: [apron.imageUrl, null, 'txcd_99999999', 'Linen apron, hand finished', apron.seo.description, `linen-apron-${tag}`],
        bad: ['invalid_input', 'invalid_input', 'invalid_input'],
        foreign: 'not_found',
        birch: [null, null, null, null, null, null],
        end: true,
      }),
    );
  });

  it("regression: an export carries the collection, tax code and search-engine fields but never the picture, and a copy made from it in Birch has them and no picture", async () => {
    const tag = unique().toLowerCase();
    const made = ok<Details>(await owner().call('payments.products.create', { name: 'Oak chopping board', prices: [{ amount: usd(54) }], ...apron, collection: 'Boards', seo: { title: 'Oak chopping board', description: 'End-grain oak, oiled.', handle: `oak-board-${tag}` } }), 'adding the product');
    const exported = ok<{ definition: Record<string, unknown> & { collection: string | null; taxCode: string | null; seo: Details['seo'] } }>(await cli().call('payments.products.export', { id: made.id }), 'exporting it over the CLI');
    const inBirch = ok<Details>(await owner('Birch').call('payments.products.copy', { definition: exported.definition }), 'copying it into Birch');
    expect(JSON.stringify({ picture: 'imageUrl' in exported.definition, exported: [exported.definition.collection, exported.definition.taxCode, exported.definition.seo], inBirch: seen(inBirch), price: inBirch.prices.map((p) => cents(p.amount)), original: seen(ok<Details>(await owner().call('payments.products.get', { id: made.id }), 'reading the original'))[0] })).toBe(
      JSON.stringify({
        picture: false,
        exported: ['Boards', 'txcd_99999999', { title: 'Oak chopping board', description: 'End-grain oak, oiled.', handle: `oak-board-${tag}` }],
        inBirch: [null, 'Boards', 'txcd_99999999', 'Oak chopping board', 'End-grain oak, oiled.', `oak-board-${tag}`],
        price: [5400],
        original: apron.imageUrl,
      }),
    );
  });

  it("regression: a definition applied to a product (copy with into) that names no collection, tax code or search-engine fields leaves the product's own as they were", async () => {
    const tag = unique().toLowerCase();
    const made = ok<Details>(await owner().call('payments.products.create', { name: 'Walnut salad servers', prices: [{ amount: usd(29) }], ...apron, collection: 'Serving', seo: { title: 'Walnut salad servers', description: 'A pair, hand carved.', handle: `walnut-servers-${tag}` } }), 'adding the product');
    const applied = await owner().call('payments.products.copy', { into: made.id, definition: { name: 'Walnut salad servers', prices: [{ key: 'price-0', amount: usd(31) }] }, parts: { 'price-0': made.prices[0]?.id } });
    const after = ok<Details>(await owner().call('payments.products.get', { id: made.id }), 'reading it');
    expect(JSON.stringify({ applied: code(applied), after: seen(after), price: after.prices.map((p) => cents(p.amount)) }), said(applied)).toBe(
      JSON.stringify({ applied: 'ok', after: [apron.imageUrl, 'Serving', 'txcd_99999999', 'Walnut salad servers', 'A pair, hand carved.', `walnut-servers-${tag}`], price: [3100] }),
    );
  });

  it("regression: a handle one product's page address ends with is not given to a second product of the Sub-account, by create, update or a copy", async () => {
    const tag = unique().toLowerCase();
    const handle = `beeswax-wrap-${tag}`;
    const first = ok<Details>(await owner().call('payments.products.create', { name: 'Beeswax wrap', prices: [{ amount: usd(14) }], seo: { handle } }), 'adding the first');
    const second = await owner().call('payments.products.create', { name: 'Beeswax wrap, large', prices: [{ amount: usd(19) }], seo: { handle } });
    const other = ok<Details>(await owner().call('payments.products.create', { name: 'Beeswax bar', prices: [{ amount: usd(6) }] }), 'adding another');
    const moved = await owner().call('payments.products.update', { id: other.id, seo: { handle } });
    const copy = await owner().call('payments.products.copy', { id: first.id });
    const all = ok<{ products: Details[] }>(await owner().call('payments.products.list', { limit: 200 }), 'listing').products.filter((p) => p.seo.handle === handle).length;
    expect(JSON.stringify({ second: code(second), moved: code(moved), copyHandle: copy.ok ? (copy.data as Details).seo.handle === handle : code(copy), sharing: all }), [second, moved, copy].map(said).join(' | ').slice(0, 900)).toBe(
      JSON.stringify({ second: 'invalid_input', moved: 'invalid_input', copyHandle: false, sharing: 1 }),
    );
  });
});
