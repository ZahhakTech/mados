// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, listed, owner, paySubscription, plan, pro, subId, subscriptionOf } from '../_support/account.ts';
import { HARBOR_ADMIN, HARBOR_DIGITAL, accountScope, deliver, withoutRight } from '../_support/money.ts';
import { SETUP_TOOLS, dental } from '../_support/setup.ts';
import { call, done, forbidden, poll, refused } from '../_support/steps.ts';
import type { Out } from '../contracts/shared.ts';

async function signUp(h: Harness, expect: Expect, clientPlanId: string): Promise<Out<typeof A.PlanCheckout> & { businessName: string; email: string }> {
  const tag = randomUUID().slice(0, 8);
  const businessName = `Signup ${tag}`;
  const email = `owner-${tag}@example.com`;
  const visitor = h.anonymous(HARBOR_DIGITAL).driver('rest');
  const checkout = await done(expect, visitor, A.PlanCheckout, { clientPlanId, businessName, email }, 'a visitor chooses the plan');
  return { ...checkout, businessName, email };
}

function paymentEvent(checkout: Out<typeof A.PlanCheckout>, type: 'payment.succeeded' | 'payment.failed', id?: string) {
  return {
    ...(id === undefined ? {} : { id }),
    type,
    data: { paymentId: `pay_${checkout.checkoutId}`, checkoutId: checkout.checkoutId, amountMicros: checkout.amountDue.amountMicros, currency: checkout.amountDue.currency, ...(type === 'payment.failed' ? { reason: 'card_declined' } : {}) },
  };
}

const named = async (h: Harness, expect: Expect, name: string) => (await listed(expect, owner(h), { q: name })).names.filter((n) => n === name);

export const uses: BindingFile['uses'] = {
  'account.client-plan.subscribe.ac2': [...SALE_TOOLS, 'clients.list'],
  'account.client-plan.subscribe.ac3': [...SALE_TOOLS, 'clients.list'],
  'account.client-plan.subscribe.ac4': [...SALE_TOOLS, 'clients.list'],
  'account.client-plan.subscribe.ac5': [...SALE_TOOLS],
  'account.client-plan.subscribe.ac6': [...SALE_TOOLS, 'clients.list'],
  'account.client-plan.subscribe.ac7': [...SALE_TOOLS],

  'account.client-plan.subscribe.ac1': [...SALE_TOOLS, ...SETUP_TOOLS, 'snapshots.create', 'clients.list', 'revenue.get'],
};

