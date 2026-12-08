// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, code, complete, monthly, ok, rest, said, tokenOf, usd, visitor, type Checkout, type Money, type Payment } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, everyMonth, passPeriodEnd, person, plan, readSub, subscribe, type Sub } from './attack-payments-lifecycle.ts';

interface Coupon {
  id: string;
  code: string;
  redemptions: number;
  active: boolean;
}
interface SubRead extends Sub {
  startsAt: string | null;
  unitAmount: Money | null;
  card: { id: string } | null;
  nextCharge: { at: string; listed: Money; tax: Money; total: Money } | null;
  payments: Payment[];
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
const iso = (at: number) => new Date(at).toISOString().slice(0, 10);
const day = (offset: number) => iso(h.clock.now() + offset * DAY);
const at = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString();
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const unique = () => randomUUID().slice(0, 6).toUpperCase();
const couponNow = async (id: string, subAccount = 'Acme') => ok<{ coupons: Coupon[] }>(await owner(subAccount).call('payments.coupons.list', { limit: 200 }), 'listing coupons').coupons.find((c) => c.id === id) as Coupon;
const getSub = async (id: string, by = owner()) => ok<SubRead>(await by.call('payments.subscriptions.get', { id }), 'reading the subscription');
const paidBy = (contactId: string, since = 0) => chargesOf(h, contactId).slice(since).map((c) => c.amountMicros / 10_000);
const settle = async () => {
  await h.engine?.settle();
  await h.clock.advance(2 * 60_000);
};
async function buy(priceId: string, couponCode: string, email: string): Promise<string> {
  const started = await visitor(h).call('payments.checkouts.create', { items: [{ priceId }], customer: { email }, couponCode });
  if (!started.ok) return 'refused';
  const made = started.data as Checkout;
  const done = await complete(h, made.id);
  return done.ok ? `paid ${cents(made.total)}` : 'refused';
}
function a31st(): { on: string; next: string; afterNext: string } {
  const now = new Date(h.clock.now());
  for (let m = 0; m < 14; m++) {
    const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + m, 31));
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + m + 2, 0));
    const afterNext = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + m + 2, 31));
    if (first.getUTCDate() !== 31 || next.getUTCDate() === 31 || afterNext.getUTCDate() !== 31 || first.getTime() < h.clock.now() + 2 * DAY) continue;
    return { on: iso(first.getTime()), next: iso(next.getTime()), afterNext: iso(afterNext.getTime()) };
  }
  throw new Error('no 31st before a shorter month in the next 14');
}

