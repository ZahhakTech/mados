// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { paidPlan, subscriptionOf } from './reseller-plan-fixture.ts';
import { deliver } from './attack-payments.ts';
import { rest, ok } from './attack-account.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await paidPlan(h, { business: 'Acme' });
}, 240_000);
afterAll(async () => { await h?.close(); });

it('keeps the paid period before cancellation takes effect and restores the same workspace after a new paid checkout', async () => {
  const buyer = rest(h, 'Acme Owner', 'Acme');
  const admin = rest(h, 'Acme Admin', 'Acme');
  const subAccountId = h.world.subAccount('Acme').id;
  const original = await subscriptionOf(h, 'Acme');
  if (!original || original.currentPeriodEnd === null) throw new Error('Expected a paid first period');
  const target = { subAccountId, subscriptionId: original.id };
  const standing = async () => ok<{ pausedAt: string | null }>(await rest(h).call('clients.get', { id: subAccountId }), 'read the business standing');
  const contact = ok<{ id: string }>(await buyer.call('contacts.create', { firstName: 'Kept after restart' }), 'create a record in the paid workspace');
  ok(await buyer.call('client-plans.cancel', target), 'schedule cancellation');
  const held = () => [...h.fakes.payments.subscriptions.values()].find(s => s.reference.id === original.id);
  expect(held()?.ended).toBe('period-end');
  expect((await admin.call('client-plans.restart', target)).ok).toBe(false);
  expect(held()?.ended).toBe('period-end');
  type Restart = { subscription: { id: string; status: string; currentPeriodEnd: string | null; cancelAt: string | null }; paymentRequestUrl: string | null };
  const kept = ok<Restart>(await buyer.call('client-plans.restart', target), 'keep the existing paid period');
  expect(kept).toMatchObject({ paymentRequestUrl: null, subscription: { id: original.id, status: 'active', cancelAt: null, currentPeriodEnd: original.currentPeriodEnd } });
  expect(held()?.ended).toBeNull();

  ok(await buyer.call('client-plans.cancel', target), 'cancel the same subscription again');
  expect((await deliver(h, original.paymentAccountId, { type: 'subscription.updated', data: { subscriptionId: original.id, status: 'canceled' } })).ok).toBe(true);
  expect((await standing()).pausedAt).toBeTruthy();
  expect((await buyer.call('contacts.get', { id: contact.id })).ok).toBe(false);
  const operationId = randomUUID();
  const pending = ok<Restart>(await buyer.call('client-plans.restart', target, { operationId }), 'open a new checkout for the paused business');
  expect(pending.subscription.id).not.toBe(original.id);
  expect(Boolean(pending.paymentRequestUrl)).toBe(true);
  const replay = ok<Restart>(await buyer.call('client-plans.restart', target, { operationId }), 'replay the buyer’s checkout');
  expect(replay.paymentRequestUrl === pending.paymentRequestUrl).toBe(true);
  const stored = await h.pools.admin.query<{ sealed: boolean; containsUrl: boolean }>(
    `SELECT result ? '$shownOnce' AS sealed,
            strpos(result::text, $2) > 0 AS "containsUrl"
       FROM tool_operations WHERE tool = 'client-plans.restart' AND operation_id = $1`,
    [operationId, pending.paymentRequestUrl],
  );
  expect(stored.rows).toEqual([{ sealed: true, containsUrl: false }]);
  const repeated = ok<Restart>(await buyer.call('client-plans.restart', target), 'reopen that checkout');
  expect(repeated.subscription.id).toBe(pending.subscription.id);
  expect(repeated.paymentRequestUrl === pending.paymentRequestUrl).toBe(true);
  expect((await standing()).pausedAt).toBeTruthy();

  const paid = { id: randomUUID(), type: 'payment.succeeded', data: {
    subscriptionId: pending.subscription.id, paymentId: randomUUID(),
    amountMicros: original.price.amountMicros, currency: original.price.currency,
  } };
  for (let attempt = 0; attempt < 2; attempt++) expect((await deliver(h, original.paymentAccountId, paid)).ok).toBe(true);
  expect((await standing()).pausedAt).toBeNull();
  expect(await subscriptionOf(h, 'Acme')).toMatchObject({ id: pending.subscription.id, status: 'active' });
  expect(ok<{ id: string }>(await buyer.call('contacts.get', { id: contact.id }), 'read original workspace data').id).toBe(contact.id);

  const payments = await h.pools.migrator.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM plan_payments WHERE subscription_id = $1 AND kind = 'paid' AND provider_payment_id = $2",
    [pending.subscription.id, paid.data.paymentId],
  );
  expect(payments.rows[0]?.count).toBe(1);
  ok(await rest(h).call('clients.pause', { id: subAccountId }), 'agency manually pauses this restored workspace');
  expect((await deliver(h, original.paymentAccountId, paid)).ok).toBe(true);
  expect((await standing()).pausedAt).toBeTruthy();
  expect((await buyer.call('client-plans.restart', { subAccountId, subscriptionId: pending.subscription.id })).ok).toBe(false);
  expect((await standing()).pausedAt).toBeTruthy();
}, 120_000);

it('masks the hosted checkout address in both spellings of a subscription snapshot', async () => {
  const data = { restart_checkout_url: 'example marker', restartCheckoutUrl: 'example marker', seats: 3 };
  const { rows } = await h.pools.migrator.query<{ masked: unknown }>(
    "SELECT activity_relation_without_secrets('public.plan_subscriptions', $1::jsonb) AS masked",
    [JSON.stringify(data)],
  );
  expect(rows[0]?.masked).toEqual({ restart_checkout_url: { $secret: true }, restartCheckoutUrl: { $secret: true }, seats: 3 });
});
