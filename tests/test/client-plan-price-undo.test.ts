// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { entryOf, ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';
import { subscriptionOf } from './reseller-plan-fixture.ts';

let h: Harness;
let planId: string;
let paymentAccountId: string;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const seller = rest(h);
  const brandId = h.world.brand('Harbor Digital').id;
  paymentAccountId = ok<{ account: { id: string } }>(await seller.call('payments.accounts.connect', { provider: 'fake' }), 'connect the test seller').account.id;
  ok(await deliver(h, paymentAccountId, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'confirm provider readiness');
  ok(await seller.call('brands.payment-account.set', { brandId, paymentAccountId }), 'select the seller for this Brand');
  planId = ok<{ id: string }>(await seller.call('client-plans.create', {
    name: 'Workshop monthly', brandId, price: usd(99), interval: 'month', seats: 5, perSeat: true,
  }), 'publish a five-seat monthly plan').id;
}, 240_000);
afterAll(async () => { await h?.close(); });

async function assign(business: string) {
  const subAccountId = h.world.subAccount(business).id;
  const assigned = ok<{ subscription: { id: string; status: string } }>(await rest(h).call('client-plans.assign', { clientPlanId: planId, subAccountId }), 'assign plan to ' + business);
  expect(assigned.subscription.status).toBe('awaiting-payment');
  return { subAccountId, id: assigned.subscription.id };
}

function providerTerms(id: string) {
  const subscription = [...h.fakes.payments.subscriptions.values()].find(s => s.reference.kind === 'subscription' && s.reference.id === id);
  if (!subscription) throw new Error('The payment provider has no matching subscription');
  return { providerAccountId: subscription.providerAccountId, pageId: subscription.page?.id, reference: subscription.reference, price: subscription.price, quantity: subscription.quantity, timing: subscription.changed, interval: subscription.interval, ended: subscription.ended };
}

async function undo(entryId: string) {
  return ok<{ entryId: string }>(await rest(h).call('activity-log.undo', { entryId }), 'undo the Activity entry').entryId;
}

it('Undo and Redo keep the business Billing price and each provider renewal seat in agreement', async () => {
  const buyer = await assign('Acme');
  const neighbor = await assign('Birch');
  const expected = providerTerms(buyer.id);
  const other = providerTerms(neighbor.id);
  expect(expected).toMatchObject({ price: usd(99), interval: 'month', quantity: 5 });
  ok(await deliver(h, paymentAccountId, {
    type: 'payment.succeeded', data: { subscriptionId: buyer.id, paymentId: randomUUID(), currency: 'USD', amountMicros: expected.price.amountMicros * expected.quantity },
  }), 'receive the signed payment for five seats');
  expect((await subscriptionOf(h, 'Acme'))?.status).toBe('active');
  const beforeMoney = { charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length, pages: h.fakes.payments.subscriptions.size };
  const seller = rest(h);
  const override = await seller.call('client-plans.price-override.set', { subAccountId: buyer.subAccountId, price: usd(139) });
  const raised = entryOf(override, 'set next renewal to 139 per seat');
  expect(providerTerms(buyer.id)).toEqual({ ...expected, price: usd(139), timing: 'renewal' });
  const reversed = await undo(raised);
  const page = await (await h.browser()).page({ as: 'Acme Owner', subAccount: 'Acme' });
  try {
    await page.goto('/s/' + buyer.subAccountId + '/settings/billing');
    const billing = page.getByTestId('client-plan-billing');
    await billing.waitFor();
    expect(await billing.innerText()).toContain('$99.00');
    expect(providerTerms(buyer.id)).toEqual({ ...expected, timing: 'renewal' });
    await undo(reversed);
    await page.reload();
    await billing.waitFor();
    expect(await billing.innerText()).toContain('$139.00');
    expect(providerTerms(buyer.id)).toEqual({ ...expected, price: usd(139), timing: 'renewal' });
    expect(providerTerms(neighbor.id)).toEqual(other);
    expect({ charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length, pages: h.fakes.payments.subscriptions.size }).toEqual(beforeMoney);
  } finally { await page.context().close(); }
}, 120_000);

it('an awaiting-payment override and its Undo leave the original hosted page unchanged', async () => {
  const pending = await assign('Cedar');
  const originalPage = providerTerms(pending.id);
  expect(originalPage.timing).toBeNull();
  const changed = await rest(h).call('client-plans.price-override.set', { subAccountId: pending.subAccountId, price: usd(149) });
  const entry = entryOf(changed, 'set a special price before the first payment');
  expect((await subscriptionOf(h, 'Cedar'))?.price).toEqual(usd(149));
  expect(providerTerms(pending.id)).toEqual(originalPage);
  await undo(entry);
  expect(await subscriptionOf(h, 'Cedar')).toMatchObject({ status: 'awaiting-payment', price: usd(99) });
  expect(providerTerms(pending.id)).toEqual(originalPage);
}, 120_000);