describe("a coupon's limit per customer and its dates, changed after it was used", () => {
  it('regression: once per customer holds for the same email in any case and lets another customer in; raised to two it lets her in once more, cleared it lets her in again; a start to come and an end gone by turn the code down, cleared they let it in, and an end before its start is refused', async () => {
    const tag = unique();
    const kit = await plan(h, [{ amount: usd(60) }], 'Acme', 'Enamel teapot');
    const priceId = kit.prices[0]?.id ?? '';
    const coupon = ok<Coupon>(await owner().call('payments.coupons.create', { code: `TEATIME${tag}`, percentOffBps: 1000, perCustomer: 1 }), 'adding the coupon');
    const hers = `philomena.ashby.${tag.toLowerCase()}@example.com`;
    const his = `ambrose.kettering.${tag.toLowerCase()}@example.com`;
    const once = [await buy(priceId, coupon.code, hers), await buy(priceId, coupon.code, hers), await buy(priceId, coupon.code, hers.toUpperCase()), await buy(priceId, coupon.code, his)];
    const raised = await mcp().call('payments.coupons.update', { id: coupon.id, perCustomer: 2 });
    const twice = [await buy(priceId, coupon.code, hers), await buy(priceId, coupon.code, hers)];
    const cleared = await owner().call('payments.coupons.update', { id: coupon.id, perCustomer: null });
    const free = await buy(priceId, coupon.code, hers);
    const later = await owner().call('payments.coupons.update', { id: coupon.id, startsAt: at(2) });
    const beforeStart = await buy(priceId, coupon.code, his);
    const ended = await owner().call('payments.coupons.update', { id: coupon.id, startsAt: null, endsAt: at(-1) });
    const afterEnd = await buy(priceId, coupon.code, his);
    const backwards = await owner().call('payments.coupons.update', { id: coupon.id, startsAt: at(5), endsAt: at(3) });
    const open = await owner().call('payments.coupons.update', { id: coupon.id, endsAt: null });
    const again = await buy(priceId, coupon.code, his);
    expect(
      JSON.stringify({ once, raised: code(raised), twice, cleared: code(cleared), free, later: code(later), beforeStart, ended: code(ended), afterEnd, backwards: code(backwards), open: code(open), again, used: (await couponNow(coupon.id)).redemptions }),
      [raised, cleared, later, ended, backwards, open].map(said).join(' | ').slice(0, 1400),
    ).toBe(
      JSON.stringify({ once: ['paid 5400', 'refused', 'refused', 'paid 5400'], raised: 'ok', twice: ['paid 5400', 'refused'], cleared: 'ok', free: 'paid 5400', later: 'ok', beforeStart: 'refused', ended: 'ok', afterEnd: 'refused', backwards: 'invalid_input', open: 'ok', again: 'paid 5400', used: 5 }),
    );
  });

  it("regression: Birch's coupon takes nothing off at Acme's checkout and is not counted, though it comes off Birch's own price; and a coupon for Birch's product is not made in Acme", async () => {
    const tag = unique();
    const kit = await plan(h, [{ amount: usd(80) }], 'Acme', 'Cast iron skillet');
    const theirs = await plan(h, [{ amount: usd(40) }], 'Birch', 'Birch ladle');
    const birch = ok<Coupon>(await owner('Birch').call('payments.coupons.create', { code: `LOYLY${tag}`, percentOffBps: 5000 }), "adding Birch's coupon");
    const atAcme = await buy(kit.prices[0]?.id ?? '', birch.code, `ingrid.solberg.${tag.toLowerCase()}@example.com`);
    const staff = await owner().call('payments.checkouts.create', { items: [{ priceId: kit.prices[0]?.id }], customer: { email: `ingrid.solberg.${tag.toLowerCase()}@example.com` }, couponCode: birch.code });
    const atBirch = await visitor(h).call('payments.checkouts.create', { items: [{ priceId: theirs.prices[0]?.id }], customer: { email: `aino.virtanen.${tag.toLowerCase()}@example.com` }, couponCode: birch.code });
    const forTheirs = await owner().call('payments.coupons.create', { code: `LADLE${tag}`, percentOffBps: 1000, productIds: [theirs.id] });
    expect(JSON.stringify({ atAcme, staff: staff.ok, atBirch: atBirch.ok ? cents((atBirch.data as Checkout).discount) : code(atBirch), forTheirs: forTheirs.ok, used: (await couponNow(birch.id, 'Birch')).redemptions }), [staff, atBirch, forTheirs].map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ atAcme: 'refused', staff: false, atBirch: 2000, forTheirs: false, used: 0 }),
    );
  });
});

