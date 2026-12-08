// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { CARD, checkout, contact, monthly, ok, payAccount, rest, said, usd, visitor, type Money, type Product } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MIN = 60_000;
const DAY = 86_400_000;

const taken = (amountMicros: number) => h.fakes.payments.sent.filter((c) => c.amountMicros === amountMicros).length;

async function settled(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await rest(h).call('payments.accounts.list', {});
    await h.engine?.settle();
  }
}

async function until<T>(read: () => Promise<T | null>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== null) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

interface SubRow {
  status: string;
  retrying: boolean;
  periodEnd: number;
  card: string | null;
}

async function subRow(id: string): Promise<SubRow> {
  const { rows } = await h.pools.admin.query<{ status: string; retrying: boolean; current_period_end: Date; payment_method_id: string | null }>(
    'SELECT status, retrying, current_period_end, payment_method_id FROM payments.subscriptions WHERE id = $1',
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no subscription ${id}`);
  return { status: row.status, retrying: row.retrying, periodEnd: row.current_period_end.getTime(), card: row.payment_method_id };
}

interface PayRow {
  id: string;
  status: string;
  amount: number;
  refunded: number;
  providerPaymentId: string | null;
}

async function paymentsOf(subscriptionId: string): Promise<PayRow[]> {
  const { rows } = await h.pools.admin.query<{ id: string; status: string; amount: string; refunded: string; provider_payment_id: string | null }>(
    'SELECT id, status, amount_micros::text AS amount, refunded_micros::text AS refunded, provider_payment_id FROM payments.payments WHERE subscription_id = $1 ORDER BY created_at, id',
    [subscriptionId],
  );
  return rows.map((r) => ({ id: r.id, status: r.status, amount: Number(r.amount), refunded: Number(r.refunded), providerPaymentId: r.provider_payment_id }));
}

const refundedAt = (chargeId: string | null) => h.fakes.payments.refunds.filter((r) => r.chargeId === chargeId).reduce((sum, r) => sum + r.amountMicros, 0);

function nextChargeOf(amountMicros: number, behaviour: 'timeout-until-settled' | 'unknown'): () => void {
  const fake = h.fakes.payments;
  const original = fake.charge.bind(fake);
  let armed = true;
  fake.charge = (c) => {
    if (armed && c.amountMicros === amountMicros) {
      armed = false;
      if (behaviour === 'unknown') fake.unknownNext();
      else fake.behaveNext(behaviour);
    }
    return original(c);
  };
  return () => {
    fake.charge = original;
  };
}

async function monthlyOn(price: Money): Promise<{ id: string; cardId: string }> {
  await payAccount(h);
  const c = await contact(h);
  const card = ok<{ id: string }>(await rest(h).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree.' }), 'saving a card');
  const p = ok<Product>(await rest(h).call('payments.products.create', { name: `Renewal try ${randomUUID().slice(0, 6)}`, prices: [{ amount: price, recurring: { interval: 'month', every: 1 } }] }), 'adding a monthly product');
  const s = ok<{ subscription: { id: string } }>(await rest(h).call('payments.subscriptions.create', { contactId: c.id, priceId: monthly(p).id, paymentMethodId: card.id }), 'starting the subscription');
  expect(taken(price.amountMicros), 'its first month is taken').toBe(1);
  return { id: s.subscription.id, cardId: card.id };
}

async function checkedFromNow(cardId: string): Promise<void> {
  await h.pools.admin.query("UPDATE payments.cards SET provider_token = 'saved_tok_fake_3ds' WHERE id = $1", [cardId]);
}

async function pastPeriodEnd(id: string): Promise<void> {
  const row = await subRow(id);
  await h.clock.advance(Math.max(row.periodEnd - h.clock.now(), 0) + MIN);
  await settled();
}

async function tryOut(id: string, what: string): Promise<PayRow> {
  return until(async () => {
    const last = (await paymentsOf(id)).at(-1);
    const row = await subRow(id);
    return last !== undefined && (await paymentsOf(id)).length > 1 && last.status === 'processing' && row.retrying ? last : null;
  }, what);
}

describe('a renewal try still out when the subscription is cancelled or paused', () => {
  it("regression: a cancel at once calls off a renewal held for the payer's bank check, so its emailed link can take nothing", async () => {
    const price = usd(9.41);
    const sub = await monthlyOn(price);
    await checkedFromNow(sub.cardId);
    await pastPeriodEnd(sub.id);
    const held = await tryOut(sub.id, 'the renewal held for the bank check');
    expect(held.providerPaymentId, 'held at the provider under its own id').not.toBeNull();
    const out = await rest(h).call('payments.subscriptions.cancel', { id: sub.id, at: 'now' });
    expect(out.ok, `cancelling at once: ${said(out)}`).toBe(true);
    const at = async () => ({ try: (await paymentsOf(sub.id)).find((p) => p.id === held.id)?.status ?? null, subscription: (await subRow(sub.id)).status, retrying: (await subRow(sub.id)).retrying });
    expect(await at(), 'the try is called off at the cancel, and the subscription waits on nothing').toEqual({ try: 'failed', subscription: 'cancelled', retrying: false });
    await h.clock.advance(DAY);
    await settled();
    expect({ ...(await at()), taken: taken(price.amountMicros) }, 'still called off, and only the first month taken').toEqual({ try: 'failed', subscription: 'cancelled', retrying: false, taken: 1 });
  });

  it("regression: a pause calls off a renewal held for the payer's bank check, and nothing is taken for it", async () => {
    const price = usd(9.42);
    const sub = await monthlyOn(price);
    await checkedFromNow(sub.cardId);
    await pastPeriodEnd(sub.id);
    const held = await tryOut(sub.id, 'the renewal held for the bank check');
    const out = await rest(h).call('payments.subscriptions.pause', { id: sub.id, action: 'pause' });
    expect(out.ok, `pausing: ${said(out)}`).toBe(true);
    const row = await subRow(sub.id);
    expect(
      { try: (await paymentsOf(sub.id)).find((p) => p.id === held.id)?.status ?? null, subscription: row.status, retrying: row.retrying, taken: taken(price.amountMicros) },
      'the try is called off at the pause, and nothing is taken for it',
    ).toEqual({ try: 'failed', subscription: 'paused', retrying: false, taken: 1 });
  });

  it('regression: a renewal try whose answer was lost, settled as paid after a cancel at once, is refunded in full, once', async () => {
    const price = usd(9.43);
    const sub = await monthlyOn(price);
    const before = await subRow(sub.id);
    const restore = nextChargeOf(price.amountMicros, 'timeout-until-settled');
    try {
      await pastPeriodEnd(sub.id);
      await tryOut(sub.id, 'the renewal taken at the provider with no answer');
    } finally {
      restore();
    }
    const out = await rest(h).call('payments.subscriptions.cancel', { id: sub.id, at: 'now' });
    expect(out.ok, `cancelling at once: ${said(out)}`).toBe(true);
    const called = (await paymentsOf(sub.id)).at(-1);
    expect({ status: called?.status, named: called?.providerPaymentId !== null, subscription: (await subRow(sub.id)).status }, 'the try after the cancel').toEqual({ status: 'processing', named: true, subscription: 'cancelled' });
    expect(taken(price.amountMicros), 'the cancel charged nothing anew').toBe(2);
    h.fakes.payments.settleUnknown();
    await settled();
    const renewal = await until(async () => {
      const last = (await paymentsOf(sub.id)).at(-1);
      return last?.status === 'succeeded' ? last : null;
    }, 'the try settled as paid');
    expect(
      { refunded: renewal.refunded, atProvider: refundedAt(renewal.providerPaymentId), subscription: (await subRow(sub.id)).status, periodEnd: (await subRow(sub.id)).periodEnd },
      'the try is refunded at once, in full and once, and the cancelled subscription pays no new period',
    ).toEqual({ refunded: price.amountMicros, atProvider: price.amountMicros, subscription: 'cancelled', periodEnd: before.periodEnd });
    await h.clock.advance(10 * MIN);
    await settled();
    expect(refundedAt(renewal.providerPaymentId), 'refunded once').toBe(price.amountMicros);
  });

  it('regression: a renewal try whose answer was lost, settled as paid after a pause, pays its period and the subscription stays paused', async () => {
    const price = usd(9.45);
    const sub = await monthlyOn(price);
    const before = await subRow(sub.id);
    const restore = nextChargeOf(price.amountMicros, 'timeout-until-settled');
    try {
      await pastPeriodEnd(sub.id);
      await tryOut(sub.id, 'the renewal taken at the provider with no answer');
    } finally {
      restore();
    }
    const out = await rest(h).call('payments.subscriptions.pause', { id: sub.id, action: 'pause' });
    expect(out.ok, `pausing: ${said(out)}`).toBe(true);
    const called = (await paymentsOf(sub.id)).at(-1);
    expect({ status: called?.status, named: called?.providerPaymentId !== null, subscription: (await subRow(sub.id)).status }, 'the try after the pause').toEqual({ status: 'processing', named: true, subscription: 'paused' });
    h.fakes.payments.settleUnknown();
    await settled();
    await until(async () => ((await paymentsOf(sub.id)).at(-1)?.status === 'succeeded' ? true : null), 'the try settled as paid');
    const after = await subRow(sub.id);
    expect(
      { status: after.status, periodPaid: after.periodEnd > before.periodEnd, refunded: (await paymentsOf(sub.id)).at(-1)?.refunded ?? null, taken: taken(price.amountMicros) },
      'the try pays its period, and the subscription stays paused',
    ).toEqual({ status: 'paused', periodPaid: true, refunded: 0, taken: 2 });
  });
});

describe('a renewal is paid only on a settled payment', () => {
  it('regression: a renewal the provider answers as on its way (processing) pays the period only once the provider settles it', async () => {
    const price = usd(9.44);
    const sub = await monthlyOn(price);
    const before = await subRow(sub.id);
    const restore = nextChargeOf(price.amountMicros, 'unknown');
    try {
      await pastPeriodEnd(sub.id);
      const out = await until(async () => {
        const list = await paymentsOf(sub.id);
        return list.length > 1 ? (list.at(-1) ?? null) : null;
      }, 'the renewal try');
      expect([out.status, out.providerPaymentId !== null], 'answered as on its way, with its provider id').toEqual(['processing', true]);
    } finally {
      restore();
    }
    const waiting = await subRow(sub.id);
    expect({ periodEnd: waiting.periodEnd, retrying: waiting.retrying }, 'the period waits for the provider').toEqual({ periodEnd: before.periodEnd, retrying: true });
    h.fakes.payments.settleUnknown();
    await settled();
    const paid = await until(async () => {
      const row = await subRow(sub.id);
      return row.periodEnd > before.periodEnd ? row : null;
    }, 'the period paid once the provider settled it');
    expect({ status: paid.status, retrying: paid.retrying, taken: taken(price.amountMicros) }, 'paid once it settled').toEqual({ status: 'active', retrying: false, taken: 2 });
  });

  it("regression: a daily subscription bought at a checkout does not renew while the checkout's payment still waits, and ends with nothing taken when it fails", async () => {
    const price = usd(3.17);
    await payAccount(h);
    const p = ok<Product>(await rest(h).call('payments.products.create', { name: `Daily ${randomUUID().slice(0, 6)}`, prices: [{ amount: price, recurring: { interval: 'day', every: 1 } }] }), 'adding a daily product');
    const daily = p.prices.find((x) => x.recurring !== null);
    if (!daily) throw new Error('no daily price');
    const co = await checkout(h, [{ priceId: daily.id }]);
    const restore = nextChargeOf(price.amountMicros, 'unknown');
    let subscriptionId: string | null;
    try {
      const done = ok<{ payment: { status: string } | null; checkout: { subscriptionId: string | null } }>(
        await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD }, { operationId: randomUUID() }),
        'paying the checkout',
      );
      expect(done.payment?.status, 'its payment waits for the provider').toBe('processing');
      subscriptionId = done.checkout.subscriptionId;
    } finally {
      restore();
    }
    if (subscriptionId === null) throw new Error('the checkout started no subscription');
    const id = subscriptionId;
    await until(async () => {
      await settled();
      return (await subRow(id)).card;
    }, 'the card saved for the subscription');
    const before = await subRow(id);
    await h.clock.advance(Math.max(before.periodEnd - h.clock.now(), 0) + 2 * 3_600_000);
    await settled();
    const waited = await subRow(id);
    expect({ taken: taken(price.amountMicros), periodEnd: waited.periodEnd }, 'nothing renews while the payment it was bought with waits').toEqual({ taken: 1, periodEnd: before.periodEnd });
    h.fakes.payments.settleUnknown({ outcome: 'failed' });
    await settled();
    const ended = await until(async () => {
      const row = await subRow(id);
      return row.status === 'cancelled' ? row : null;
    }, 'the subscription ended with its failed checkout');
    const kept = (await paymentsOf(id)).filter((x) => x.status === 'succeeded').reduce((sum, x) => sum + x.amount - x.refunded, 0);
    expect({ status: ended.status, taken: taken(price.amountMicros), kept }, 'ended with nothing taken for it').toEqual({ status: 'cancelled', taken: 1, kept: 0 });
  });
});
