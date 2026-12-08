// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ProviderRefusal } from '@mados/payments';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { entryOf, ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';
import { paidPlan, subscriptionOf } from './reseller-plan-fixture.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true, template: await acceptanceTemplate() });
  await paidPlan(h, { busy: 'Acme', retired: 'Birch', restricted: 'Cedar' });
}, 180_000);
afterAll(async () => { await h?.close(); });

function setPrice(business: string, dollars: number) {
  return rest(h).call('client-plans.price-override.set', { subAccountId: h.world.subAccount(business).id, price: usd(dollars) });
}

async function specialPrice(business: string) {
  const entryId = entryOf(await setPrice(business, 139), 'set the special price for ' + business);
  const subscription = await subscriptionOf(h, business);
  if (!subscription || subscription.status !== 'active') throw new Error(business + ' has no active subscription');
  const running = [...h.fakes.payments.subscriptions.values()].find(s => s.reference.kind === 'subscription' && s.reference.id === subscription.id);
  if (!running) throw new Error('The provider has no subscription for ' + business);
  expect(running.price).toEqual(usd(139));
  return { entryId, subscription, running };
}

function undo(entryId: string) {
  return rest(h).call('activity-log.undo', { entryId });
}

function readiness(id: string, ready: boolean) {
  return deliver(h, id, { type: 'account.updated', data: { ready, requirements: ready ? [] : ['bank account details'], lossesCarriedBy: 'provider' } });
}

function expectRecovery(outcome: Outcome) {
  if (outcome.ok) throw new Error('The price change succeeded while the running subscription’s seller was unavailable.');
  expect(outcome.error.message).toMatch(/seller|payment account|provider/i);
  expect(outcome.error.message).toMatch(/ready|check|try again|retry|restore|reconnect|resolve|finish/i);
}

it('keeps both prices and the original Undo entry when the provider refuses, then retries once it answers', async () => {
  const { entryId, subscription, running } = await specialPrice('Acme');
  const subscriptions = h.fakes.payments.subscriptions;
  const read = subscriptions.get.bind(subscriptions);
  const unavailable = vi.spyOn(subscriptions, 'get').mockImplementation(key => {
    if (key.endsWith(':' + subscription.id)) throw new ProviderRefusal('invalid_request', 'The test provider is busy. Try again.');
    return read(key);
  });
  try {
    const result = await undo(entryId);
    expectRecovery(result);
    if (!result.ok) expect(result.error.message).toMatch(/busy/i);
  } finally {
    unavailable.mockRestore();
  }
  expect(await subscriptionOf(h, 'Acme')).toEqual(subscription);
  expect(running.price).toEqual(usd(139));
  ok(await undo(entryId), 'retry the original Undo');
  expect((await subscriptionOf(h, 'Acme'))?.price).toEqual(usd(99));
  expect(running.price).toEqual(usd(99));
});

it('flags the correct paid subscription when the provider explicitly reports it no longer runs it', async () => {
  const { entryId, subscription, running } = await specialPrice('Birch');
  running.ended = 'now';
  ok(await undo(entryId), 'record the new price with Needs attention');
  await h.engine?.settle();
  const { items } = ok<{ items: { title: string; detail: string; about: { kind: string; id: string } | null }[] }>(
    await rest(h).call('needs-attention.list', {}), 'read the agency’s open Needs attention',
  );
  const problem = items.find(i => i.about?.kind === 'plan-subscription' && i.about.id === subscription.id);
  expect(problem?.title).toMatch(/runs no subscription/i);
  expect(problem?.detail).toMatch(/check.*provider/i);
  expect((await subscriptionOf(h, 'Birch'))?.price).toEqual(usd(99));
  expect(running.price).toEqual(usd(139));
  expect(running.ended).toBe('now');
});

it.each([
  { action: 'forward price change', business: 'Cedar' },
  { action: 'Undo', business: 'Acme' },
] as const)('rejects $action while a previously ready seller is unavailable and applies it after readiness returns', async ({ action, business }) => {
  const { entryId, subscription, running } = await specialPrice(business);
  const change = action === 'Undo' ? () => undo(entryId) : () => setPrice(business, 129);
  const moneyBefore = { charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length, checkouts: h.fakes.payments.subscriptions.size };
  ok(await readiness(subscription.paymentAccountId, false), 'the active seller now requires bank details');
  try {
    expectRecovery(await change());
    expect(await subscriptionOf(h, business)).toEqual(subscription);
    expect(running.price).toEqual(usd(139));
  } finally {
    ok(await readiness(subscription.paymentAccountId, true), 'restore seller readiness');
  }
  ok(await change(), 'retry ' + action + ' after the seller is ready');
  const renewal = action === 'Undo' ? usd(99) : usd(129);
  expect((await subscriptionOf(h, business))?.price).toEqual(renewal);
  expect(running.price).toEqual(renewal);
  expect({ charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length, checkouts: h.fakes.payments.subscriptions.size }).toEqual(moneyBefore);
});
