// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { CARD, OWNER, checkout, code, contact, deliver, deliverRaw, ok, oneTime, payAccount, product, rest, said, signed, usd, visitor } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const CHECK_CARD = 'tok_fake_3ds';
const MINUTE = 60_000;
const real = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface PaymentSeen {
  id: string;
  status: string;
  provider: string | null;
  key: string | null;
  account: string;
  amount: number;
  refunded: number;
}

async function cardPayment(checkoutId: string): Promise<PaymentSeen> {
  const { rows } = await h.pools.admin.query<{ id: string; status: string; provider: string | null; key: string | null; account: string; amount: string; refunded: string }>(
    `SELECT id::text, status, provider_payment_id AS provider, provider_key AS key, payment_account_id::text AS account, amount_micros::text AS amount, refunded_micros::text AS refunded
       FROM payments.payments WHERE checkout_id = $1 AND method = 'card' ORDER BY created_at, id`,
    [checkoutId],
  );
  const row = rows[0];
  if (!row || rows.length !== 1) throw new Error(`the checkout has ${rows.length} card payments`);
  return { ...row, amount: Number(row.amount), refunded: Number(row.refunded) };
}

async function paymentsOf(account: string, paymentId: string, providerId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ status: string; held: boolean; amount: string; refunded: string }>(
    `SELECT status, provider_payment_id IS NOT DISTINCT FROM $3 AS held, amount_micros::text AS amount, refunded_micros::text AS refunded
       FROM payments.payments WHERE payment_account_id = $1 AND (id = $2 OR provider_payment_id = $3) ORDER BY created_at, id`,
    [account, paymentId, providerId],
  );
  return rows.map((r) => `${r.status} ${r.held ? "with the provider's id" : 'without it'} ${Number(r.amount) / 1_000_000} refunded ${Number(r.refunded) / 1_000_000}`);
}

const refundedAtProvider = (chargeId: string): number[] => h.fakes.payments.refunds.filter((r) => r.chargeId === chargeId).map((r) => r.amountMicros);

