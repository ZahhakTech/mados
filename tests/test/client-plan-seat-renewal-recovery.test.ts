// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function subscriptions(h: Harness, subAccountId: string) {
  return ok<{ users: { used: number }; seatsAtRenewal: number | null; subscription: { id: string; currentPeriodEnd: string } | null }>(
    await rest(h).call('client-plans.seats.get', { subAccountId }), 'read the business seats and billing period',
  );
}

async function ready(h: Harness, seller: string, available: boolean) {
  ok(await deliver(h, seller, { type: 'account.updated', data: {
    ready: available, requirements: available ? [] : ['bank details'], lossesCarriedBy: 'provider',
  } }), 'deliver signed seller readiness');
}

async function team(h: Harness) {
  const agency = rest(h);
  const business = h.world.subAccount('Acme').id;
  const brand = h.world.brand('Harbor Digital').id;
  const seller = ok<{ account: { id: string } }>(await agency.call('payments.accounts.connect', { provider: 'fake' }), 'connect synthetic seller').account.id;
  await ready(h, seller, true);
  ok(await agency.call('brands.payment-account.set', { brandId: brand, paymentAccountId: seller }), 'select brand seller');
  const originalSeats = (await subscriptions(h, business)).users.used;
  const plan = ok<{ id: string }>(await agency.call('client-plans.create', {
    brandId: brand, name: 'Maple monthly service', price: usd(32), interval: 'month', perSeat: true, seats: originalSeats,
  }), 'create per-seat plan');
  const { subscription } = ok<{ subscription: { id: string } }>(await agency.call('client-plans.assign', { subAccountId: business, clientPlanId: plan.id }), 'assign the offer');
  ok(await deliver(h, seller, { type: 'payment.succeeded', data: {
    subscriptionId: subscription.id, paymentId: randomUUID(), ...usd(32 * originalSeats),
  } }), 'settle the initial payment');
  const end = (await subscriptions(h, business)).subscription?.currentPeriodEnd;
  if (!end) throw new Error('Paid subscription has no billing period');
  const quantity = () => [...h.fakes.payments.subscriptions.values()].find(s => s.reference.kind === 'subscription' && s.reference.id === subscription.id)?.quantity;
  expect(quantity()).toBe(originalSeats);
  ok(await rest(h, 'Acme Owner', 'Acme').call('users.remove', { userId: h.world.user('Acme User').id }), 'remove one member with a paid seat');
  expect((await subscriptions(h, business)).users.used).toBe(originalSeats - 1);
  return { business, seller, id: subscription.id, originalSeats, quantity, end: Date.parse(end) };
}

it.each([false, true])('recovers a scheduled seat decrease after seller readiness returns, renewal already collected: %s', async crossedRenewal => {
  const h = await boot({ engine: true, template: await acceptanceTemplate() });
  try {
    const sub = await team(h);
    await ready(h, sub.seller, false);
    const refunds = h.fakes.payments.refunds.length;
    await h.clock.advance(sub.end - h.clock.now() - HOUR / 2);
    await h.engine?.settle();
    expect(sub.quantity()).toBe(sub.originalSeats);
    let paymentId: string | undefined;
    const attention = async () => ok<{ items: { title: string; about?: { id: string } }[] }>(
      await rest(h).call('needs-attention.list', { wholeAccount: true }), 'read the agency action list',
    ).items.filter(item => item.about?.id === sub.id);
    if (crossedRenewal) {
      await h.clock.advance(HOUR);
      paymentId = randomUUID();
      const paid = { id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: {
        subscriptionId: sub.id, paymentId, ...usd(32 * sub.originalSeats), periodEnd: new Date(sub.end + 30 * DAY).toISOString(),
      } };
      ok(await deliver(h, sub.seller, paid), 'record the renewal actually collected');
      ok(await deliver(h, sub.seller, paid), 'replay the same paid receipt');
      await h.engine?.settle();
      expect(await attention()).not.toHaveLength(0);
    }
    await ready(h, sub.seller, true);
    await h.clock.advance(10 * 60_000);
    await h.engine?.settle();
    expect(sub.quantity()).toBe(sub.originalSeats - 1);
    expect(h.fakes.payments.refunds).toHaveLength(refunds);
    if (paymentId) {
      const rows = await h.pools.migrator.query<{ amount: string }>(
        'SELECT amount_micros::text AS amount FROM plan_payments WHERE subscription_id=$1 AND provider_payment_id=$2', [sub.id, paymentId],
      );
      expect(rows.rows).toEqual([{ amount: String(32_000_000 * sub.originalSeats) }]);
      expect(await attention()).not.toHaveLength(0);
    }
  } finally { await h.close(); }
}, 180_000);

it('includes an outstanding invitation in the paid seat forecast shown to the business', async () => {
  const h = await boot({ engine: true, template: await acceptanceTemplate() });
  try {
    const sub = await team(h);
    await h.clock.advance(sub.end - h.clock.now() - 2 * HOUR);
    const staff = rest(h, 'Acme Owner', 'Acme');
    ok(await staff.call('users.invite', {
      email: 'new-colleague@acme.example', role: { builtIn: 'user' },
      expectedSeatPrice: { price: usd(32), interval: 'month' },
    }), 'reserve the vacant paid seat');
    const seats = await subscriptions(h, sub.business);
    expect(seats.users.used).toBe(sub.originalSeats - 1);
    expect(seats.seatsAtRenewal).toBeNull();
    await h.clock.advance(2 * HOUR);
    expect(sub.quantity()).toBe(sub.originalSeats);
  } finally { await h.close(); }
}, 180_000);
