// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { stripeProvider } from '@mados/payment-providers/stripe';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => { h = await boot({ template: await acceptanceTemplate(), engine: true }); }, 180_000);
afterAll(async () => { await h?.close(); });

type Sub = { id: string; subAccountId: string; currentPeriodEnd: string | null; coupon: { monthsLeft: number } | null };

async function buy(business: string) {
  const seller = rest(h);
  const brandId = h.world.brand('Harbor Digital').id;
  const account = ok<{ account: { id: string } }>(await seller.call('payments.accounts.connect', { provider: 'fake', label: business + ' processor' }), 'connect a separate test seller').account.id;
  ok(await deliver(h, account, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'ready the test account');
  ok(await seller.call('brands.payment-account.set', { brandId, paymentAccountId: account }), 'select the seller for future sales');
  const plan = ok<{ id: string }>(await seller.call('client-plans.create', { brandId, name: business + ' workshop', interval: 'month', price: usd(120) }), 'offer the workshop membership');
  ok(await seller.call('client-plans.coupons.create', { clientPlanId: plan.id, code: 'HALF', percentOff: 50, months: 4 }), 'discount four monthly payments');
  const subAccountId = h.world.subAccount(business).id;
  const sub = ok<{ subscription: Sub }>(await seller.call('client-plans.assign', { subAccountId, clientPlanId: plan.id, couponCode: 'HALF' }), 'start a discounted membership').subscription;
  return { account, sub };
}

async function state(sub: Sub) {
  const summary = ok<{ subscription: Sub }>(await rest(h).call('client-plans.seats.get', { subAccountId: sub.subAccountId }), 'read the paid-through date and coupon');
  return { end: summary.subscription.currentPeriodEnd, months: summary.subscription.coupon?.monthsLeft };
}

async function net() {
  const month = new Date(h.clock.now()).toISOString().slice(0, 7);
  const revenue = ok<{ net: ReturnType<typeof usd>[] }>(await rest(h).call('revenue.get', { month }), 'read the current month of agency revenue');
  return revenue.net.find(line => line.currency === 'USD')?.amountMicros ?? 0;
}

async function receipts(subscriptionId: string) {
  const result = await h.pools.migrator.query<{ id: string; amount: string }>(
    "SELECT provider_payment_id AS id, amount_micros::text AS amount FROM plan_payments WHERE subscription_id=$1 AND kind='paid' ORDER BY provider_payment_id", [subscriptionId]);
  return result.rows;
}

it('counts one paid Stripe invoice once across two signed notifications and still records the next real payment', async () => {
  const { account, sub } = await buy('Acme');
  const invoicePayments = new Map([['in_workshopJune', 'pi_workshopJune'], ['in_workshopJuly', 'pi_workshopJuly']]);
  const requests: string[] = [];
  const adapter = stripeProvider({
    apiBase: 'https://stripe-provider.example', secretKey: 'sk_test_workshop', publishableKey: 'pk_test_workshop',
    hookBase: 'https://workshop-hooks.example', eventSecret: 'local-event-fixture', linkKey: new Uint8Array(32),
    now: () => h.clock.now(),
    fetch: (address, init) => {
      const url = new URL(address);
      expect(url.origin).toBe('https://stripe-provider.example');
      expect(url.pathname).toBe('/v1/invoice_payments');
      expect(init.method).toBe('GET');
      const invoice = url.searchParams.get('invoice');
      if (!invoice || !invoicePayments.has(invoice)) throw new Error('The synthetic Stripe API has no such invoice');
      requests.push(invoice);
      return Promise.resolve(Response.json({ data: [{ status: 'paid', payment: { payment_intent: invoicePayments.get(invoice) } }] }));
    },
  });
  async function send(invoice: string, days: number) {
    const evt = { id: 'evt_' + randomUUID(), type: 'invoice.paid', livemode: false, account: 'acct_workshop', data: { object: {
      id: invoice, currency: 'usd', amount_paid: 6000, billing_reason: 'subscription_cycle',
      parent: { subscription_details: { subscription: 'sub_workshop', metadata: { mados_subscription: sub.id } } },
      lines: { data: [{ period: { end: Math.floor(h.clock.now() / 1000) + days * 86_400 } }] },
    } } };
    const incoming = await adapter.readEvent(evt, 'connect');
    if (!incoming) throw new Error('The signed Stripe invoice was ignored');
    expect(incoming).toMatchObject({ providerAccountId: 'acct_workshop', event: { id: evt.id, type: 'payment.succeeded', data: { paymentId: invoicePayments.get(invoice), amountMicros: usd(60).amountMicros } } });
    ok(await deliver(h, account, incoming.event), 'deliver the translated Stripe payment through the signed product ingress');
  }

  const before = await net();
  const outgoing = { charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length };
  await send('in_workshopJune', 30);
  const first = await state(sub);
  expect(first.months).toBe(3);
  expect(await net()).toBe(before + usd(60).amountMicros);
  await send('in_workshopJune', 30);
  expect.soft(await state(sub)).toEqual(first);
  expect.soft(await net()).toBe(before + usd(60).amountMicros);
  expect.soft(await receipts(sub.id)).toEqual([{ id: 'pi_workshopJune', amount: '60000000' }]);
  await send('in_workshopJuly', 60);
  expect.soft((await state(sub)).months).toBe(2);
  expect.soft(await net()).toBe(before + usd(120).amountMicros);
  expect.soft(await receipts(sub.id)).toEqual([{ id: 'pi_workshopJuly', amount: '60000000' }, { id: 'pi_workshopJune', amount: '60000000' }]);
  expect(requests).toEqual(['in_workshopJune', 'in_workshopJune', 'in_workshopJuly']);
  expect({ charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length }).toEqual(outgoing);
}, 120_000);

it('preserves the paid period without a period-end timestamp and permits the same ID from two separate sellers', async () => {
  const first = await buy('Birch');
  const second = await buy('Cedar');
  expect(first.account).not.toBe(second.account);
  const paymentId = 'shared-processor-payment';
  const payment = (sale: typeof first, id: string) => deliver(h, sale.account, {
    id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { subscriptionId: sale.sub.id, paymentId: id, ...usd(60) },
  });
  const before = await net();
  ok(await payment(first, paymentId), 'first seller payment');
  const initial = await state(first.sub);
  expect(initial.months).toBe(3);
  ok(await payment(first, paymentId), 'another notification for the first seller’s existing receipt');
  expect.soft(await state(first.sub)).toEqual(initial);
  ok(await payment(second, paymentId), 'independent payment with the same outside ID at a different seller');
  expect.soft((await state(second.sub)).months).toBe(3);
  ok(await payment(first, 'second-workshop-payment'), 'a new paid period for the first seller');
  expect.soft((await state(first.sub)).months).toBe(2);
  expect.soft((await receipts(first.sub.id)).map(row => row.id)).toEqual(['second-workshop-payment', paymentId]);
  expect.soft((await receipts(second.sub.id)).map(row => row.id)).toEqual([paymentId]);
  expect(await net()).toBe(before + usd(180).amountMicros);
}, 120_000);

it('keeps the seller and the single receipt as a public purchase becomes an active subscription', async () => {
  const agency = rest(h);
  const brandId = h.world.brand('Harbor Digital').id;
  const account = ok<{ account: { id: string } }>(await agency.call('payments.accounts.connect', { provider: 'fake' }), 'connect the checkout seller').account.id;
  ok(await deliver(h, account, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'ready the checkout seller');
  ok(await agency.call('brands.payment-account.set', { brandId, paymentAccountId: account }), 'use the seller on this brand');
  const plan = ok<{ id: string }>(await agency.call('client-plans.create', { brandId, name: 'Harbor monthly membership', interval: 'month', price: usd(59) }), 'publish the membership');
  const checkout = ok<{ checkoutId: string }>(await h.anonymous('Harbor Digital').driver('rest').call('client-plans.checkout', {
    clientPlanId: plan.id, email: 'buyer@harbor-market.example', businessName: 'Harbor Market',
  }), 'open public checkout');
  const before = await net();
  const paymentId = 'pay_' + randomUUID();
  ok(await deliver(h, account, { type: 'payment.succeeded', data: { checkoutId: checkout.checkoutId, paymentId, ...usd(59) } }), 'settle the public checkout');
  const business = ok<{ clients: { id: string }[] }>(await agency.call('clients.list', { q: 'Harbor Market' }), 'find the purchased workspace').clients[0];
  if (!business) throw new Error('No workspace followed the paid checkout');
  const sub = ok<{ subscription: Sub }>(await agency.call('client-plans.seats.get', { subAccountId: business.id }), 'read the active membership').subscription;
  const sellers = await h.pools.migrator.query('SELECT payment_account_id FROM plan_payments WHERE subscription_id=$1 AND provider_payment_id=$2', [sub.id, paymentId]);
  expect.soft(sellers.rows).toEqual([{ payment_account_id: account }]);
  ok(await deliver(h, account, { type: 'payment.succeeded', data: { subscriptionId: sub.id, paymentId, ...usd(59) } }), 'confirm the same purchase by subscription');
  expect.soft(await receipts(sub.id)).toEqual([{ id: paymentId, amount: '59000000' }]);
  expect.soft(await net()).toBe(before + usd(59).amountMicros);
  ok(await deliver(h, account, { type: 'payment.succeeded', data: { subscriptionId: sub.id, paymentId: 'renew_' + randomUUID(), ...usd(59) } }), 'collect the next genuine renewal');
  expect(await receipts(sub.id)).toHaveLength(2);
  expect(await net()).toBe(before + usd(118).amountMicros);
}, 120_000);
