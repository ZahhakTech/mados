// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, B, SALE_TOOLS, harborPay, owner, paySubscription, plan, pro, subId, subscribe, subscriptionOf } from '../_support/account.ts';
import { O, deals, pipeline } from '../_support/crm.ts';
import { ACME_ADMIN, ACME_USER, OWNER, usd, withoutRight } from '../_support/money.ts';
import { C, R, approvalOf, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';
import * as P from '../contracts/platform.ts';

async function onPro(h: Harness, expect: Expect, subs: readonly string[] = ['Acme']): Promise<string> {
  const p = await pro(h, expect);
  for (const sub of subs) {
    const now = await subscriptionOf(h, expect, sub);
    if (now && (now.status === 'cancelling' || now.status === 'ended')) {
      const again = await done(expect, owner(h), A.PlanAssign, { subAccountId: subId(h, sub), clientPlanId: p.id }, `${sub} takes 'Pro' again`);
      await paySubscription(h, expect, again.subscription);
    } else {
      await subscribe(h, expect, sub, p.id);
    }
  }
  return p.id;
}

const price = async (h: Harness, expect: Expect, sub: string) => (await subscriptionOf(h, expect, sub))?.price.amountMicros;

export const uses: BindingFile['uses'] = {
  'account.client-plan.change.ac3': [...SALE_TOOLS],
  'account.client-plan.change.ac4': [...SALE_TOOLS],
  'account.client-plan.change.ac5': [...SALE_TOOLS],
  'account.client-plan.change.ac6': [...SALE_TOOLS, 'brands.create', 'brands.list'],
  'account.client-plan.change.ac7': [...SALE_TOOLS, 'revenue.get'],
  'account.client-plan.change.ac8': [...SALE_TOOLS, 'approvals.get'],
  'account.client-plan.change.ac1': [...SALE_TOOLS, 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.list'],
  'account.client-plan.change.ac2': [...SALE_TOOLS, 'users.invite', 'contacts.list'],
};

async function backToPro(h: Harness, expect: Expect): Promise<void> {
  const pro_ = await pro(h, expect);
  if ((await subscriptionOf(h, expect, 'Acme'))?.clientPlanId !== pro_.id) await done(expect, owner(h), A.PlanChange, { subAccountId: subId(h, 'Acme'), clientPlanId: pro_.id }, "Acme back on 'Pro'");
}

export default {
  'account.client-plan.change.ac1': async ({ h, expect }) => {
    await onPro(h, expect);
    const p = await pipeline(h, expect, 'Sales');
    await deals(h, expect, p, 'New', 30);
    const basic = await plan(h, expect, 'Basic', { modules: ['contacts', 'conversations'] });
    try {
      const moved = await done(expect, owner(h), A.PlanChange, { subAccountId: subId(h, 'Acme'), clientPlanId: basic.id }, "moving Acme to 'Basic'");
      expect.ok(typeof moved.proration.amountMicros === 'number' && moved.proration.currency.length > 0, `the move shows the proration: ${JSON.stringify(moved.proration)}`);
      expect.ok(moved.switchedOff.includes('opportunities'), 'it switches Opportunities off');
      expect.ok(!(await call(rest(h, ACME_USER, 'Acme'), O.OpportunityList, { pipelineId: p.id })).ok, 'afterwards Opportunities is off for Acme');
    } finally {
      await backToPro(h, expect);
    }
    expect.equal((await done(expect, rest(h, ACME_ADMIN, 'Acme'), O.OpportunityList, { pipelineId: p.id, limit: 1 }, 'counting them')).count, 30, 'and the 30 Opportunities are kept');
  },
  'account.client-plan.change.ac2': async ({ h, expect }) => {
    await onPro(h, expect);
    const used = (await done(expect, owner(h), A.SeatsGet, { subAccountId: subId(h, 'Acme') }, "Acme's Users")).users.used;
    expect.ok(used > 3, `Acme has more Users than 3 (${used})`);
    const basic3 = await plan(h, expect, 'Basic 3 seats', { seats: 3, modules: ['contacts', 'conversations', 'opportunities', 'calendars', 'projects'] });
    try {
      await done(expect, owner(h), A.PlanChange, { subAccountId: subId(h, 'Acme'), clientPlanId: basic3.id }, "moving Acme to 'Basic', which allows 3");
      for (const who of ['Sam', 'Kim', ACME_ADMIN]) await done(expect, rest(h, who, 'Acme'), C.ContactList, { limit: 1 }, `${who} keeps working`);
      const message = refused(expect, await call(rest(h, ACME_ADMIN, 'Acme'), P.UsersInvite, { email: `over-${Date.now()}@example.com`, role: { builtIn: 'user' } }), 'invalid_input', "Acme's Admin adds a User");
      mentions(expect, message, ['3'], 'the error names the limit');
    } finally {
      await backToPro(h, expect);
    }
  },
  'account.client-plan.change.ac3': async ({ h, expect }) => {
    await onPro(h, expect, ['Acme', 'Birch']);
    try {
      const acme = await done(expect, owner(h), A.PriceOverrideSet, { subAccountId: subId(h, 'Acme'), price: usd(79) }, 'a special price of 79 for Acme');
      expect.equal(acme.price.amountMicros, 79_000_000, "Acme's next renewal charges 79");
      expect.equal(await price(h, expect, 'Birch'), 99_000_000, "Birch's price is unchanged");
    } finally {
      await done(expect, owner(h), A.PriceOverrideSet, { subAccountId: subId(h, 'Acme'), price: null }, 'clearing the special price');
    }
  },
  'account.client-plan.change.ac4': async ({ h, expect }) => {
    await onPro(h, expect);
    const cancelled = await done(expect, owner(h), A.PlanCancel, { subAccountId: subId(h, 'Acme') }, "cancelling Acme's plan");
    expect.ok(cancelled.cancelAt !== null && cancelled.cancelAt === cancelled.currentPeriodEnd, 'it ends at the period\'s end');
    const acme = await done(expect, owner(h), A.ClientsList, { q: 'Acme' }, 'the client list');
    expect.ok(acme.clients.some((c) => c.name === 'Acme' && c.pausedAt === null && c.deletedAt === null), 'Acme stays active until then, with its data');
  },
  'account.client-plan.change.ac5': async ({ h, expect }) => {
    await onPro(h, expect);
    const basic = await plan(h, expect, 'Basic', { modules: ['contacts', 'conversations'] });
    await withoutRight(h, 'client-plans', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.PlanChange, { subAccountId: subId(h, 'Acme'), clientPlanId: basic.id }), `over ${d.surface}`);
    });
    expect.equal((await subscriptionOf(h, expect, 'Acme'))?.clientPlanId, (await pro(h, expect)).id, 'nothing changes');
  },
  'account.client-plan.change.ac6': async ({ h, expect }) => {
    await onPro(h, expect);
    const brands = await done(expect, owner(h), B.BrandList, {}, "Harbor's Brands");
    const bay = brands.brands.find((b) => b.name === 'Bay') ?? (await done(expect, owner(h), B.BrandCreate, { name: 'Bay' }, "creating the Brand 'Bay'"));
    await done(expect, owner(h), B.PaymentAccountSet, { brandId: bay.id, paymentAccountId: await harborPay(h, expect) }, "'Bay' sells through Harbor's Payment account");
    const clinic = await plan(h, expect, 'Clinic', { brandId: bay.id });
    const message = refused(expect, await call(owner(h), A.PlanChange, { subAccountId: subId(h, 'Acme'), clientPlanId: clinic.id }), 'invalid_input', "moving Acme to 'Clinic'", 'clientPlanId');
    mentions(expect, message, ['Brand'], "Acme can use only its own Brand's plans");
  },
  'account.client-plan.change.ac7': async ({ h, expect }) => {
    await onPro(h, expect);
    const cancelled = await done(expect, rest(h, 'Acme Owner', 'Acme'), A.PlanCancel, { subAccountId: subId(h, 'Acme') }, "Acme's Owner cancels from Acme's billing page");
    expect.ok(cancelled.cancelAt !== null, "the plan ends at the period's end");
    const month = new Date().toISOString().slice(0, 7);
    const revenue = await done(expect, owner(h), A.RevenueGet, { month }, "Harbor's revenue");
    expect.ok(revenue.cancellations.some((c) => c.subAccountId === subId(h, 'Acme')), "Harbor's revenue shows the coming cancellation");
  },
  'account.client-plan.change.ac8': async ({ h, expect }) => {
    await onPro(h, expect);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, A.PriceOverrideSet, { subAccountId: subId(h, 'Acme'), price: usd(79) }), 'the assistant sets a special price of 79');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(await price(h, expect, 'Acme'), 99_000_000, "Acme's price stays until then");
  },
} satisfies Bindings;