async function refundsOf(paymentId: string): Promise<{ rows: string[]; ledger: number }> {
  const { rows } = await h.pools.admin.query<{ status: string; amount: string }>('SELECT status, amount_micros::text AS amount FROM payments.refunds WHERE payment_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [paymentId]);
  const { rows: payment } = await h.pools.admin.query<{ refunded: string }>('SELECT refunded_micros::text AS refunded FROM payments.payments WHERE id = $1', [paymentId]);
  return { rows: rows.map((r) => `${r.status} ${Number(r.amount) / 1_000_000}`), ledger: Number(payment[0]?.refunded) };
}

async function giftCard(units: number): Promise<{ id: string; code: string; balance: () => Promise<number> }> {
  const c = await contact(h);
  const card = ok<{ id: string; code: string }>(await rest(h).call('payments.gift-cards.issue', { amount: usd(units), contactId: c.id }), `a ${units} USD gift card`);
  const balance = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT balance_micros::text AS n FROM payments.gift_cards WHERE id = $1', [card.id])).rows[0]?.n);
  return { ...card, balance };
}

describe('a payment given up that the provider took after all (M2-5)', () => {
  it('regression: a late success of a checkout payment given up as never received is recorded once and its 80 USD refunded once, however often it is told', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(100) });
    const gift = await giftCard(20);
    const co = await checkout(h, [{ priceId: oneTime(p).id }]);
    h.fakes.payments.unknownNext();
    ok(await visitor(h).call('payments.checkouts.complete', { id: co.id, giftCardCode: gift.code, card: CARD }, { operationId: randomUUID() }), 'paying 20 USD by gift card and 80 USD by a card the provider cannot answer for yet');
    const pending = await cardPayment(co.id);
    const charge = pending.provider ?? '';
    expect({ status: pending.status, amount: pending.amount, unknown: h.fakes.payments.unknown.has(charge), giftCard: await gift.balance() }, 'the 80 USD waits with the provider\'s id, the gift card spent').toEqual({
      status: 'processing',
      amount: 80_000_000,
      unknown: true,
      giftCard: 0,
    });

    const fake = h.fakes.payments;
    const taken = fake.taken.bind(fake);
    fake.taken = () => undefined;
    try {
      await h.clock.advance(5 * MINUTE);
      expect((await cardPayment(co.id)).status, 'within the hour it only waits').toBe('processing');
      for (let i = 0; i < 4 && (await cardPayment(co.id)).status === 'processing'; i++) await h.clock.advance(i === 0 ? 70 * MINUTE : 20 * MINUTE);
    } finally {
      fake.taken = taken;
    }
    const checkoutStatus = async () => (await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.checkouts WHERE id = $1', [co.id])).rows[0]?.status;
    const given = await cardPayment(co.id);
    expect({ status: given.status, heldId: given.provider === charge, checkout: await checkoutStatus(), giftCard: await gift.balance() }, 'given up as never received: the checkout fails and the gift card part goes back').toEqual({
      status: 'failed',
      heldId: true,
      checkout: 'failed',
      giftCard: 20_000_000,
    });

    const data = { paymentId: charge, idempotencyKey: given.key, amountMicros: 80_000_000, currency: 'USD' };
    const late = signed({ type: 'payment.succeeded', data });
    const now = async () => ({ payments: await paymentsOf(given.account, given.id, charge), atProvider: refundedAtProvider(charge), checkout: await checkoutStatus(), giftCard: await gift.balance() });
    const first = await deliverRaw(h, given.account, late.payload, late.signature);
    const afterFirst = await now();
    const again = await deliverRaw(h, given.account, late.payload, late.signature);
    const other = await deliver(h, given.account, { type: 'payment.succeeded', data });
    h.fakes.payments.settleUnknown();
    await h.clock.advance(1_000);
    const once = {
      payments: ['failed without it 80 refunded 0', "succeeded with the provider's id 80 refunded 80"],
      atProvider: [80_000_000],
      checkout: 'failed',
      giftCard: 20_000_000,
    };
    expect({ deliveries: [code(first), code(again), code(other)], afterFirst, afterAll: await now() }, `the late success, then told again: ${said(first)} | ${said(again)} | ${said(other)}`).toEqual({
      deliveries: ['ok', 'ok', 'ok'],
      afterFirst: once,
      afterAll: once,
    });
  }, 10 * 60_000);
});

describe("an order part paid while its card waits for the payer's bank check (M2-6)", () => {
  it('regression: a 100 USD order with 1 USD on a gift card says unpaid until the card part passes its bank check, then paid', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(100) });
    const gift = await giftCard(1);
    const co = await checkout(h, [{ priceId: oneTime(p).id }]);
    const done = ok<{ order: { id: string; status: string } | null; payment: { status: string; amount: { amountMicros: number } } | null; checks: unknown[] }>(
      await visitor(h).call('payments.checkouts.complete', { id: co.id, giftCardCode: gift.code, card: CHECK_CARD }, { operationId: randomUUID() }),
      'paying 1 USD by gift card and the rest with the bank-check card',
    );
    expect({ payment: done.payment?.status, amount: done.payment?.amount.amountMicros, checks: done.checks.length, giftCard: await gift.balance() }, 'the 99 USD is held for the check, the gift card spent').toEqual({
      payment: 'processing',
      amount: 99_000_000,
      checks: 1,
      giftCard: 0,
    });
    const orderId = done.order?.id ?? '';
    expect(orderId, 'the order is placed at once').not.toBe('');
    const listed = async (input: Record<string, unknown>) =>
      ok<{ orders: { id: string; status: string }[] }>(await rest(h, OWNER).call('payments.orders.list', input), 'listing orders').orders.find((o) => o.id === orderId)?.status;
    expect({ atCheckout: done.order?.status, byId: await listed({ ids: [orderId] }), inTheList: await listed({ limit: 200 }) }, 'not paid while the card part waits').toEqual({
      atCheckout: 'unpaid',
      byId: 'unpaid',
      inTheList: 'unpaid',
    });

    const checked = ok<{ payment: { status: string } | null; checkout: { status: string } }>(await visitor(h).call('payments.checkout-pages.checked', { checkoutId: co.id }, { operationId: randomUUID() }), 'the page after the bank check');
    expect([checked.payment?.status, checked.checkout.status], 'the check passed').toEqual(['succeeded', 'paid']);
    expect({ byId: await listed({ ids: [orderId] }), inTheList: await listed({ limit: 200 }) }, 'paid once every part settled').toEqual({ byId: 'paid', inTheList: 'paid' });
  }, 5 * 60_000);
});

