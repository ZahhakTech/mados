// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

let h: Harness;
let sellerId: string;
let brandId: string;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const seller = rest(h);
  brandId = h.world.brand('Harbor Digital').id;
  sellerId = ok<{ account: { id: string } }>(await seller.call('payments.accounts.connect', { provider: 'fake' }), 'connect the test payment account').account.id;
  ok(await deliver(h, sellerId, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'ready the test provider');
  ok(await seller.call('brands.payment-account.set', { brandId, paymentAccountId: sellerId }), 'choose the seller for Harbor Digital');
}, 180_000);
afterAll(async () => { await h?.close(); });

async function createPlan(name: string, price: number, percentOff: number) {
  const plan = ok<{ id: string }>(await rest(h).call('client-plans.create', {
    brandId, name, price: usd(price), interval: 'month', setupFee: usd(5),
  }), 'create the monthly offer');
  ok(await rest(h).call('client-plans.coupons.create', {
    clientPlanId: plan.id, code: 'WELCOME', percentOff, months: 2,
  }), 'discount the first two months');
  return plan.id;
}

type Subscription = { id: string; price: ReturnType<typeof usd>; status: string; coupon: { monthsLeft: number } | null };

async function subscription(subAccountId: string) {
  const seatSummary = ok<{ subscription: Subscription | null }>(await rest(h).call('client-plans.seats.get', { subAccountId }), 'read current billing');
  if (!seatSummary.subscription) throw new Error('The business has no subscription');
  return seatSummary.subscription;
}

function providerPrice(kind: 'subscription' | 'checkout', id: string) {
  const found = [...h.fakes.payments.subscriptions.values()].filter(row => row.reference.kind === kind && row.reference.id === id);
  expect(found).toHaveLength(1);
  return found[0]!.price;
}

async function override(subAccountId: string, dollars: number | null) {
  ok(await rest(h).call('client-plans.price-override.set', { subAccountId, price: dollars === null ? null : usd(dollars) }), 'change the next renewal price for one business');
}

async function paid(subscriptionId: string, amount: number) {
  ok(await deliver(h, sellerId, { type: 'payment.succeeded', data: { subscriptionId, paymentId: randomUUID(), ...usd(amount) } }), 'receive the signed payment');
}

async function assign(planId: string, subAccountId: string, coupon: boolean) {
  return ok<{ subscription: Subscription }>(await rest(h).call('client-plans.assign', {
    clientPlanId: planId, subAccountId, ...(coupon ? { couponCode: 'WELCOME' } : {}),
  }), 'assign the monthly offer to an existing business').subscription;
}

it('restores the public buyer’s agreed 99 after an override and its free months finish, while a new business buys at 198', async () => {
  const planId = await createPlan('Maple workshop monthly', 99, 100);
  const company = 'Maple Chair Repairs';
  const checkout = ok<{ checkoutId: string; amountDue: ReturnType<typeof usd> }>(
    await h.anonymous('Harbor Digital').driver('rest').call('client-plans.checkout', {
      clientPlanId: planId, businessName: company, email: 'office@maple-repairs.example', couponCode: 'WELCOME',
    }), 'open the public offer for the workshop');
  expect(checkout.amountDue).toEqual(usd(5));
  ok(await deliver(h, sellerId, { type: 'payment.succeeded', data: { checkoutId: checkout.checkoutId, paymentId: randomUUID(), ...usd(5) } }), 'pay the setup fee');
  await h.engine?.settle();
  const clients = ok<{ clients: { id: string; name: string }[] }>(await rest(h).call('clients.list', { q: company }), 'find the newly provisioned business').clients;
  expect(clients.map(client => client.name)).toEqual([company]);
  const subAccountId = clients[0]!.id;
  const current = await subscription(subAccountId);
  expect(current).toMatchObject({ status: 'active', price: usd(0), coupon: { monthsLeft: 1 } });
  expect(providerPrice('checkout', checkout.checkoutId)).toEqual(usd(99));

  ok(await rest(h).call('client-plans.update', { id: planId, price: usd(198) }), 'raise future offers');
  const other = await assign(planId, h.world.subAccount('Birch').id, false);
  expect(providerPrice('subscription', other.id)).toEqual(usd(198));
  await override(subAccountId, 139);
  expect(providerPrice('checkout', checkout.checkoutId)).toEqual(usd(139));
  await override(subAccountId, null);
  expect.soft(providerPrice('checkout', checkout.checkoutId)).toEqual(usd(99));
  expect(await subscription(subAccountId)).toMatchObject({ id: current.id, price: usd(0), coupon: { monthsLeft: 1 } });

  await paid(current.id, 0);
  expect(await subscription(subAccountId)).toMatchObject({ id: current.id, price: usd(99), coupon: { monthsLeft: 0 } });
  expect(providerPrice('subscription', other.id)).toEqual(usd(198));
}, 120_000);

