// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';
import { deliver } from './attack-payments.ts';
import { paidPlan, subscriptionOf } from './reseller-plan-fixture.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await paidPlan(h, { business: 'Acme' });
}, 240_000);
afterAll(async () => { await h?.close(); });

it('opens one replacement only when the provider confirms the exact previous checkout expired unpaid', async () => {
  const buyer = rest(h, 'Acme Owner', 'Acme');
  const original = await subscriptionOf(h, 'Acme');
  if (!original) throw new Error('Expected a paid plan');
  const subAccountId = h.world.subAccount('Acme').id;
  const target = { subAccountId, subscriptionId: original.id };
  ok(await buyer.call('client-plans.cancel', target), 'end the original subscription');
  ok(await deliver(h, original.paymentAccountId, { type: 'subscription.updated', data: { subscriptionId: original.id, status: 'canceled' } }), 'provider confirms the end');
  type Offer = { subscription: { id: string }; paymentRequestUrl: string };
  const offer = async () => ok<Offer>(await buyer.call('client-plans.restart', target), 'open the customer checkout');
  const first = await offer();
  const providers = h.fakes.payments.subscriptions;
  const prior = [...providers.values()].find(s => s.reference.id === first.subscription.id)?.page;
  if (!prior) throw new Error('Expected the provider to keep the exact restart checkout page');
  const count = providers.size;
  const pageId = prior.id;
  const reference = { kind: 'subscription', id: first.subscription.id };
  const direct = await rest(h).call('payments.subscription-checkouts.expired', {
    paymentAccountId: original.paymentAccountId, reference, pageId,
  });
  expect(direct).toMatchObject({ ok: false, status: 404, error: { code: 'not_found' } });
  await h.clock.advance(25 * 60 * 60 * 1000);
  for (const status of ['open', 'complete'] as const) {
    prior.status = status;
    expect(await offer()).toMatchObject(first);
    expect(providers.size).toBe(count);
  }
  prior.status = 'expired';
  prior.id = 'different-page';
  expect(await offer()).toMatchObject(first);
  expect(providers.size).toBe(count);
  prior.id = pageId;
  const second = await offer();
  expect(second.subscription.id).not.toBe(first.subscription.id);
  expect(second.paymentRequestUrl).not.toBe(first.paymentRequestUrl);
  expect(providers.size).toBe(count + 1);
  expect(await offer()).toMatchObject(second);
  const event = { id: randomUUID(), type: 'payment.succeeded', data: {
    subscriptionId: second.subscription.id, paymentId: randomUUID(), amountMicros: original.price.amountMicros, currency: original.price.currency,
  } };
  ok(await deliver(h, original.paymentAccountId, event), 'pay the valid replacement');
  expect(await subscriptionOf(h, 'Acme')).toMatchObject({ id: second.subscription.id, status: 'active' });
  expect(ok<{pausedAt: string | null}>(await rest(h).call('clients.get', { id: subAccountId }), 'read original business').pausedAt).toBeNull();
}, 120_000);
