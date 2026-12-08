// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { OWNER, deliver, usd } from '../_support/money.ts';
import { P, oneTime, paymentAccount, product, visitor } from '../_support/payments.ts';
import { ADMIN, bob, done, ident, rest } from '../_support/steps.ts';

interface Left {
  checkout: string | undefined;
  giftCard: number | undefined;
  stock: number | undefined;
  redemptions: number | undefined;
}

const checks: AttackChecks = {
  async 'a failed checkout gives back the gift card, the stock and the coupon use'({ h, expect }): Promise<{ after: Left; again: Left }> {
    const account = await paymentAccount(h, expect);
    const owner = rest(h, OWNER);
    const p = await product(h, expect, { name: `Lamp ${randomUUID().slice(0, 6)}`, oneTime: usd(50), monthly: null });
    const sized = await done(expect, owner, P.ProductUpdate, { id: p.id, options: [{ option: 'Colour', values: ['Red'] }], variants: [{ options: { Colour: 'Red' }, stock: 5 }] }, 'a red variant with 5 in stock');
    const variant = sized.variants[0];
    if (!variant) throw new Error('the product has no variant');
    const code = `TENOFF-${randomUUID().slice(0, 6).toUpperCase()}`;
    await done(expect, owner, P.CouponCreate, { code, percentOffBps: 1000, duration: 'once', maxRedemptions: 5 }, 'a 10% coupon allowing 5 uses');
    const b = await bob(h, expect);
    const card = await done(expect, owner, P.GiftCardIssue, { amount: usd(20), contactId: b.id }, 'a 20 USD gift card');
    const v = visitor(h);
    const checkout = await done(
      expect,
      v,
      P.CheckoutCreate,
      { items: [{ priceId: oneTime(p).id, variantId: variant.id, quantity: 2 }], customer: { email: ident(h, 'bob@example.com') }, couponCode: code },
      '2 red lamps with the coupon',
    );
    h.fakes.payments.unknownNext();
    const paying = await done(expect, v, P.CheckoutComplete, { id: checkout.id, giftCardCode: card.code, card: P.FAKE_CARD }, 'paying 20 USD by gift card and the rest by a card the provider cannot answer for yet');
    const charge = [...h.fakes.payments.unknown][0];
    if (charge === undefined) throw new Error(`no charge of unknown outcome (the checkout answered ${paying.checkout.status})`);
    const left = async (): Promise<Left> => {
      const db = h.pools.migrator;
      const [c, g, s, r] = await Promise.all([
        db.query<{ status: string }>('SELECT status FROM payments.checkouts WHERE id = $1', [checkout.id]),
        db.query<{ n: string }>('SELECT balance_micros::text AS n FROM payments.gift_cards WHERE id = $1', [card.id]),
        db.query<{ n: number }>('SELECT stock AS n FROM payments.variants WHERE id = $1', [variant.id]),
        db.query<{ n: number }>('SELECT redemptions AS n FROM payments.coupons WHERE upper(code) = upper($1)', [code]),
      ]);
      const giftCard = g.rows[0]?.n;
      return { checkout: c.rows[0]?.status, giftCard: giftCard === undefined ? undefined : Number(giftCard), stock: s.rows[0]?.n, redemptions: r.rows[0]?.n };
    };
    h.fakes.payments.settleUnknown({ outcome: 'failed' });
    const failed = { type: 'payment.failed', data: { paymentId: charge, amountMicros: 70_000_000, currency: 'USD', reason: 'card_declined' } };
    expect.ok((await deliver(h, account.id, failed)).ok, "the provider's payment.failed is taken");
    await h.engine?.settle();
    const after = await left();
    expect.ok((await deliver(h, account.id, failed)).ok, 'the same event sent again is taken');
    await h.engine?.settle();
    return { after, again: await left() };
  },

  async 'a checkout charge the provider settles later'({ h, expect }): Promise<{ charges: number[]; recorded: string[]; again: string }> {
    await paymentAccount(h, expect);
    const p = await product(h, expect, { name: `Unknown ${randomUUID().slice(0, 6)}`, oneTime: usd(77), monthly: null });
    const co = expect.done<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(p).id }], customer: { email: `buyer-${randomUUID()}@example.com` } }), 'a checkout');
    const before = h.fakes.payments.sent.length;
    h.fakes.payments.behaveNext('timeout-until-settled');
    await visitor(h).call('payments.checkouts.complete', { id: co.id, card: P.FAKE_CARD }, { operationId: randomUUID() });
    h.fakes.payments.settleUnknown();
    await settled(h);
    const again = await visitor(h).call('payments.checkouts.complete', { id: co.id, card: P.FAKE_CARD }, { operationId: randomUUID() });
    await settled(h);
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.payments WHERE checkout_id = $1', [co.id]);
    return { charges: h.fakes.payments.sent.slice(before).map((x) => x.amountMicros), recorded: rows.map((r) => r.status), again: again.ok ? 'ok' : again.error.code };
  },

  async 'a refund the provider made but never answered'({ h, expect }): Promise<{ ledger: number; atProvider: number; refunds: string[] }> {
    const account = await paymentAccount(h, expect);
    const p = await product(h, expect, { name: `Refundable ${randomUUID().slice(0, 6)}`, oneTime: usd(100), monthly: null });
    const co = expect.done<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(p).id }], customer: { email: `buyer-${randomUUID()}@example.com` } }), 'a checkout');
    const paid = expect.done<{ payment: { id: string } }>(await visitor(h).call('payments.checkouts.complete', { id: co.id, card: P.FAKE_CARD }), 'paying it');
    const paymentId = paid.payment.id;
    const { rows: charged } = await h.pools.admin.query<{ provider_payment_id: string }>('SELECT provider_payment_id FROM payments.payments WHERE id = $1', [paymentId]);
    const chargeId = charged[0]?.provider_payment_id ?? '';
    const operationId = randomUUID();
    const refund = { paymentId, amount: usd(40), reason: 'requested_by_customer' };
    const fake = h.fakes.payments as unknown as { refund: (id: string, amount: number, key?: string) => Promise<{ id: string }> };
    const real = fake.refund.bind(fake);
    fake.refund = async (id, amount, key) => {
      await real(id, amount, key);
      throw new Error('socket hang up');
    };
    try {
      await rest(h, ADMIN).call('payments.refunds.create', refund, { operationId });
    } finally {
      fake.refund = real;
    }
    const made = h.fakes.payments.refunds.filter((r) => r.chargeId === chargeId);
    await deliver(h, account.id, { type: 'refund.succeeded', data: { paymentId: chargeId, refundId: made[0]?.id ?? '', amountMicros: 40_000_000 } });
    await settled(h);
    await rest(h, ADMIN).call('payments.refunds.create', refund, { operationId });
    await settled(h);
    const { rows } = await h.pools.admin.query<{ refunded: string }>('SELECT refunded_micros::text AS refunded FROM payments.payments WHERE id = $1', [paymentId]);
    const { rows: refunds } = await h.pools.admin.query<{ status: string; ours: boolean }>(
      'SELECT status, provider_refund_id IS NOT DISTINCT FROM $2 AS ours FROM payments.refunds WHERE payment_id = $1 ORDER BY created_at',
      [paymentId, made[0]?.id ?? ''],
    );
    return {
      ledger: Number(rows[0]?.refunded),
      atProvider: h.fakes.payments.refunds.filter((r) => r.chargeId === chargeId).reduce((sum, r) => sum + r.amountMicros, 0),
      refunds: refunds.map((r) => `${r.status} ${r.ours ? "with the provider's id" : 'without it'}`),
    };
  },
};

async function settled(h: Harness): Promise<void> {
  for (let i = 0; i < 3; i++) await h.engine?.settle();
}

export default checks;