it.each([
  { business: 'Acme', base: 79, percent: 100, discounted: 0 },
  { business: 'Cedar', base: 120, percent: 25, discounted: 90 },
])('keeps the original base when an assigned $business coupon expires while its price override is active', async ({ business, base, percent, discounted }) => {
  const planId = await createPlan(business + ' workshop monthly', base, percent);
  const subAccountId = h.world.subAccount(business).id;
  const started = await assign(planId, subAccountId, true);
  expect(started).toMatchObject({ status: 'awaiting-payment', price: usd(discounted), coupon: { monthsLeft: 2 } });
  expect(providerPrice('subscription', started.id)).toEqual(usd(base));
  await paid(started.id, 5 + discounted);
  expect(await subscription(subAccountId)).toMatchObject({ status: 'active', coupon: { monthsLeft: 1 } });
  ok(await rest(h).call('client-plans.update', { id: planId, price: usd(base * 2) }), 'change new offers');
  await override(subAccountId, 160);
  await paid(started.id, 160 * (100 - percent) / 100);
  expect(await subscription(subAccountId)).toMatchObject({ price: usd(160), coupon: { monthsLeft: 0 } });
  expect(providerPrice('subscription', started.id)).toEqual(usd(160));
  await override(subAccountId, null);
  expect.soft(providerPrice('subscription', started.id)).toEqual(usd(base));
  expect(await subscription(subAccountId)).toMatchObject({ id: started.id, price: usd(base), coupon: { monthsLeft: 0 } });
}, 120_000);

