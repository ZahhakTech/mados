// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

async function seller(h: Harness, name: string) {
  const account = ok<{ account: { id: string } }>(await rest(h).call('payments.accounts.connect', { provider: 'fake', label: name }), 'connect the test seller').account;
  ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'ready the seller');
  return account.id;
}

async function buy(h: Harness, business: string, paymentAccountId: string, paymentId: string) {
  const agency = rest(h);
  const brandId = h.world.brand('Harbor Digital').id;
  ok(await agency.call('brands.payment-account.set', { brandId, paymentAccountId }), 'select the receiving account');
  const plan = ok<{ id: string }>(await agency.call('client-plans.create', {
    name: business + ' workshop', brandId, price: usd(51), interval: 'month',
  }), 'offer the subscription');
  const subAccountId = h.world.subAccount(business).id;
  const result = ok<{ subscription: { id: string } }>(await agency.call('client-plans.assign', { subAccountId, clientPlanId: plan.id }), 'open a checkout');
  const id = result.subscription.id;
  ok(await deliver(h, paymentAccountId, { type: 'payment.succeeded', data: { subscriptionId: id, paymentId, ...usd(51) } }), 'record the payment on its seller');
  return id;
}

function record(h: Harness, account: string, type: string, paymentId: string, amount: number, extra: Record<string, string> = {}) {
  return deliver(h, account, { type, data: { paymentId, ...usd(amount), ...extra } });
}

async function received(h: Harness, paymentId: string) {
  return (await h.pools.migrator.query<{ sub: string; seller: string; kind: string; amount: number }>(
    `SELECT subscription_id AS sub, payment_account_id AS seller, kind, (amount_micros/1000000)::int AS amount
       FROM plan_payments WHERE provider_payment_id=$1 AND kind <> 'paid' ORDER BY kind, amount`, [paymentId],
  )).rows;
}

it('keeps refunds and dispute stages separate when two sellers use the same provider references', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const payment = 'pi_' + randomUUID();
    const a = await seller(h, 'Maple'); const b = await seller(h, 'Cedar');
    const first = await buy(h, 'Acme', a, payment);
    const second = await buy(h, 'Birch', b, payment);
    const before = { sent: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length };
    const ref = { refundId: 're_' + randomUUID() };
    ok(await record(h, b, 'refund.succeeded', payment, 7, ref), 'second seller refund');
    ok(await record(h, a, 'refund.succeeded', payment, 11, ref), 'first seller refund with its own identical external ID');
    ok(await record(h, b, 'refund.succeeded', payment, 7, ref), 'second notification of the same refund');
    for (const [account, dollars] of [[a, 11], [b, 7]] as const) {
      ok(await record(h, account, 'dispute.created', payment, dollars), 'open that seller’s dispute');
      ok(await record(h, account, 'dispute.created', payment, dollars), 'repeat the open stage');
      ok(await record(h, account, 'dispute.won', payment, dollars), 'receive that seller’s resolution');
    }
    const actual = await received(h, payment);
    expect(actual).toHaveLength(6);
    for (const kind of ['refunded', 'dispute-opened', 'dispute-won']) {
      expect(actual).toContainEqual({ sub: first, seller: a, kind, amount: 11 });
      expect(actual).toContainEqual({ sub: second, seller: b, kind, amount: 7 });
    }
    expect({ sent: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length }).toEqual(before);
  } finally { await h.close(); }
}, 180_000);

it('needs one identifiable subscription for a reference-only refund and honours the original seller after a move', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const shared = 'pi_' + randomUUID();
    const old = await seller(h, 'Original'); const next = await seller(h, 'Replacement');
    const one = await buy(h, 'Acme', old, shared);
    const two = await buy(h, 'Birch', old, shared);
    ok(await record(h, old, 'refund.succeeded', shared, 3, { refundId: 're_ambiguous' }), 'receive a reference with two possible subscriptions');
    expect(await received(h, shared)).toEqual([]);
    const unique = 'pi_' + randomUUID();
    ok(await record(h, old, 'payment.succeeded', unique, 51, { subscriptionId: two }), 'retain the original seller of a second payment');
    ok(await rest(h).call('client-plans.subscriptions.move', { subscriptionIds: [two], paymentAccountId: next }), 'transfer later payments to another seller');
    ok(await record(h, old, 'refund.succeeded', unique, 9, { refundId: 're_after_move' }), 'original seller reports its earlier refund');
    expect(await received(h, unique)).toEqual([{ sub: two, seller: old, kind: 'refunded', amount: 9 }]);
    expect(one).not.toBe(two);
  } finally { await h.close(); }
}, 180_000);
