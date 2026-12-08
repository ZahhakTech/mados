// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, B, SALE_TOOLS, brandId, connectAccountPayments, harborPay, owner, pro, subId, subscribe, subscriptionOf } from '../_support/account.ts';
import { OWNER, withoutRight } from '../_support/money.ts';
import { R, approvalOf, call, done, forbidden, mentions, refused } from '../_support/steps.ts';

const seconds = new WeakMap<Harness, string>();

async function second(h: Harness, expect: Expect): Promise<string> {
  const known = seconds.get(h);
  if (known) return known;
  const made = (await connectAccountPayments(h, expect)).id;
  seconds.set(h, made);
  return made;
}

async function brandPays(h: Harness, expect: Expect): Promise<string | null> {
  const brand = (await done(expect, owner(h), B.BrandList, {}, "Harbor's Brands")).brands.find((b) => b.id === brandId(h));
  return brand?.paymentAccountId ?? null;
}

const sellThrough = (h: Harness, expect: Expect, paymentAccountId: string) =>
  done(expect, owner(h), B.PaymentAccountSet, { brandId: brandId(h), paymentAccountId }, "'Harbor Digital' sells through it");

export const uses: BindingFile['uses'] = {
  'account.client-plan.payment-account.ac1': [...SALE_TOOLS],
  'account.client-plan.payment-account.ac2': [...SALE_TOOLS],
  'account.client-plan.payment-account.ac3': [...SALE_TOOLS, 'brands.list'],
  'account.client-plan.payment-account.ac4': [...SALE_TOOLS, 'brands.list'],
  'account.client-plan.payment-account.ac5': [...SALE_TOOLS, 'brands.list', 'approvals.get'],
};

export default {
  'account.client-plan.payment-account.ac1': async ({ h, expect }) => {
    const first = await harborPay(h, expect);
    const p = await pro(h, expect);
    await subscribe(h, expect, 'Acme', p.id);
    const other = await second(h, expect);
    await sellThrough(h, expect, other);
    try {
      const next = await done(expect, owner(h), A.PlanAssign, { subAccountId: subId(h, 'Cedar'), clientPlanId: p.id }, 'the next sign-up');
      expect.equal(next.subscription.paymentAccountId, other, 'the next sign-up is paid through the second');
      expect.equal((await subscriptionOf(h, expect, 'Acme'))?.paymentAccountId, first, "Acme's renewal still goes through the first");
    } finally {
      await sellThrough(h, expect, first);
    }
  },
  'account.client-plan.payment-account.ac2': async ({ h, expect }) => {
    const first = await harborPay(h, expect);
    const { subscription } = await subscribe(h, expect, 'Acme', (await pro(h, expect)).id);
    expect.equal(subscription.paymentAccountId, first, 'Acme pays through the first');
    const other = await second(h, expect);
    await sellThrough(h, expect, other);
    try {
      const moved = await done(expect, owner(h), A.SubscriptionsMove, { subscriptionIds: [subscription.id], paymentAccountId: other }, "moving Acme's subscription to the second");
      expect.equal(moved.subscriptions.map((s) => s.paymentAccountId), [other], "Acme's next renewal is charged there");
    } finally {
      await done(expect, owner(h), A.SubscriptionsMove, { subscriptionIds: [subscription.id], paymentAccountId: first }, 'moving it back for later steps');
      await sellThrough(h, expect, first);
    }
  },
  'account.client-plan.payment-account.ac3': async ({ h, expect }) => {
    const first = await harborPay(h, expect);
    const other = await second(h, expect);
    await withoutRight(h, 'client-plans', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, B.PaymentAccountSet, { brandId: brandId(h), paymentAccountId: other }), `over ${d.surface}`);
    });
    expect.equal(await brandPays(h, expect), first, 'nothing changes');
  },
  'account.client-plan.payment-account.ac4': async ({ h, expect }) => {
    const first = await harborPay(h, expect);
    const unfinished = await connectAccountPayments(h, expect, { ready: false });
    const message = refused(expect, await call(owner(h), B.PaymentAccountSet, { brandId: brandId(h), paymentAccountId: unfinished.id }), 'invalid_input', 'choosing an unfinished Payment account', 'paymentAccountId');
    mentions(expect, message, [unfinished.id], 'the error names the Payment account');
    expect.equal(await brandPays(h, expect), first, 'the Brand keeps its current one');
  },
  'account.client-plan.payment-account.ac5': async ({ h, expect }) => {
    const first = await harborPay(h, expect);
    const other = await second(h, expect);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, B.PaymentAccountSet, { brandId: brandId(h), paymentAccountId: other }), 'the assistant switches the Brand');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(await brandPays(h, expect), first, 'nothing changes until then');
  },
} satisfies Bindings;
