// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver } from './attack-payments.ts';
import { paidPlan, subscriptionOf } from './reseller-plan-fixture.ts';

it('rolls back a historical worker’s incomplete restart and accepts the same event once through the current provider handler', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    await paidPlan(h, { business: 'Acme' });
    const original = await subscriptionOf(h, 'Acme');
    if (!original) throw new Error('The original paid plan is missing');
    const business = h.world.subAccount('Acme').id;
    const buyer = rest(h, 'Acme Owner', 'Acme');
    const target = { subAccountId: business, subscriptionId: original.id };
    ok(await buyer.call('client-plans.cancel', target), 'end the original paid term');
    ok(await deliver(h, original.paymentAccountId, { type: 'subscription.updated', data: { subscriptionId: original.id, status: 'canceled' } }), 'pause the business at term end');
    const restarted = ok<{ subscription: { id: string } }>(await buyer.call('client-plans.restart', target), 'start a replacement checkout');
    const subscription = restarted.subscription.id;
    const paid = { id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: {
      subscriptionId: subscription, paymentId: 'pay_' + randomUUID(), amountMicros: original.price.amountMicros, currency: original.price.currency,
    } };

    const connection = await h.pools.migrator.connect();
    try {
      await connection.query('BEGIN');
      const ledger = await connection.query(`INSERT INTO plan_payments
        (account_id,sub_account_id,id,subscription_id,subscription_kind,provider,event_id,kind,provider_payment_id,amount_micros,currency,payment_account_id)
        SELECT account_id,sub_account_id,gen_random_uuid(),$1,subscription_kind,provider,$2,'paid',$3,$4,$5,payment_account_id
        FROM plan_payments WHERE subscription_id=$6 AND kind='paid' LIMIT 1`,
      [subscription, paid.id, paid.data.paymentId, paid.data.amountMicros, paid.data.currency, original.id]);
      expect(ledger.rowCount).toBe(1);
      await expect(connection.query("UPDATE plan_subscriptions SET status='active' WHERE id=$1", [subscription])).rejects.toMatchObject({ code: '40001' });
    } finally {
      await connection.query('ROLLBACK');
      connection.release();
    }
    const payments = async () => (await h.pools.migrator.query<{ event_id: string }>('SELECT event_id FROM plan_payments WHERE subscription_id=$1', [subscription])).rows;
    expect(await payments()).toEqual([]);
    expect(await subscriptionOf(h, 'Acme')).toMatchObject({ id: subscription, status: 'awaiting-payment' });
    const reloaded = async () => ok<{ pausedAt: string | null }>(await rest(h).call('clients.get', { id: business }), 'read the same business').pausedAt;
    expect(await reloaded()).toBeTruthy();
    ok(await deliver(h, original.paymentAccountId, paid), 'redeliver the same checkout payment through a compatible worker');
    ok(await deliver(h, original.paymentAccountId, paid), 'acknowledge its signed duplicate');
    expect(await reloaded()).toBeNull();
    expect(await subscriptionOf(h, 'Acme')).toMatchObject({ id: subscription, status: 'active' });
    expect(await payments()).toEqual([{ event_id: paid.id }]);
    const receipt = await h.pools.migrator.query('SELECT restart_activation_event FROM plan_subscriptions WHERE id=$1', [subscription]);
    expect(receipt.rows).toEqual([{ restart_activation_event: paid.id }]);
  } finally { await h.close(); }
}, 150_000);
