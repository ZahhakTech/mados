// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { newPassword, signIn } from '../src/sign-in.ts';
import { entryOf, ok, rest } from './attack-account.ts';
import { deliver, usd } from './attack-payments.ts';

it('undoes an outstanding paid-seat invitation through renewal, retaining the occupied seat and the settled proration', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const owner = rest(h);
    const staff = rest(h, 'Acme Owner', 'Acme');
    const subAccountId = h.world.subAccount('Acme').id;
    const brandId = h.world.brand('Harbor Digital').id;
    const price = usd(25);
    const seller = ok<{ account: { id: string } }>(await owner.call('payments.accounts.connect', { provider: 'fake' }), 'connect test seller').account;
    ok(await deliver(h, seller.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'enable the synthetic seller');
    ok(await owner.call('brands.payment-account.set', { brandId, paymentAccountId: seller.id }), 'choose the seller');
    const usage = async () => ok<{ users: { used: number }; subscription: { seats: number; currentPeriodEnd: string }; seatsAtRenewal: number | null }>(
      await owner.call('client-plans.seats.get', { subAccountId }), 'read the business seat count');
    const initial = (await usage()).users.used;
    const plan = ok<{ id: string }>(await owner.call('client-plans.create', {
      name: 'Workshop team', brandId, price, interval: 'month', perSeat: true, seats: initial,
    }), 'create a plan with exactly the occupied seats');
    const { subscription } = ok<{ subscription: { id: string } }>(await owner.call('client-plans.assign', { subAccountId, clientPlanId: plan.id }), 'assign team plan');
    const provider = () => {
      const found = [...h.fakes.payments.subscriptions.values()].find(s => s.reference.id === subscription.id);
      if (!found) throw new Error('Expected the original hosted subscription');
      return { quantity: found.quantity, price: found.price, timing: found.changed, pageId: found.page?.id };
    };
    const originalPage = provider().pageId;
    expect(originalPage).toBeTruthy();
    ok(await deliver(h, seller.id, { type: 'payment.succeeded', data: {
      subscriptionId: subscription.id, paymentId: randomUUID(), currency: 'USD', amountMicros: initial * price.amountMicros,
    } }), 'confirm the first full period');
    const periodEnd = (await usage()).subscription.currentPeriodEnd;
    const invite = (email: string) => staff.call('users.invite', { email, role: { builtIn: 'user' }, expectedSeatPrice: { price, interval: 'month' } });

    const occupiedEmail = 'pat@team-seat.example';
    ok(await invite(occupiedEmail), 'invite an actual additional team member');
    await expect.poll(() => h.fakes.email.sent.some(m => m.to.includes(occupiedEmail)), { timeout: 15_000 }).toBe(true);
    const mail = h.fakes.email.sent.find(m => m.to.includes(occupiedEmail));
    const link = (mail?.text ?? mail?.html ?? '').match(/https?:\/\/[^\s"'<>]+/)?.[0];
    if (!link) throw new Error('Local test mail lacked the normal invitation');
    const accepted = await signIn(h).acceptInvitation(link, newPassword());
    expect(accepted.status).toBeLessThan(400);
    expect((await usage()).users.used).toBe(initial + 1);
    const member = (await h.signedIn(occupiedEmail, { subAccountId })).driver('rest');
    ok(await member.call('contacts.list', { limit: 1 }), 'accepted user can use the workspace');

    const pendingEmail = 'sam@team-seat.example';
    const waiting = await invite(pendingEmail);
    const entryId = entryOf(waiting, 'invite one more seat');
    expect(provider()).toEqual({ quantity: initial + 2, price, timing: 'next-charge', pageId: originalPage });
    const prorationId = randomUUID();
    ok(await deliver(h, seller.id, { type: 'payment.succeeded', data: {
      subscriptionId: subscription.id, paymentId: prorationId, currency: 'USD', amountMicros: 12_500_000, periodEnd,
    } }), 'record the synthetic settled midperiod proration for the extra seat');
    const marks = { charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length };
    ok(await staff.call('activity-log.undo', { entryId }), 'undo only the outstanding invitation');
    const pending = ok<{ invitations: { email: string }[] }>(await staff.call('users.invitations.list', {}), 'read the remaining invitations').invitations;
    expect(pending.some(i => i.email === pendingEmail)).toBe(false);
    const billing = async () => ok<{ subscription: { quantity: number } }>(await staff.call('client-plans.subscription.get', {}), 'read ordinary business Billing').subscription;
    expect((await billing()).quantity).toBe(initial + 1);
    ok(await member.call('contacts.list', { limit: 1 }), 'the occupied seat still works after Undo');
    const immediatelyAfterUndo = provider();
    await h.clock.advance(30 * 24 * 3_600_000 - 30 * 60_000);
    await h.engine?.settle();
    expect((await billing()).quantity).toBe(initial + 1);
    const retained = await h.pools.migrator.query<{ kind: string; amount: string }>(
      'SELECT kind, amount_micros::text AS amount FROM plan_payments WHERE subscription_id = $1 AND provider_payment_id = $2', [subscription.id, prorationId]);
    expect(retained.rows).toEqual([{ kind: 'paid', amount: '12500000' }]);
    expect({ charges: h.fakes.payments.sent.length, refunds: h.fakes.payments.refunds.length }).toEqual(marks);
    const beforeRenewal = provider();

    const later = entryOf(await invite('jo@team-seat.example'), 'add another seat before its renewal');
    const nextInvoice = provider();
    expect(nextInvoice.quantity).toBe(initial + 2);
    const renewalId = randomUUID();
    const newEnd = new Date(Date.parse(periodEnd) + 30 * 24 * 3_600_000).toISOString();
    await h.clock.advance(31 * 60_000);
    ok(await deliver(h, seller.id, { type: 'payment.succeeded', data: {
      subscriptionId: subscription.id, paymentId: renewalId, currency: price.currency,
      amountMicros: nextInvoice.quantity * price.amountMicros, periodEnd: newEnd,
    } }), 'settle the following period with the additional seat');
    const undoneLater = ok<{ conflicts: { recordId: string }[] }>(await staff.call('activity-log.undo', { entryId: later }), 'undo the earlier invitation after a paid renewal');
    expect(undoneLater.conflicts.map(c => c.recordId)).toContain(subscription.id);
    expect((await usage()).subscription).toMatchObject({ seats: initial + 2, currentPeriodEnd: newEnd });
    expect(provider()).toEqual(nextInvoice);
    expect(h.fakes.payments.refunds).toHaveLength(marks.refunds);
    ok(await member.call('contacts.list', { limit: 1 }), 'the already-active employee remains after the rollover');
    expect({ immediatelyAfterUndo, beforeRenewal }).toEqual({
      immediatelyAfterUndo: { quantity: initial + 1, price, timing: 'next-charge', pageId: originalPage },
      beforeRenewal: { quantity: initial + 1, price, timing: 'next-charge', pageId: originalPage },
    });
  } finally { await h.close(); }
}, 180_000);