it('recovers the earlier public and unambiguous assigned prices and keeps an explicit price for an ambiguous old sale', async () => {
  const seller = rest(h);
  const pubPlan = await createPlan('Historical public workshop', 99, 100);
  const pubName = 'Eastgate Price Archive';
  const sale = ok<{ checkoutId: string; amountDue: ReturnType<typeof usd> }>(await h.anonymous('Harbor Digital').driver('rest').call('client-plans.checkout', {
    clientPlanId: pubPlan, businessName: pubName, email: 'desk@eastgate-archive.example', couponCode: 'WELCOME',
  }), 'open the historical checkout');
  expect(sale.amountDue).toEqual(usd(5));
  await h.clock.advance(60_000);
  ok(await seller.call('client-plans.update', { id: pubPlan, price: usd(198) }), 'edit the public offer after checkout');
  ok(await deliver(h, sellerId, { type: 'payment.succeeded', data: { checkoutId: sale.checkoutId, paymentId: randomUUID(), ...usd(5) } }), 'receive the original public payment');
  await h.engine?.settle();
  const clients = ok<{ clients: { id: string }[] }>(await seller.call('clients.list', { q: pubName }), 'open the historical buyer').clients;
  expect(clients).toHaveLength(1);
  const publicBusiness = clients[0]!.id;
  const publicSubscription = await subscription(publicBusiness);

  async function oldAssignment(name: string, changeBefore: boolean) {
    const planId = await createPlan(name, 79, 100);
    const business = ok<{ id: string }>(await seller.call('clients.create', { name, brandId, timeZone: 'Europe/London' }), 'open a new business for the historical assignment').id;
    await h.clock.advance(60_000);
    if (changeBefore) {
      ok(await seller.call('client-plans.update', { id: planId, price: usd(89) }), 'list a second possible price before the offer was accepted');
      await h.clock.advance(60_000);
    }
    const assigned = await assign(planId, business, true);
    await paid(assigned.id, 5);
    await h.clock.advance(60_000);
    ok(await seller.call('client-plans.update', { id: planId, price: usd(158) }), 'change the offer after assignment');
    return { id: assigned.id, business };
  }
  const certain = await oldAssignment('Hill Street Repairs', false);
  const uncertain = await oldAssignment('Garden Lane Repairs', true);
  await override(uncertain.business, 140);

  const migration = await readFile(new URL('../../packages/modules/account/migrations/0068_client_plan_coupon_prices.sql', import.meta.url), 'utf8');
  const repair = migration.slice(migration.indexOf('WITH quoted AS ('), migration.indexOf('CREATE FUNCTION public.account_keep_coupon_prices'));
  if (!repair.startsWith('WITH quoted AS (') || !repair.includes('UPDATE public.plan_subscriptions')) throw new Error('Could not find the one-time coupon price repair');
  const db = await h.pools.migrator.connect();
  const ids = [publicSubscription.id, certain.id, uncertain.id];
  try {
    await db.query('BEGIN');
    const simulated = await db.query('UPDATE plan_subscriptions SET coupon_prices=NULL WHERE id=ANY($1::uuid[])', [ids]);
    expect(simulated.rowCount).toBe(3);
    await db.query(repair);
    const results = await db.query<{ id: string; coupon_prices: unknown }>('SELECT id, coupon_prices FROM plan_subscriptions WHERE id=ANY($1::uuid[])', [ids]);
    const prices = new Map(results.rows.map(row => [row.id, row.coupon_prices]));
    expect(ids.map(id => prices.get(id))).toEqual([
      { base: usd(99), discounted: usd(0) }, { base: usd(79), discounted: usd(0) }, null,
    ]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }

  await override(publicBusiness, 140);
  await override(publicBusiness, null);
  expect(providerPrice('checkout', sale.checkoutId)).toEqual(usd(99));
  await override(certain.business, 140);
  await override(certain.business, null);
  expect(providerPrice('subscription', certain.id)).toEqual(usd(79));

  const refused = await seller.call('client-plans.price-override.set', { subAccountId: uncertain.business, price: null });
  expect(refused).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  expect(await subscription(uncertain.business)).toMatchObject({ price: usd(140) });
  expect(providerPrice('subscription', uncertain.id)).toEqual(usd(140));
  await override(uncertain.business, 129);
  expect(await subscription(uncertain.business)).toMatchObject({ price: usd(129) });
  expect(providerPrice('subscription', uncertain.id)).toEqual(usd(129));
}, 150_000);

it('gives the agency a review link for an expired unprovable renewal and clears it only after the seller accepts the replacement', async () => {
  const agency = rest(h);
  const name = 'Juniper Motor Works';
  const business = ok<{ id: string }>(await agency.call('clients.create', { name, brandId, timeZone: 'Europe/London' }), 'create a separate workspace').id;
  const plan = await createPlan('Juniper legacy monthly', 79, 100);
  await h.clock.advance(60_000);
  ok(await agency.call('client-plans.update', { id: plan, price: usd(89) }), 'change the public price before the assignment');
  await h.clock.advance(60_000);
  const old = await assign(plan, business, true);
  await paid(old.id, 5);
  await paid(old.id, 0);
  expect(await subscription(business)).toMatchObject({ status: 'active', coupon: { monthsLeft: 0 } });
  const receipts = () => h.pools.migrator.query<{ id: string; amount: string }>(
    'SELECT id, amount_micros::text AS amount FROM plan_payments WHERE subscription_id=$1 ORDER BY id', [old.id],
  );
  const settled = (await receipts()).rows;
  expect(settled).toHaveLength(2);

  await h.pools.migrator.query('UPDATE plan_subscriptions SET coupon_prices=NULL WHERE id=$1', [old.id]);
  const migration = await readFile(new URL('../../packages/modules/account/migrations/0068_client_plan_coupon_prices.sql', import.meta.url), 'utf8');
  const start = migration.indexOf('WITH quoted AS (');
  const end = migration.indexOf('CREATE FUNCTION public.account_keep_coupon_prices');
  if (start < 0 || end <= start) throw new Error('Could not identify the coupon upgrade data repair');
  await h.pools.migrator.query(migration.slice(start, end));
  await h.engine?.settle();

  const review = async () => ok<{ items: { title: string; detail: string; fix: { url: string }; about: { id: string } | null }[] }>(
    await agency.call('needs-attention.list', { wholeAccount: true }), 'read agency subscription reviews',
  ).items.filter(item => item.about?.id === old.id && /coupon/i.test(item.title));
  await expect.poll(review).toHaveLength(1);
  const pending = await review();
  expect(pending[0]?.fix.url).toBe('/agency/clients/' + business + '?tab=plan');
  expect(pending[0]?.detail).toMatch(/provider/i);
  const readiness = async (ready: boolean) => ok(await deliver(h, sellerId, { type: 'account.updated', data: {
    ready, requirements: ready ? [] : ['bank details'], lossesCarriedBy: 'provider',
  } }), 'change the synthetic seller readiness');
  await readiness(false);
  try {
    const blocked = await agency.call('client-plans.price-override.set', { subAccountId: business, price: usd(92) });
    expect(blocked.ok).toBe(false);
    expect(await review()).toHaveLength(1);
  } finally {
    await readiness(true);
  }
  await override(business, 92);
  await h.engine?.settle();
  await expect.poll(review).toHaveLength(0);
  expect(providerPrice('subscription', old.id)).toEqual(usd(92));
  expect((await receipts()).rows).toEqual(settled);
}, 120_000);

it('reopens the unpaid assignment at its original checkout with the agreed coupon', async () => {
  const agency = rest(h);
  const business = ok<{ id: string }>(await agency.call('clients.create', {
    name: 'Maple Bike Works', brandId, timeZone: 'Europe/London',
  }), 'open the client workspace').id;
  const plan = await createPlan('Maple bike workshop', 99, 25);
  const open = async (includeCoupon: boolean) => ok<{ subscription: Subscription; paymentRequestUrl: string }>(
    await agency.call('client-plans.assign', { clientPlanId: plan, subAccountId: business, ...(includeCoupon ? { couponCode: 'WELCOME' } : {}) }),
    'request the payment page for this same assignment',
  );
  const original = await open(true);
  expect(original.subscription).toMatchObject({ status: 'awaiting-payment', price: usd(74.25), coupon: { monthsLeft: 2 } });
  expect(typeof original.paymentRequestUrl).toBe('string');
  const hosted = () => [...h.fakes.payments.subscriptions.values()].find(s => s.reference.kind === 'subscription' && s.reference.id === original.subscription.id);
  const page = hosted()?.page;
  expect(page).toBeTruthy();
  ok(await agency.call('client-plans.update', { id: plan, price: usd(198) }), 'raise offers for subsequent buyers');
  for (const includeCoupon of [false, true]) {
    const again = await open(includeCoupon);
    expect(again.subscription.id).toBe(original.subscription.id);
    expect(again.paymentRequestUrl === original.paymentRequestUrl).toBe(true);
    expect(hosted()?.page?.id).toBe(page?.id);
    expect(hosted()?.price).toEqual(usd(99));
  }
  const count = await h.pools.migrator.query<{ count: number }>('SELECT count(*)::int AS count FROM plan_subscriptions WHERE sub_account_id=$1', [business]);
  expect(count.rows[0]?.count).toBe(1);
}, 120_000);