describe('two purchases of one Snapshot link at the same moment (M2-11)', () => {
  const KESTREL = 'Owner of Kestrel';

  it('regression: two tabs buying the same link under two operations charge the card once, and the second answers the first purchase', async () => {
    const kestrel = rest(h, KESTREL, null);
    const { account } = ok<{ account: { id: string } }>(await kestrel.call('payments.accounts.connect', { provider: 'fake' }), "connecting Kestrel's Payment account");
    ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'the ready event');
    const snap = ok<{ id: string }>(
      await kestrel.call('snapshots.create', { name: `Starter ${randomUUID().slice(0, 8)}`, fromSubAccountId: h.world.subAccount('Kestrel').id, items: [{ kind: 'pipeline', all: true }] }),
      "Kestrel's Snapshot",
    );
    const link = ok<{ token: string }>(await kestrel.call('snapshots.share-links.create', { id: snap.id, price: usd(5) }), 'selling it by link');

    const fake = h.fakes.payments;
    const charge = fake.charge.bind(fake);
    let reached = 0;
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const opened = new Promise<void>((resolve) => (release = resolve));
    fake.charge = async (asked) => {
      reached++;
      enter();
      await opened;
      return charge(asked);
    };
    const before = fake.sent.length;
    const harbor = () => rest(h, OWNER, null);
    let outcomes: [Outcome, Outcome];
    let whileHeld: number;
    try {
      const first = harbor().call('snapshots.purchase', { token: link.token, card: CARD }, { operationId: randomUUID() });
      const atProvider = await Promise.race([entered.then(() => true), real(30_000).then(() => false)]);
      expect(atProvider, "the first purchase's charge reaches the provider").toBe(true);
      const second = harbor().call('snapshots.purchase', { token: link.token, card: CARD }, { operationId: randomUUID() });
      await real(5_000);
      whileHeld = reached;
      release();
      outcomes = await Promise.all([first, second]);
    } finally {
      release();
      fake.charge = charge;
    }
    const [first, second] = outcomes;
    const bought = ok<{ paymentId: string | null }>(first, 'the first purchase');
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM snapshot_purchases WHERE link_token = $1 AND account_id = $2', [link.token, h.world.account('Harbor').id]);
    expect(
      { whileHeld, charges: fake.sent.slice(before).map((c) => c.amountMicros), purchases: Number(rows[0]?.n), second: second.ok ? (second.data as { paymentId: string | null }).paymentId : code(second) },
      `the second purchase: ${said(second)}`,
    ).toEqual({ whileHeld: 1, charges: [5_000_000], purchases: 1, second: bought.paymentId });
  }, 5 * 60_000);
});