export default {
  'account.client-plan.subscribe.ac1': async ({ h, expect }) => {
    const starter = await dental(h, expect);
    const modules = ['contacts', 'conversations', 'opportunities', 'calendars'];
    const p = await plan(h, expect, 'Pro with Dental starter', { seats: 3, modules, snapshotId: starter.id });
    const checkout = await signUp(h, expect, p.id);
    const sentBefore = h.fakes.email.sent.length;
    const paid = await deliver(h, checkout.paymentAccountId, paymentEvent(checkout, 'payment.succeeded'));
    expect.ok(paid.ok, `they pay with the fake provider's success card: ${JSON.stringify(paid)}`);
    const made = await poll(async () => (await done(expect, owner(h), A.ClientsList, { q: checkout.businessName }, 'the client list')).clients.find((c) => c.name === checkout.businessName) ?? null, 'the new Sub-account', 30_000);
    expect.equal([made.brandId, made.clientPlanId], [h.world.brand(HARBOR_DIGITAL).id, p.id], 'a Sub-account is created in that Brand on the plan, with its modules');
    const { rows } = await h.pools.migrator.query<{ name: string }>('SELECT name FROM pipelines WHERE sub_account_id = $1 AND deleted_at IS NULL ORDER BY name', [made.id]);
    expect.ok(['Renewals', 'Sales'].every((n) => rows.some((r) => r.name === n)), `with 'Dental starter' applied: ${JSON.stringify(rows)}`);
    await poll(async () => (h.fakes.email.sent.slice(sentBefore).some((m) => m.to.includes(checkout.email)) ? true : null), 'its first User invited by email', 10_000);
    const revenue = await done(expect, owner(h), A.RevenueGet, { month: new Date().toISOString().slice(0, 7) }, "Harbor's revenue");
    expect.ok(revenue.lines.some((l) => l.subAccountId === made.id && l.source === 'client-plan'), "the subscription shows in Harbor's revenue");
  },
  'account.client-plan.subscribe.ac2': async ({ h, expect }) => {
    const checkout = await signUp(h, expect, (await pro(h, expect)).id);
    const sentBefore = h.fakes.email.sent.length;
    const failed = await deliver(h, checkout.paymentAccountId, paymentEvent(checkout, 'payment.failed'));
    expect.ok(failed.ok, `the provider reports the declined card: ${JSON.stringify(failed)}`);
    expect.equal(await named(h, expect, checkout.businessName), [], 'no Sub-account is created');
    expect.ok(!h.fakes.email.sent.slice(sentBefore).some((m) => m.to.includes(checkout.email)), 'and no invite is sent');
  },
  'account.client-plan.subscribe.ac3': async ({ h, expect }) => {
    const gated = await plan(h, expect, 'Pro with approval', { approveSignups: true });
    const checkout = await signUp(h, expect, gated.id);
    const paid = await deliver(h, checkout.paymentAccountId, paymentEvent(checkout, 'payment.succeeded'));
    expect.ok(paid.ok, `the provider reports the payment: ${JSON.stringify(paid)}`);
    expect.equal(await named(h, expect, checkout.businessName), [], 'no Sub-account exists until the Admin of Harbor approves');
    const made = await done(expect, accountScope(h, HARBOR_ADMIN), A.SignupApprove, { signupId: checkout.signupId }, 'the Admin of Harbor approves the sign-up');
    expect.equal(made.name, checkout.businessName, 'then it is created');
    expect.equal(await named(h, expect, checkout.businessName), [checkout.businessName], 'and is in the client list');
  },
  'account.client-plan.subscribe.ac4': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const { subscription, paymentRequestUrl } = await done(expect, owner(h), A.PlanAssign, { subAccountId: subId(h, 'Birch'), clientPlanId: p.id }, "putting Birch on 'Pro'");
    expect.ok(paymentRequestUrl.length > 0 && subscription.status === 'awaiting-payment', "Birch's billing contact gets a payment request");
    expect.equal((await done(expect, owner(h), A.SeatsGet, { subAccountId: subId(h, 'Birch') }, "Birch's plan")).clientPlanId, null, "'Pro' does not apply before it is paid");
    await paySubscription(h, expect, subscription);
    expect.equal((await done(expect, owner(h), A.SeatsGet, { subAccountId: subId(h, 'Birch') }, "Birch's plan")).clientPlanId, p.id, "'Pro' applies to Birch once it is paid");
  },
  'account.client-plan.subscribe.ac5': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const before = await subscriptionOf(h, expect, 'Birch');
    await withoutRight(h, 'client-plans', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.PlanAssign, { subAccountId: subId(h, 'Birch'), clientPlanId: p.id }), `over ${d.surface}`);
    });
    expect.equal(await subscriptionOf(h, expect, 'Birch'), before, 'nothing changes');
  },
  'account.client-plan.subscribe.ac6': async ({ h, expect }) => {
    const checkout = await signUp(h, expect, (await pro(h, expect)).id);
    expect.equal(await named(h, expect, checkout.businessName), [], 'no Sub-account exists while the outcome is unknown');
    const event = paymentEvent(checkout, 'payment.succeeded', `evt_${randomUUID()}`);
    for (const attempt of ['first', 'again']) {
      const outcome = await deliver(h, checkout.paymentAccountId, event);
      expect.ok(outcome.ok, `the payment later succeeds (${attempt}): ${JSON.stringify(outcome)}`);
    }
    expect.equal(await named(h, expect, checkout.businessName), [checkout.businessName], 'exactly one is created once it succeeds');
  },
  'account.client-plan.subscribe.ac7': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const before = await subscriptionOf(h, expect, 'Acme');
    refused(expect, await call(accountScope(h, 'Lee'), A.PlanAssign, { subAccountId: subId(h, 'Acme'), clientPlanId: p.id }), 'not_found', "Lee puts Acme on 'Pro' by its id");
    expect.equal(await subscriptionOf(h, expect, 'Acme'), before, 'nothing changes');
  },
} satisfies Bindings;