describe("a bill start date on a month's last day", () => {
  it("regression: on a 31st takes the first charge that day, the second on the next month's last day and the third on the 31st after it, each once", async () => {
    const who = await person(h, 'Evangeline', 'Castellan');
    const days = a31st();
    const { subscription, payment } = await subscribe(h, who, 45, { startsOn: days.on });
    await h.clock.advance(Date.parse(`${days.on}T00:00:00Z`) - h.clock.now() - HOUR);
    const dayBefore = paidBy(who.id);
    await h.clock.advance(2 * HOUR);
    await settle();
    const first = await getSub(subscription.id);
    const onTheDay = paidBy(who.id);
    await passPeriodEnd(h, subscription.id);
    await settle();
    const second = await getSub(subscription.id);
    const afterSecond = paidBy(who.id);
    await passPeriodEnd(h, subscription.id);
    await settle();
    expect(JSON.stringify({ atStart: payment, dayBefore, onTheDay, firstEnds: first.currentPeriodEnd.slice(0, 10), afterSecond, secondEnds: second.currentPeriodEnd.slice(0, 10), inAll: paidBy(who.id) }), `from ${days.on}`).toBe(
      JSON.stringify({ atStart: null, dayBefore: [], onTheDay: [4500], firstEnds: days.next, afterSecond: [4500, 4500], secondEnds: days.afterNext, inAll: [4500, 4500, 4500] }),
    );
  });

  it('regression: with a coupon of half off that lasts two cycles: it comes off the first charge on that day and the two renewals after it, as it does for a subscription that starts now, and the fourth charge is the full price', async () => {
    const tag = unique();
    const coupon = ok<Coupon>(await owner().call('payments.coupons.create', { code: `SEASON${tag}`, percentOffBps: 5000, duration: 'repeating', cycles: 2 }), 'a coupon for two cycles');
    const later = await person(h, 'Florentina', 'Abernathy');
    const now = await person(h, 'Horatio', 'Penhaligon');
    const a = await subscribe(h, later, 50, { startsOn: day(5), couponCode: coupon.code });
    const b = await subscribe(h, now, 50, { couponCode: coupon.code });
    const promised = cents((await getSub(a.subscription.id)).nextCharge?.total);
    await h.clock.advance(5 * DAY + HOUR);
    await settle();
    for (let n = 0; n < 3; n++) {
      await passPeriodEnd(h, b.subscription.id);
      await settle();
      await passPeriodEnd(h, a.subscription.id);
      await settle();
    }
    expect(JSON.stringify({ promised, later: paidBy(later.id), now: paidBy(now.id), used: (await couponNow(coupon.id)).redemptions })).toBe(JSON.stringify({ promised: 2500, later: [2500, 2500, 2500, 5000], now: [2500, 2500, 2500, 5000], used: 2 }));
  });

  it('regression: with its price changed before the day: nothing is charged for the change and no invoice is made, the next charge reads the new price, and the day takes the new price once; a change back at the period end is refused or kept and charges nothing either', async () => {
    const who = await person(h, 'Seraphina', 'Oakhurst');
    const { subscription, product } = await subscribe(h, who, 45, { startsOn: day(10) });
    const dearer = await plan(h, [everyMonth(usd(60))], 'Acme', 'Orchard box, large');
    const changed = await mcp().call('payments.subscriptions.update', { id: subscription.id, priceId: monthly(dearer).id });
    const proration = changed.ok ? (changed.data as { proration: unknown }).proration : 'refused';
    const before = await getSub(subscription.id);
    const atEnd = await owner().call('payments.subscriptions.update', { id: subscription.id, priceId: monthly(product).id, at: 'period-end' });
    const scheduled = (await readSub(h, subscription.id)).scheduledChange;
    if (scheduled !== null) ok(await owner().call('payments.subscriptions.update', { id: subscription.id, priceId: monthly(dearer).id, at: 'period-end' }), 'calling the switch off');
    const invoices = ok<{ invoices: { contactId: string }[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.filter((i) => i.contactId === who.id).length;
    await h.clock.advance(9 * DAY);
    const dayBefore = paidBy(who.id);
    await h.clock.advance(DAY + HOUR);
    await settle();
    const after = await getSub(subscription.id);
    expect(
      JSON.stringify({ changed: code(changed), proration, next: [cents(before.unitAmount), cents(before.nextCharge?.total), before.nextCharge?.at === before.startsAt], atEnd: atEnd.ok ? 'ok' : code(atEnd), invoices, dayBefore, onTheDay: paidBy(who.id), price: after.priceId === monthly(dearer).id, status: after.status }),
      [changed, atEnd].map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ changed: 'ok', proration: null, next: [6000, 6000, true], atEnd: 'ok', invoices: 0, dayBefore: [], onTheDay: [6000], price: true, status: 'active' }));
  });
});

