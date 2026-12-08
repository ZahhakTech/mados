// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { code, ok, rest, said, usd, type Invoice, type Money } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, emailsTo, everyMonth, person, plan, readSub, saveCard, transactionsOf, type Person, type Sub } from './attack-payments-lifecycle.ts';

const APRIL_1 = Date.UTC(2027, 3, 1, 12);

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle({ now: () => APRIL_1 });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
interface Changed {
  subscription: Sub;
  proration: Invoice | null;
}
const change = (id: string, input: Record<string, unknown>) => owner().call('payments.subscriptions.update', { id, ...input });
const dollars = (m: Money | undefined) => (m === undefined ? null : m.amountMicros / 1e6);

const taxOn = async (productId: string, rateBps: number) => ok(await owner().call('payments.taxes.create', { label: 'Sales tax', rateBps, productIds: [productId] }), 'adding the tax');

async function subscriber(first: string, last: string, prices: number[], extra: Record<string, unknown> = {}, taxBps?: number) {
  const who: Person = await person(h, first, last);
  const card = await saveCard(h, who.id);
  const p = await plan(h, prices.map((d) => everyMonth(usd(d))));
  if (taxBps !== undefined) await taxOn(p.id, taxBps);
  const priceIds = prices.map((d) => p.prices.find((x) => x.amount.amountMicros === d * 1e6)?.id ?? '');
  const out = ok<{ subscription: Sub }>(await owner().call('payments.subscriptions.create', { contactId: who.id, priceId: priceIds[0], paymentMethodId: card.id, ...extra }), `starting ${first}'s subscription`);
  return { who, sub: out.subscription, priceIds, product: p };
}
const end = (id: string) => owner().call('payments.subscriptions.cancel', { id, at: 'now' });
const paidOf = async (who: Person, subId: string) => (await transactionsOf(h, who.id)).filter((t) => t.kind === 'payment' && t.status === 'succeeded' && t.subscriptionId === subId).map((t) => t.amount.amountMicros / 1e6);

