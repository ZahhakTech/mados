// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { deliver } from './attack-payments.ts';
import { OWNER, ok, rest } from './attack-account.ts';

it('recovers the provider’s first per-seat quote after losing a commit while a price and a real team assignment change', async () => {
  const h = await boot({ engine: true });
  try {
    const owner = rest(h, OWNER);
    const buyer = rest(h, 'Acme Owner', 'Acme');
    const id = h.world.subAccount('Acme').id;
    const brand = h.world.brand('Harbor Digital');
    const price = { currency: 'USD', amountMicros: 99_000_000 };
    const account = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), 'connect synthetic seller').account;
    ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'verify synthetic seller');
    ok(await owner.call('brands.payment-account.set', { brandId: brand.id, paymentAccountId: account.id }), 'select seller');
    const plan = ok<{ id: string }>(await owner.call('client-plans.create', {
      brandId: brand.id, name: 'Original Studio team', price, perSeat: true, interval: 'month', trialDays: 0,
    }), 'publish a real per-seat plan');
    const first = ok<{ subscription: { id: string } }>(await owner.call('client-plans.assign', { subAccountId: id, clientPlanId: plan.id }), 'assign per-seat plan').subscription;
    const target = { subAccountId: id, subscriptionId: first.id };
    const provisioned = [...h.fakes.payments.subscriptions.values()].find(p => p.reference.id === first.id);
    if (!provisioned) throw new Error('No corresponding provider checkout for the original subscription');
    const payment = (subscriptionId: string, quantity: number) => ({ id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: {
      subscriptionId, paymentId: 'pay_' + randomUUID(), currency: price.currency, amountMicros: quantity * price.amountMicros,
    } });
    ok(await deliver(h, account.id, payment(first.id, provisioned.quantity)), 'fund the original per-seat workspace');
    const contact = ok<{ id: string }>(await buyer.call('contacts.create', { firstName: 'Present before the restart' }), 'place a record in the business');
    ok(await buyer.call('client-plans.cancel', target), 'cancel the original subscription');
    ok(await deliver(h, account.id, { type: 'subscription.updated', data: { subscriptionId: first.id, status: 'canceled' } }), 'reach the paid period end');
    const before = new Set(h.fakes.payments.subscriptions.keys());
    const replacements = () => [...h.fakes.payments.subscriptions].filter(([key]) => !before.has(key)).map(([, page]) => page);
    const countUsers = async () => {
      const result = await h.pools.migrator.query<{ users: number }>('SELECT users FROM account_plan_seats($1,$2)', [h.world.account('Harbor').id, id]);
      return result.rows[0]!.users;
    };
    const originalUsers = await countUsers();
    expect(originalUsers).toBeGreaterThan(1);
    h.loseCommit('client-plans.restart');
    const lost = await buyer.call('client-plans.restart', target);
    expect(lost.ok).toBe(false);
    expect(replacements()).toHaveLength(1);
    const quoted = structuredClone(replacements()[0]!);
    expect(quoted).toMatchObject({ name: 'Original Studio team', price, quantity: originalUsers, interval: 'month', providerAccountId: provisioned.providerAccountId });
    const quoteTable = await h.pools.migrator.query<{ present: boolean }>("SELECT to_regclass('public.client_plan_restart_quotes') IS NOT NULL AS present");
    const storedBefore = quoteTable.rows[0]!.present ? (await h.pools.migrator.query<{ quote: { returnUrl: string } }>(
      'SELECT quote FROM client_plan_restart_quotes WHERE account_id=$1 AND sub_account_id=$2 AND subscription_id=$3',
      [h.world.account('Harbor').id, id, quoted.reference.id],
    )).rows : [];
    ok(await owner.call('client-plans.update', { id: plan.id, name: 'New Studio team', price: { ...price, amountMicros: 198_000_000 } }), 'change the catalogue before the retry');
    ok(await owner.call('users.reach.set', { userId: h.world.user('Acme User').id, reach: { subAccountIds: [h.world.subAccount('Birch').id] } }), 'move one active team member to another assigned business');
    expect(await countUsers()).toBe(originalUsers - 1);
    type Again = { subscription: { id: string; price: typeof price }; paymentRequestUrl: string };
    const attempts = await Promise.all([buyer.call('client-plans.restart', target), buyer.call('client-plans.restart', target)]);
    const [left, right] = attempts.map(a => ok<Again>(a, 'recover the accepted checkout'));
    expect(right).toEqual(left);
    expect(left!.subscription.id).toBe(quoted.reference.id);
    expect(left!.subscription.price).toEqual(price);
    expect(replacements()).toEqual([quoted]);
    type Card = { planName: string; interval: string; quantity: number; status: string; unitPrice: typeof price };
    const card = async () => ok<{ subscription: Card }>(await buyer.call('client-plans.subscription.get', {}), 'read the billing card').subscription;
    expect(await card()).toMatchObject({ planName: quoted.name, interval: quoted.interval, quantity: originalUsers, unitPrice: price, status: 'awaiting-payment' });
    expect(storedBefore).toHaveLength(1);
    const saved = storedBefore[0]!.quote;
    expect(new URL(saved.returnUrl).pathname).toBe('/s/' + id + '/settings/billing');
    expect(saved).toMatchObject({ name: quoted.name, price, quantity: quoted.quantity, interval: 'month', paymentAccountId: account.id });
    const local = await h.pools.migrator.query<{ restart_quote: unknown }>('SELECT restart_quote FROM plan_subscriptions WHERE sub_account_id=$1 AND id=$2', [id, quoted.reference.id]);
    expect(local.rows).toEqual([{ restart_quote: saved }]);
    const waiting = await h.pools.migrator.query('SELECT 1 FROM client_plan_restart_quotes WHERE sub_account_id=$1 AND subscription_id=$2', [id, quoted.reference.id]);
    expect(waiting.rowCount).toBe(0);
    const paid = payment(quoted.reference.id, quoted.quantity);
    ok(await deliver(h, account.id, paid), 'pay the original price and number of seats');
    ok(await deliver(h, account.id, paid), 'redeliver the signed receipt');
    expect(await card()).toMatchObject({ status: 'active', unitPrice: price });
    expect(ok<{ id: string }>(await buyer.call('contacts.get', { id: contact.id }), 'restore the same business').id).toBe(contact.id);
    const receipts = await h.pools.migrator.query<{ amount: string }>("SELECT amount_micros::text AS amount FROM plan_payments WHERE subscription_id=$1 AND kind='paid'", [quoted.reference.id]);
    expect(receipts.rows).toEqual([{ amount: String(originalUsers * price.amountMicros) }]);
  } finally { await h.close(); }
}, 150_000);