describe('a card link for a subscription and the card it had before', () => {
  it("regression: once the new card is the subscription's, the old one is removed and the next renewal is still paid, once; a subscription whose only card is removed with no new one is not charged at its renewal", async () => {
    const who = await person(h, 'Wilhelmina', 'Stanhope');
    const other = await person(h, 'Benedict', 'Arkwright');
    const a = await subscribe(h, who, 22);
    const control = await subscribe(h, other, 22);
    const link = ok<{ url: string }>(await owner().call('payments.card-links.create', { contactId: who.id, subscriptionId: a.subscription.id }), 'the link for her subscription');
    const confirmed = await visitor(h).call('payments.card-links.confirm', { token: tokenOf(link.url), card: 'tok_fake_visa' }, { operationId: randomUUID() });
    await settle();
    const linked = await getSub(a.subscription.id);
    const removedOld = await owner().call('payments.cards.remove', { id: a.card.id });
    const removedOnly = await owner().call('payments.cards.remove', { id: control.card.id });
    const marks = [chargesOf(h, who.id).length, chargesOf(h, other.id).length];
    await passPeriodEnd(h, a.subscription.id);
    await settle();
    await passPeriodEnd(h, control.subscription.id).catch(() => undefined);
    await settle();
    const renewed = await getSub(a.subscription.id);
    const left = await readSub(h, control.subscription.id);
    expect(
      JSON.stringify({ confirmed: code(confirmed), newCard: linked.card !== null && linked.card.id !== a.card.id, removedOld: code(removedOld), removedOnly: code(removedOnly), hers: paidBy(who.id, marks[0]), hersStatus: renewed.status, cardKept: renewed.card?.id === linked.card?.id, his: paidBy(other.id, marks[1]), hisActive: left.status === 'active' }),
      [confirmed, removedOld, removedOnly].map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ confirmed: 'ok', newCard: true, removedOld: 'ok', removedOnly: 'ok', hers: [2200], hersStatus: 'active', cardKept: true, his: [], hisActive: false }));
  });
});

describe('a copy of a product by its id', () => {
  it('regression: carries its collection, tax code and search-engine title and description, its prices and a name of its own, over REST and the CLI; the original stays as it was, and undoing the copy takes it away', async () => {
    const tag = unique().toLowerCase();
    const details = { collection: 'Tableware', taxCode: 'txcd_99999999', seo: { title: 'Stoneware jug | Harbour Kitchen', description: 'A one litre jug, salt glazed.', handle: `stoneware-jug-${tag}` } };
    const seen = (p: Details) => [p.collection, p.taxCode, p.seo.title, p.seo.description];
    const made = ok<Details>(await owner().call('payments.products.create', { name: 'Stoneware jug', prices: [{ amount: usd(42) }, everyMonth(usd(12))], imageUrl: 'https://media.example.com/acme/stoneware-jug.jpg', ...details }), 'adding the product');
    const copied = await owner().call('payments.products.copy', { id: made.id, name: 'Stoneware jug, seconds' });
    const copy = ok<Details>(copied, 'copying it by its id');
    const overCli = ok<Details>(await cli().call('payments.products.copy', { id: made.id }), 'copying it again over the CLI');
    const got = ok<Details>(await owner().call('payments.products.get', { id: copy.id }), 'reading the copy');
    const original = ok<Details>(await owner().call('payments.products.get', { id: made.id }), 'reading the original');
    const undone = await owner().call('activity-log.undo', { entryId: copied.ok ? (copied.operation?.entryId ?? '') : '' });
    const gone = await owner().call('payments.products.get', { id: copy.id });
    const birch = await owner('Birch').call('payments.products.copy', { id: made.id });
    expect(
      JSON.stringify({ another: copy.id !== made.id, name: got.name, details: seen(got), overCli: seen(overCli), prices: got.prices.map((p) => cents(p.amount)).sort(), ownPrices: got.prices.every((p) => !made.prices.some((m) => m.id === p.id)), original: [original.name, ...seen(original), original.seo.handle, original.imageUrl !== null], undone: code(undone), gone: code(gone), birch: code(birch) }),
      [undone, gone, birch].map(said).join(' | ').slice(0, 1200),
    ).toBe(
      JSON.stringify({ another: true, name: 'Stoneware jug, seconds', details: ['Tableware', 'txcd_99999999', details.seo.title, details.seo.description], overCli: ['Tableware', 'txcd_99999999', details.seo.title, details.seo.description], prices: [1200, 4200], ownPrices: true, original: ['Stoneware jug', 'Tableware', 'txcd_99999999', details.seo.title, details.seo.description, details.seo.handle, true], undone: 'ok', gone: 'not_found', birch: 'not_found' }),
    );
  });
});