describe('a change up at once', () => {
  it('the clock stands still: a monthly period started at noon on 1 April ends at noon on 1 May, 30 days on', async () => {
    const { sub } = await subscriber('Agnieszka', 'Thorvaldsen', [20]);
    expect({ now: new Date(h.clock.now()).toISOString(), end: sub.currentPeriodEnd.slice(0, 19) }).toEqual({ now: new Date(h.clock.now()).toISOString(), end: '2027-05-01T12:00:00' });
    await end(sub.id);
  });

  it('regression: 8 days into a 30-day period, from 60 to 150 USD a month, owes 22 thirtieths of the 90 USD difference: 66.00 USD exactly', async () => {
    const { sub, priceIds } = await subscriber('Leontyne', 'Fitzwilliam', [60, 150]);
    const started = h.clock.now();
    await h.clock.advance(8 * DAY);
    const out = ok<Changed>(await change(sub.id, { priceId: priceIds[1] }), 'changing up');
    const left = Date.parse(sub.currentPeriodEnd) - h.clock.now();
    const length = Date.parse(sub.currentPeriodEnd) - started;
    expect({ left: left / DAY, length: length / DAY, owed: dollars(out.proration?.total) }).toEqual({ left: 22, length: 30, owed: 66 });
    await end(sub.id);
  });

  it('regression: 9 days into a 30-day period, three seats more at 15 USD each owe 21 thirtieths of 45 USD: 31.50 USD exactly', async () => {
    const { sub } = await subscriber('Thaddeus', 'Okonkwo', [15]);
    await h.clock.advance(9 * DAY);
    const out = ok<Changed>(await change(sub.id, { quantity: 4 }), 'adding three seats');
    expect(dollars(out.proration?.total)).toBe(31.5);
    await end(sub.id);
  });

  it('regression: half way, from 100 to 200 USD with 20% off for ever and a 10% tax on top: 40.00 USD of difference, 4.00 USD of tax, 44.00 USD in all', async () => {
    ok(await owner().call('payments.coupons.create', { code: 'LOYAL20', percentOffBps: 2000, duration: 'forever' }), 'adding the coupon');
    const { sub, priceIds } = await subscriber('Guinevere', 'Abdullahi', [100, 200], { couponCode: 'LOYAL20' }, 1000);
    await h.clock.advance(Math.round((Date.parse(sub.currentPeriodEnd) - h.clock.now()) / 2));
    const out = ok<Changed>(await change(sub.id, { priceId: priceIds[1] }), 'changing up');
    const sums = out.proration as (Invoice & { subtotal: Money; tax: Money }) | null;
    expect({ subtotal: dollars(sums?.subtotal), tax: dollars(sums?.tax), total: dollars(sums?.total) }).toEqual({ subtotal: 40, tax: 4, total: 44 });
    await end(sub.id);
  });

  it('regression: asks someone to pay the difference: the saved card is charged it, or the Contact is emailed its pay link', async () => {
    const { who, sub, priceIds } = await subscriber('Cornelius', 'Vandermeer', [40, 100]);
    await h.clock.advance(10 * DAY);
    const mark = h.fakes.email.sent.length;
    const charged = chargesOf(h, who.id).length;
    const out = ok<Changed>(await change(sub.id, { priceId: priceIds[1] }), 'changing up');
    expect(out.proration).not.toBeNull();
    for (let i = 0; i < 8; i++) {
      await h.engine?.settle();
      await h.dispatch?.settle();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const token = new URL(out.proration?.payUrl ?? 'https://x/none').pathname.split('/').at(-1) ?? 'none';
    const emailed = emailsTo(h, who.email, mark).some((m) => `${m.text ?? ''}${m.html ?? ''}`.includes(token));
    const cardCharged = chargesOf(h, who.id).length - charged;
    expect({ askedToPay: emailed || cardCharged === 1 }, `emailed its link: ${emailed}, charges of her card: ${cardCharged}, invoice ${out.proration?.status}`).toEqual({ askedToPay: true });
    await end(sub.id);
  });

  it('regression: up, down and up again inside one period costs the difference once: with the renewal after it, 140 USD in all, never 170', async () => {
    const { who, sub, priceIds } = await subscriber('Seraphina', 'Blackwood', [50, 110]);
    await h.clock.advance(Math.round((Date.parse(sub.currentPeriodEnd) - h.clock.now()) / 2));
    const first = ok<Changed>(await change(sub.id, { priceId: priceIds[1] }), 'up');
    const down = ok<Changed>(await change(sub.id, { priceId: priceIds[0] }), 'down');
    const second = ok<Changed>(await change(sub.id, { priceId: priceIds[1] }), 'up again');
    const asked = [first, down, second].reduce((sum, x) => sum + (dollars(x.proration?.total) ?? 0), 0);
    const before = chargesOf(h, who.id).length;
    await h.clock.advance(Date.parse(sub.currentPeriodEnd) - h.clock.now() + HOUR);
    const renewal = chargesOf(h, who.id).slice(before).reduce((sum, x) => sum + x.amountMicros / 1e6, 0);
    expect(JSON.stringify({ first: dollars(first.proration?.total), inAll: asked + renewal })).toBe(JSON.stringify({ first: 30, inAll: 140 }));
    await end(sub.id);
  });

  it('regression: to a dearer price in another currency is refused, or charges its difference: it never moves a 30 USD subscription to 300 EUR a month with nothing said or owed', async () => {
    const who = await person(h, 'Maximilian', 'Oyelowo');
    const card = await saveCard(h, who.id);
    const p = await plan(h, [everyMonth(usd(30)), everyMonth({ amountMicros: 300_000_000, currency: 'EUR' })]);
    const usdPrice = p.prices.find((x) => x.amount.currency === 'USD')?.id;
    const eurPrice = p.prices.find((x) => x.amount.currency === 'EUR')?.id;
    const sub = ok<{ subscription: Sub }>(await owner().call('payments.subscriptions.create', { contactId: who.id, priceId: usdPrice, paymentMethodId: card.id }), 'starting').subscription;
    await h.clock.advance(5 * DAY);
    const out = await change(sub.id, { priceId: eurPrice });
    const after = await readSub(h, sub.id);
    const silent = out.ok && (out.data as Changed).proration === null && after.priceId === eurPrice;
    expect({ silentSwitch: silent }, said(out)).toEqual({ silentSwitch: false });
    await end(sub.id);
  });
});

describe('a change down at once', () => {
  it('regression: from 120 to 45 USD charges and refunds nothing now, and the next renewal is 45 USD, once', async () => {
    const { who, sub, priceIds } = await subscriber('Henrietta', 'Mwangi', [120, 45]);
    await h.clock.advance(12 * DAY);
    const refunds = h.fakes.payments.refunds.length;
    const out = ok<Changed>(await change(sub.id, { priceId: priceIds[1] }), 'changing down');
    expect({ proration: out.proration, refunded: h.fakes.payments.refunds.length - refunds }).toEqual({ proration: null, refunded: 0 });
    await h.clock.advance(Date.parse(sub.currentPeriodEnd) - h.clock.now() + HOUR);
    expect(await paidOf(who, sub.id)).toEqual(expect.arrayContaining([120, 45]));
    expect((await paidOf(who, sub.id)).length).toBe(2);
    await end(sub.id);
  });
});

describe("a switch at the period's end", () => {
  it('regression: charges nothing when asked, shows as scheduled, and the renewal charges the new price with its tax once; then nothing is scheduled', async () => {
    const { who, sub, priceIds } = await subscriber('Bartholomea', 'Castellane', [80, 30], {}, 1000);
    await h.clock.advance(3 * DAY);
    const charged = chargesOf(h, who.id).length;
    const out = ok<Changed>(await change(sub.id, { priceId: priceIds[1], at: 'period-end' }), 'switching at the period end');
    expect({ proration: out.proration, scheduled: out.subscription.scheduledChange?.priceId, priceNow: out.subscription.priceId, charged: chargesOf(h, who.id).length - charged }).toEqual({ proration: null, scheduled: priceIds[1], priceNow: priceIds[0], charged: 0 });
    await h.clock.advance(Date.parse(sub.currentPeriodEnd) - h.clock.now() + HOUR);
    const after = await readSub(h, sub.id);
    expect({ charges: chargesOf(h, who.id).slice(charged).map((c) => c.amountMicros / 1e6), price: after.priceId, scheduled: after.scheduledChange }).toEqual({ charges: [33], price: priceIds[1], scheduled: null });
    await end(sub.id);
  });

  it("regression: meets a cancel at the period's end: the subscription ends there and the new price is never charged", async () => {
    const { who, sub, priceIds } = await subscriber('Wolfgang', 'Adebayo', [70, 95]);
    ok(await change(sub.id, { priceId: priceIds[1], at: 'period-end' }), 'switching at the period end');
    const cancelled = await owner().call('payments.subscriptions.cancel', { id: sub.id, at: 'period-end' });
    expect(cancelled.ok, said(cancelled)).toBe(true);
    const charged = chargesOf(h, who.id).length;
    await h.clock.advance(Date.parse(sub.currentPeriodEnd) - h.clock.now() + HOUR);
    expect({ status: (await readSub(h, sub.id)).status, charged: chargesOf(h, who.id).length - charged }).toEqual({ status: 'cancelled', charged: 0 });
  });

  it('to a yearly price: the renewal charges a year at once, 240 USD and its 10% tax, and the next period ends a year on', async () => {
    const who = await person(h, 'Clementine', 'Rutherford');
    const card = await saveCard(h, who.id);
    const p = await plan(h, [everyMonth(usd(25)), { amount: usd(240), recurring: { interval: 'year', every: 1 } }]);
    await taxOn(p.id, 1000);
    const month = p.prices.find((x) => x.recurring?.interval === 'month')?.id;
    const year = p.prices.find((x) => x.recurring?.interval === 'year')?.id;
    const sub = ok<{ subscription: Sub }>(await owner().call('payments.subscriptions.create', { contactId: who.id, priceId: month, paymentMethodId: card.id }), 'starting').subscription;
    ok(await change(sub.id, { priceId: year, at: 'period-end' }), 'switching to yearly at the period end');
    const charged = chargesOf(h, who.id).length;
    const firstEnd = Date.parse(sub.currentPeriodEnd);
    await h.clock.advance(firstEnd - h.clock.now() + HOUR);
    const after = await readSub(h, sub.id);
    const days = Math.round((Date.parse(after.currentPeriodEnd) - firstEnd) / DAY);
    expect({ charges: chargesOf(h, who.id).slice(charged).map((c) => c.amountMicros / 1e6), days: days === 365 || days === 366 }).toEqual({ charges: [264], days: true });
    await end(sub.id);
  });

  it('regression: asked for a subscription already cancelled is refused', async () => {
    const { sub, priceIds } = await subscriber('Ignatius', 'Solberg', [35, 50]);
    await end(sub.id);
    const late = await change(sub.id, { priceId: priceIds[1], at: 'period-end' });
    expect(code(late), said(late)).toBe('invalid_input');
  });
});