describe('a refund event that cannot be applied yet (L2-1)', () => {
  it("regression: a refund of a charge whose answer was lost fails until the charge is known by the provider's id, then applies once", async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(50) });
    const co = await checkout(h, [{ priceId: oneTime(p).id }]);
    const before = h.fakes.payments.sent.length;
    h.fakes.payments.behaveNext('timeout-until-settled');
    await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD }, { operationId: randomUUID() });
    const taken = h.fakes.payments.sent.slice(before);
    const charge = taken[0]?.id ?? '';
    const lost = await cardPayment(co.id);
    expect({ taken: taken.map((c) => c.amountMicros), status: lost.status, provider: lost.provider, keyed: lost.key !== null }, 'the provider took 50 USD and never answered: pending under its key, no provider id').toEqual({
      taken: [50_000_000],
      status: 'processing',
      provider: null,
      keyed: true,
    });

    const refundId = (await h.fakes.payments.refund(charge, 20_000_000)).id;
    const event = signed({ type: 'refund.succeeded', data: { paymentId: charge, refundId, amountMicros: 20_000_000 } });
    const early = await deliverRaw(h, lost.account, event.payload, event.signature);
    const afterEarly = await refundsOf(lost.id);

    h.fakes.payments.settleUnknown();
    await h.clock.advance(1_000);
    const known = await cardPayment(co.id);
    expect([known.status, known.provider], "the charge is known by the provider's id").toEqual(['succeeded', charge]);

    const sentAgain = await deliverRaw(h, lost.account, event.payload, event.signature);
    const afterAgain = await refundsOf(lost.id);
    const third = await deliverRaw(h, lost.account, event.payload, event.signature);
    const applied = { rows: ['succeeded 20'], ledger: 20_000_000 };
    expect({ early: code(early), afterEarly, sentAgain: code(sentAgain), afterAgain, third: code(third), afterThird: await refundsOf(lost.id) }, `the event: ${said(early)} | ${said(sentAgain)} | ${said(third)}`).toEqual({
      early: 'operation_in_progress',
      afterEarly: { rows: [], ledger: 0 },
      sentAgain: 'ok',
      afterAgain: applied,
      third: 'ok',
      afterThird: applied,
    });
  }, 5 * 60_000);

  it("regression: a refund made at the provider for more than is left while a refund of ours is pending fails until ours settles, then applies once", async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(100) });
    const co = await checkout(h, [{ priceId: oneTime(p).id }]);
    ok(await visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD }, { operationId: randomUUID() }), 'paying 100 USD');
    const paid = await cardPayment(co.id);
    const charge = paid.provider ?? '';
    expect(paid.status).toBe('succeeded');

    const fake = h.fakes.payments;
    const refund = fake.refund.bind(fake);
    fake.refund = () => Promise.reject(new Error('socket hang up'));
    try {
      await rest(h, OWNER).call('payments.refunds.create', { paymentId: paid.id, amount: usd(60), reason: 'requested_by_customer' }, { operationId: randomUUID() });
    } finally {
      fake.refund = refund;
    }
    expect({ ...(await refundsOf(paid.id)), atProvider: refundedAtProvider(charge) }, 'ours is kept pending, held off the payment; the provider made none').toEqual({ rows: ['pending 60'], ledger: 60_000_000, atProvider: [] });
    const ours = (await h.pools.admin.query<{ key: string | null }>('SELECT provider_key AS key FROM payments.refunds WHERE payment_id = $1', [paid.id])).rows[0]?.key ?? null;
    expect(ours, 'our refund keeps the key it was asked under').not.toBeNull();

    const refundId = (await fake.refund(charge, 50_000_000)).id;
    const event = signed({ type: 'refund.succeeded', data: { paymentId: charge, refundId, amountMicros: 50_000_000 } });
    const early = await deliverRaw(h, paid.account, event.payload, event.signature);
    const afterEarly = await refundsOf(paid.id);

    const failed = await deliver(h, paid.account, { type: 'refund.failed', data: { paymentId: charge, idempotencyKey: ours, amountMicros: 60_000_000, reason: 'The refund could not be made.' } });
    expect({ event: code(failed), ...(await refundsOf(paid.id)) }, `ours failed: ${said(failed)}`).toEqual({ event: 'ok', rows: ['failed 60'], ledger: 0 });

    const sentAgain = await deliverRaw(h, paid.account, event.payload, event.signature);
    const afterAgain = await refundsOf(paid.id);
    const third = await deliverRaw(h, paid.account, event.payload, event.signature);
    const applied = { rows: ['failed 60', 'succeeded 50'], ledger: 50_000_000 };
    expect(
      { early: code(early), afterEarly, sentAgain: code(sentAgain), afterAgain, third: code(third), afterThird: await refundsOf(paid.id), atProvider: refundedAtProvider(charge) },
      `the event: ${said(early)} | ${said(sentAgain)} | ${said(third)}`,
    ).toEqual({
      early: 'operation_in_progress',
      afterEarly: { rows: ['pending 60'], ledger: 60_000_000 },
      sentAgain: 'ok',
      afterAgain: applied,
      third: 'ok',
      afterThird: applied,
      atProvider: [50_000_000],
    });
  }, 5 * 60_000);
});
