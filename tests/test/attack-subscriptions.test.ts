// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { CARD, OWNER, code, contact, monthly, ok, payAccount, product, rest, said, usd, visitor } from './attack-payments.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Sub { id: string; status: string; currentPeriodEnd: string; cancelAtPeriodEnd: boolean }

async function coupon(spec: Record<string, unknown>): Promise<string> {
  const name = `C${randomUUID().slice(0, 8).toUpperCase()}`;
  ok(await rest(h).call('payments.coupons.create', { code: name, ...spec }), 'adding the coupon');
  return name;
}

async function subscribe(couponCode?: string, price = 100) {
  await payAccount(h);
  const c = await contact(h);
  const card = ok<{ id: string }>(await rest(h).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree to future charges.' }), 'saving a card');
  const p = await product(h, { monthly: usd(price) });
  const out = await rest(h).call('payments.subscriptions.create', { contactId: c.id, priceId: monthly(p).id, paymentMethodId: card.id, ...(couponCode ? { couponCode } : {}) });
  return { out, contactId: c.id };
}

async function readSubscription(id: string): Promise<Sub> {
  const found = ok<{ subscriptions: Sub[] }>(await rest(h, OWNER).call('payments.subscriptions.list', { limit: 200 }), 'listing subscriptions').subscriptions.find((s) => s.id === id);
  if (!found) throw new Error(`the subscription ${id} is not listed`);
  return found;
}

async function paymentsOf(contactId: string, subscriptionId: string): Promise<unknown[]> {
  const list = ok<{ transactions: { subscriptionId: string | null }[] }>(await rest(h, OWNER).call('payments.transactions.list', { contactId, kind: 'payment', limit: 200 }), "listing the Contact's payments");
  return list.transactions.filter((t) => t.subscriptionId === subscriptionId);
}

async function passPeriodEnd(id: string): Promise<void> {
  const s = await readSubscription(id);
  await h.clock.advance(Math.max(Date.parse(s.currentPeriodEnd) - h.clock.now(), 0) + HOUR);
}

function declineNext(contactId: string): () => void {
  const fake = h.fakes.payments;
  const original = fake.charge.bind(fake);
  let left = 1;
  fake.charge = async (charge) => {
    if (charge.customer === contactId && left > 0) {
      left--;
      fake.failNext({ code: 'card_declined', message: 'Your card was declined.' });
    }
    return original(charge);
  };
  return () => {
    fake.charge = original;
  };
}

describe('a forever coupon', () => {
  it('regression: 50% off forever: the first payment of a $100 monthly subscription is $50', async () => {
    const { out } = await subscribe(await coupon({ percentOffBps: 5000, duration: 'forever' }));
    expect(ok<{ payment: { amount: { amountMicros: number } } }>(out, 'starting the subscription').payment.amount.amountMicros).toBe(50_000_000);
  });

  it('regression: 50% off forever: a manual retry of a declined renewal charges $50, not the full $100', async () => {
    ok(await rest(h).call('payments.settings.update', { retries: { afterDays: [1, 3, 5], thenCancel: false } }), 'retry settings');
    const { out, contactId } = await subscribe(await coupon({ percentOffBps: 5000, duration: 'forever' }));
    const s = ok<{ subscription: { id: string } }>(out, 'starting');
    const restore = declineNext(contactId);
    try {
      await passPeriodEnd(s.subscription.id);
      for (let i = 0; i < 40 && (await readSubscription(s.subscription.id)).status !== 'past-due'; i++) await new Promise((resolve) => setTimeout(resolve, 250));
    } finally {
      restore();
    }
    const retried = ok<{ payment: { amount: { amountMicros: number } } }>(await rest(h).call('payments.subscriptions.retry', { id: s.subscription.id }), 'retrying');
    expect(retried.payment.amount.amountMicros).toBe(50_000_000);
  });

  it('regression: 100% off forever: the renewal stays active and moves its period on', async () => {
    const { out } = await subscribe(await coupon({ percentOffBps: 10_000, duration: 'forever' }), 30);
    const s = ok<{ subscription: { id: string; currentPeriodEnd: string } }>(out, 'starting');
    await passPeriodEnd(s.subscription.id);
    await h.clock.advance(60_000);
    const after = await readSubscription(s.subscription.id);
    expect({ status: after.status, moved: after.currentPeriodEnd !== s.subscription.currentPeriodEnd }).toEqual({ status: 'active', moved: true });
  });
});

describe("a coupon's redemption limit", () => {
  it('regression: maxRedemptions 1 starts one subscription, refuses a second, and counts its use', async () => {
    const c = await coupon({ percentOffBps: 5000, duration: 'forever', maxRedemptions: 1 });
    const first = await subscribe(c);
    const second = await subscribe(c);
    const { rows } = await h.pools.admin.query<{ n: number }>('SELECT redemptions AS n FROM payments.coupons WHERE code = $1', [c]);
    expect({ first: code(first.out), second: code(second.out), redemptions: rows[0]?.n }).toEqual({ first: 'ok', second: 'invalid_input', redemptions: 1 });
  });
});

describe('renewals', () => {
  it('regression: paused over its period end and resumed, a subscription renews at its next period end', async () => {
    const { out, contactId } = await subscribe(undefined, 20);
    const s = ok<{ subscription: { id: string } }>(out, 'starting');
    ok(await rest(h).call('payments.subscriptions.pause', { id: s.subscription.id, action: 'pause' }), 'pausing');
    await passPeriodEnd(s.subscription.id);
    ok(await rest(h).call('payments.subscriptions.pause', { id: s.subscription.id, action: 'resume' }), 'resuming');
    await h.clock.advance(35 * DAY);
    expect({ payments: (await paymentsOf(contactId, s.subscription.id)).length, status: (await readSubscription(s.subscription.id)).status }).toEqual({ payments: 2, status: 'active' });
  });
});

describe('a checkout of two monthly prices', () => {
  it('regression: charging $10 and $20 monthly starts a subscription for each', async () => {
    await payAccount(h);
    const p1 = await product(h, { monthly: usd(10) });
    const p2 = await product(h, { monthly: usd(20) });
    const v = visitor(h);
    const co = ok<{ id: string }>(await v.call('payments.checkouts.create', { items: [{ priceId: monthly(p1).id }, { priceId: monthly(p2).id }], customer: { email: `buyer-${randomUUID().slice(0, 8)}@example.com` } }), 'a checkout of two');
    const paid = await v.call('payments.checkouts.complete', { id: co.id, card: CARD });
    expect(paid.ok, said(paid)).toBe(true);
    const { rows } = await h.pools.admin.query<{ amount: string }>(
      'SELECT p.amount_micros::text AS amount FROM payments.subscriptions s JOIN payments.prices p ON p.id = s.price_id WHERE s.price_id = ANY($1::uuid[])',
      [[monthly(p1).id, monthly(p2).id]],
    );
    const charged = paid.ok ? (paid.data as { order: { total: { amountMicros: number } } }).order.total.amountMicros : 0;
    expect({ charged, subscribed: rows.map((r) => Number(r.amount)).sort((a, b) => a - b) }).toEqual({ charged: 30_000_000, subscribed: [10_000_000, 20_000_000] });
  });
});

function entryOf(outcome: Outcome, what: string): string {
  const id = outcome.ok ? outcome.operation?.entryId : undefined;
  if (id === undefined) throw new Error(`${what} answered no Activity log entry: ${said(outcome)}`);
  return id;
}

async function paymentsBecome(contactId: string, subscriptionId: string, count: number): Promise<number> {
  let seen = (await paymentsOf(contactId, subscriptionId)).length;
  for (let i = 0; i < 40 && seen < count; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    seen = (await paymentsOf(contactId, subscriptionId)).length;
  }
  return seen;
}

describe("an undoable cancel at the period's end", () => {
  it("regression: undone before its period ends, a cancel at the period's end leaves it active and renewing: its renewal is charged at the period's end; a cancel now after it is refused undo, saying to start a new subscription", async () => {
    const { out, contactId } = await subscribe(undefined, 25);
    const s = ok<{ subscription: Sub }>(out, 'starting').subscription;
    const paid = (await paymentsOf(contactId, s.id)).length;
    const cancelled = await rest(h).call('payments.subscriptions.cancel', { id: s.id, at: 'period-end' });
    expect(ok<Sub>(cancelled, "cancelling at the period's end").cancelAtPeriodEnd).toBe(true);
    const undone = await rest(h).call('activity-log.undo', { entryId: entryOf(cancelled, "the cancel at the period's end") });
    const back = await readSubscription(s.id);
    expect({ undone: code(undone), status: back.status, cancelAtPeriodEnd: back.cancelAtPeriodEnd, currentPeriodEnd: back.currentPeriodEnd }, said(undone)).toEqual({
      undone: 'ok',
      status: 'active',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: s.currentPeriodEnd,
    });
    await passPeriodEnd(s.id);
    expect({ payments: await paymentsBecome(contactId, s.id, paid + 1), status: (await readSubscription(s.id)).status }).toEqual({ payments: paid + 1, status: 'active' });

    const now = await rest(h).call('payments.subscriptions.cancel', { id: s.id, at: 'now' });
    expect(ok<Sub>(now, 'cancelling now').status).toBe('cancelled');
    const refused = await rest(h).call('activity-log.undo', { entryId: entryOf(now, 'the cancel now') });
    expect({ code: code(refused), says: said(refused).includes('start a new subscription'), status: (await readSubscription(s.id)).status }, said(refused)).toEqual({
      code: 'invalid_input',
      says: true,
      status: 'cancelled',
    });
  });

  it("regression: once a subscription set to end at its period's end has ended, the cancel's undo is refused on entryId, saying it has ended and to start a new subscription, and it stays cancelled", async () => {
    const { out } = await subscribe(undefined, 25);
    const s = ok<{ subscription: Sub }>(out, 'starting').subscription;
    const cancelled = await rest(h).call('payments.subscriptions.cancel', { id: s.id, at: 'period-end' });
    const entryId = entryOf(cancelled, "the cancel at the period's end");
    await passPeriodEnd(s.id);
    for (let i = 0; i < 40 && (await readSubscription(s.id)).status !== 'cancelled'; i++) await new Promise((resolve) => setTimeout(resolve, 250));
    const refused = await rest(h).call('activity-log.undo', { entryId });
    const fields = refused.ok ? [] : (refused.error.fields ?? []).map((f) => f.path);
    expect(
      { code: code(refused), fields, ended: said(refused).includes('has ended'), says: said(refused).includes('start a new subscription'), status: (await readSubscription(s.id)).status },
      said(refused),
    ).toEqual({ code: 'invalid_input', fields: ['entryId'], ended: true, says: true, status: 'cancelled' });
  });
});

describe('a month that ends on the 31st', () => {
  it('regression: a monthly subscription started on 31 January 12:00 UTC ends its first period on 28 February', async () => {
    const now = new Date(h.clock.now());
    const jan31 = Date.UTC(now.getUTCMonth() === 0 && now.getUTCDate() < 31 ? now.getUTCFullYear() : now.getUTCFullYear() + 1, 0, 31, 12);
    await h.clock.advance(jan31 - h.clock.now());
    const { out } = await subscribe(undefined, 15);
    const s = ok<{ subscription: { currentPeriodEnd: string } }>(out, 'starting on 31 January');
    const year = new Date(jan31).getUTCFullYear();
    const feb = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    expect(new Date(s.subscription.currentPeriodEnd).toISOString().slice(0, 10)).toBe(new Date(Date.UTC(year, 1, feb, 12)).toISOString().slice(0, 10));
  });
});
