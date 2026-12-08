// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { entryOf, ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

it('a temporarily unavailable seller refuses an extra paid invitation or its Undo, and the same operation can be retried when ready', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const agency = rest(h);
    const team = rest(h, 'Acme Owner', 'Acme');
    const brandId = h.world.brand('Harbor Digital').id;
    const subAccountId = h.world.subAccount('Acme').id;
    const seller = ok<{ account: { id: string } }>(await agency.call('payments.accounts.connect', { provider: 'fake' }), 'connect the local seller').account;
    async function ready(canSell: boolean) {
      ok(await deliver(h, seller.id, { type: 'account.updated', data: {
        ready: canSell, requirements: canSell ? [] : ['bank account details'], lossesCarriedBy: 'provider',
      } }), 'receive signed seller requirements');
    }
    await ready(true);
    ok(await agency.call('brands.payment-account.set', { brandId, paymentAccountId: seller.id }), 'select the seller on this Brand');
    const seats = async () => ok<{ users: { used: number }; subscription: { seats: number } }>(
      await agency.call('client-plans.seats.get', { subAccountId }), 'check the committed number of seats');
    const original = (await seats()).users.used;
    const price = usd(25);
    const planId = ok<{ id: string }>(await agency.call('client-plans.create', {
      name: 'Staff monthly', brandId, price, interval: 'month', perSeat: true, seats: original,
    }), 'publish the monthly staff plan').id;
    const { subscription } = ok<{ subscription: { id: string } }>(
      await agency.call('client-plans.assign', { subAccountId, clientPlanId: planId }), 'start a seat subscription');
    ok(await deliver(h, seller.id, { type: 'payment.succeeded', data: {
      subscriptionId: subscription.id, paymentId: randomUUID(), currency: 'USD', amountMicros: price.amountMicros * original,
    } }), 'pay for the original seats');
    const email = 'lee@pending-seller.example';
    const invite = () => team.call('users.invite', { email, role: { builtIn: 'user' }, expectedSeatPrice: { price, interval: 'month' } });
    async function observe() {
      const invitations = ok<{ invitations: { email: string }[] }>(await team.call('users.invitations.list', {}), 'check actual pending invitations').invitations;
      const provider = [...h.fakes.payments.subscriptions.values()].find(s => s.reference.id === subscription.id);
      return { seats: (await seats()).subscription.seats, provider: provider?.quantity, invitations: invitations.filter(i => i.email === email).length };
    }
    const baseline = { seats: original, provider: original, invitations: 0 };
    await ready(false);
    const refusedInvite = await invite();
    expect(refusedInvite.ok).toBe(false);
    if (!refusedInvite.ok) expect(refusedInvite.error.message).toMatch(/provider|payment account|seller/i);
    expect(await observe()).toEqual(baseline);
    expect(h.fakes.email.sent.some(m => m.to.includes(email))).toBe(false);
    await ready(true);
    const purchased = entryOf(await invite(), 'retry the original invitation after the seller can take payments');
    const added = { seats: original + 1, provider: original + 1, invitations: 1 };
    expect(await observe()).toEqual(added);
    await ready(false);
    const refusedUndo = await team.call('activity-log.undo', { entryId: purchased });
    expect(refusedUndo.ok).toBe(false);
    if (!refusedUndo.ok) expect(refusedUndo.error.message).toMatch(/provider|payment account|seller/i);
    expect(await observe()).toEqual(added);
    await ready(true);
    ok(await team.call('activity-log.undo', { entryId: purchased }), 'retry the very same Undo after the seller becomes ready');
    expect(await observe()).toEqual(baseline);
  } finally { await h.close(); }
}, 180_000);