describe("a product's handle, which is one product's in its Sub-account", () => {
  it("regression: is refused for a second product in any case, on create and on a change, while the product in the trash still holds it; a product keeps its own on a change, a copy takes none, Birch may use the same one, two products made at once with one handle leave one, and a handle cleared is free again", async () => {
    const tag = unique().toLowerCase();
    const handle = `copper-saute-pan-${tag}`;
    const milk = `copper-milk-pan-${tag}`;
    const make = (name: string, seo: Record<string, unknown> | undefined, subAccount = 'Acme') => owner(subAccount).call('payments.products.create', { name, prices: [{ amount: usd(88) }], ...(seo === undefined ? {} : { seo }) });
    const first = ok<Details>(await make('Copper saute pan', { handle }), 'adding the first');
    const upper = await make('Copper saute pan, lidded', { handle: handle.toUpperCase() });
    const other = ok<Details>(await make('Copper stockpot', undefined), 'adding another');
    const moved = await mcp().call('payments.products.update', { id: other.id, seo: { handle } });
    const same = await owner().call('payments.products.update', { id: first.id, seo: { handle, title: 'Copper saute pan, 24 cm' } });
    const copy = await owner().call('payments.products.copy', { id: first.id });
    const birch = await make('Birch saute pan', { handle }, 'Birch');
    ok(await owner().call('payments.products.delete', { id: first.id }), 'moving the first to the trash');
    const whileTrashed = await make('Copper saute pan, second run', { handle });
    const raced = await Promise.all([make('Copper milk pan', { handle: milk }), make('Copper milk pan, small', { handle: milk })]);
    const winner = raced.find((o) => o.ok);
    const cleared = await owner().call('payments.products.update', { id: winner?.ok ? (winner.data as Details).id : '', seo: { handle: null } });
    const freed = await make('Copper milk pan, new', { handle: milk });
    const sharing = ok<{ products: Details[] }>(await owner().call('payments.products.list', { query: 'Copper', limit: 200 }), 'listing').products.filter((p) => p.seo.handle === handle || p.seo.handle === milk).length;
    expect(
      JSON.stringify({ upper: code(upper), named: upper.ok ? '' : (upper.error.fields?.[0]?.path ?? ''), moved: code(moved), same: code(same), copy: copy.ok ? (copy.data as Details).seo.handle : code(copy), birch: code(birch), whileTrashed: code(whileTrashed), raced: raced.filter((o) => o.ok).length, internal: raced.some((o) => code(o) === 'internal'), cleared: code(cleared), freed: code(freed), sharing }),
      [upper, moved, same, copy, birch, whileTrashed, ...raced, cleared, freed].map(said).join(' | ').slice(0, 1600),
    ).toBe(JSON.stringify({ upper: 'invalid_input', named: 'seo.handle', moved: 'invalid_input', same: 'ok', copy: null, birch: 'ok', whileTrashed: 'invalid_input', raced: 1, internal: false, cleared: 'ok', freed: 'ok', sharing: 1 }));
  });
});
