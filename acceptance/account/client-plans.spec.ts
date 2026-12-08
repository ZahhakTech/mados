// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, brandId, harborPay, lastAction, owner, pro, subscribe, subscriptionOf, subId } from '../_support/account.ts';
import { HARBOR_DIGITAL, OWNER, money, usd, withoutRight } from '../_support/money.ts';
import { SETUP_TOOLS, dental } from '../_support/setup.ts';
import { R, approvalOf, call, done, forbidden, refused } from '../_support/steps.ts';

async function signupPays(h: Harness, expect: Expect, clientPlanId: string, couponCode?: string): Promise<number> {
  const tag = randomUUID().slice(0, 8);
  const visitor = h.anonymous(HARBOR_DIGITAL).driver('rest');
  const checkout = await done(
    expect,
    visitor,
    A.PlanCheckout,
    { clientPlanId, businessName: `Signup ${tag}`, email: `signup-${tag}@example.com`, ...(couponCode === undefined ? {} : { couponCode }) },
    'a visitor starts a sign-up',
  );
  return checkout.amountDue.amountMicros;
}

export const uses: BindingFile['uses'] = {
  'account.client-plan.create.ac2': [...SALE_TOOLS],
  'account.client-plan.create.ac3': [...SALE_TOOLS],
  'account.client-plan.create.ac4': [...SALE_TOOLS],
  'account.client-plan.create.ac5': [...SALE_TOOLS, 'client-plans.checkout'],
  'account.client-plan.create.ac6': [...SALE_TOOLS, 'client-plans.checkout', 'approvals.get'],
  'account.client-plan.create.ac7': [...SALE_TOOLS, 'client-plans.checkout', 'activity-log.undo'],

  'account.client-plan.create.ac1': [...SALE_TOOLS, ...SETUP_TOOLS, 'snapshots.create', 'client-plans.checkout'],
  'account.client-plan.create.ac8': [...SALE_TOOLS, 'client-plans.list', 'client-plans.update'],
};

export default {
  'account.client-plan.create.ac1': async ({ h, expect }) => {
    await harborPay(h, expect);
    const starter = await dental(h, expect);
    const name = `Pro ${randomUUID().slice(0, 6)}`;
    const made = await done(
      expect,
      owner(h),
      A.PlanCreate,
      { brandId: brandId(h), name, price: usd(99), interval: 'month', seats: 3, trialDays: 14, modules: ['contacts', 'conversations', 'opportunities', 'calendars'], snapshotId: starter.id },
      `creating '${name}' at 99 a month with 3 seats, a 14-day trial and 'Dental starter'`,
    );
    expect.equal([made.brandId, made.price.amountMicros, made.price.currency, made.seats, made.trialDays, made.snapshotId], [brandId(h), 99_000_000, 'USD', 3, 14, starter.id], 'the plan is listed under the Brand as asked');
    expect.ok(['opportunities', 'calendars'].every((m) => made.modules.includes(m)), 'with Opportunities and Calendars on');
    const tag = randomUUID().slice(0, 8);
    const offered = await done(expect, h.anonymous(HARBOR_DIGITAL).driver('rest'), A.PlanCheckout, { clientPlanId: made.id, businessName: `Signup ${tag}`, email: `signup-${tag}@example.com` }, 'a visitor on the sign-up page chooses it');
    expect.equal(offered.amountDue.amountMicros, 0, 'it is offered on the sign-up page, starting with its trial');
  },
  'account.client-plan.create.ac2': async ({ h, expect }) => {
    await harborPay(h, expect);
    await withoutRight(h, 'client-plans', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) {
        forbidden(expect, await call(d, A.PlanCreate, { brandId: brandId(h), name: `Nope ${d.surface}`, price: usd(10), interval: 'month' }), `over ${d.surface}`);
      }
    });
  },
  'account.client-plan.create.ac3': async ({ h, expect }) => {
    await harborPay(h, expect);
    refused(expect, await call(owner(h), A.PlanCreate, { brandId: brandId(h), name: 'Negative', price: money(-1_000_000), interval: 'month' }), 'invalid_input', 'a negative price', 'price.amountMicros');
    refused(expect, await call(owner(h), A.PlanCreate, { brandId: brandId(h), name: 'Test money', price: money(10_000_000, 'XTS'), interval: 'month' }), 'invalid_input', 'a currency the Payment account cannot take', 'price.currency');
  },
  'account.client-plan.create.ac4': async ({ h, expect }) => {
    const p = await pro(h, expect);
    await subscribe(h, expect, 'Acme', p.id);
    await done(expect, owner(h), A.PlanUpdate, { id: p.id, price: usd(129) }, "changing 'Pro' to 129");
    try {
      expect.equal((await subscriptionOf(h, expect, 'Acme'))?.price.amountMicros, 99_000_000, 'Acme still pays 99');
      const birch = await done(expect, owner(h), A.PlanAssign, { subAccountId: subId(h, 'Birch'), clientPlanId: p.id }, "a new sign-up to 'Pro'");
      expect.equal(birch.subscription.price.amountMicros, 129_000_000, 'new sign-ups pay 129');
    } finally {
      await done(expect, owner(h), A.PlanUpdate, { id: p.id, price: usd(99) }, "'Pro' back at 99 for later steps");
    }
  },
  'account.client-plan.create.ac5': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const withCoupon = await done(expect, owner(h), A.CouponCreate, { clientPlanId: p.id, code: 'LAUNCH50', percentOff: 50, months: 3 }, "adding the coupon 'LAUNCH50'");
    expect.ok(withCoupon.coupons.some((c) => c.code === 'LAUNCH50' && c.percentOff === 50 && c.months === 3), 'half price for 3 months');
    expect.equal(await signupPays(h, expect, p.id, 'LAUNCH50'), 49_500_000, 'a sign-up with it pays half');
    expect.equal(await signupPays(h, expect, p.id), 99_000_000, 'one without it pays full price');
  },
  'account.client-plan.create.ac6': async ({ h, expect }) => {
    const p = await pro(h, expect);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, A.PlanUpdate, { id: p.id, price: usd(129) }), "the assistant changes 'Pro' to 129");
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(await signupPays(h, expect, p.id), 99_000_000, 'the price stays until then');
  },
  'account.client-plan.create.ac7': async ({ h, expect }) => {
    const p = await pro(h, expect);
    await done(expect, owner(h), A.PlanUpdate, { id: p.id, price: usd(129) }, "changing 'Pro' to 129");
    const changed = await lastAction(h, 'client-plans.update');
    await done(expect, owner(h), R.ActivityUndo, { entryId: changed.id }, 'undoing');
    expect.equal(await signupPays(h, expect, p.id), 99_000_000, "'Pro' costs 99 again");
  },

  'account.client-plan.create.ac8': async ({ h, expect }) => {
    await harborPay(h, expect);
    const name = `Growth ${randomUUID().slice(0, 6)}`;
    const WAIT = 20_000;
    const switches = async (what: string): Promise<{ module: string; on: boolean; setBy?: string }[]> => {
      const out = await owner(h).call('client-plans.seats.get', { subAccountId: subId(h, 'Acme') });
      expect.ok(out.ok, `${what} (${out.ok ? 'ok' : out.error.message})`);
      return out.ok ? ((out.data as { features?: { module: string; on: boolean; setBy?: string }[] }).features ?? []) : [];
    };
    const listed = (await switches("Acme's modules before")).map((f) => f.module);
    expect.ok(listed.includes('workflows') && listed.includes('ai'), `the server lists Workflows and AI among its modules: ${JSON.stringify(listed)}`);
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    let planId: string | undefined;
    try {
      await page.goto('/agency/plans');
      await page.getByTestId('plan-create-open').click({ timeout: WAIT });
      const dialog = page.getByTestId('plan-dialog');
      await dialog.locator('#plan-name').fill(name, { timeout: WAIT });
      await dialog.locator('#plan-price').fill('149');
      const boxes = dialog.getByRole('checkbox');
      const ticks = await boxes.evaluateAll((els) => els.map((el) => (el as unknown as { getAttribute(n: string): string | null }).getAttribute('aria-checked')));
      expect.ok(ticks.length > 0 && ticks.every((t) => t === 'true'), `the editor opens with every feature ticked: ${JSON.stringify(ticks)}`);
      const created = page.waitForResponse((r) => r.url().includes('/api/client-plans/create') && r.request().method() === 'POST', { timeout: WAIT });
      await dialog.locator('button[type="submit"]').click({ timeout: WAIT });
      const answer = (await (await created).json().catch(() => null)) as { data?: { id?: string; modules?: string[] } } | null;
      planId = answer?.data?.id;
      expect.ok(planId !== undefined, `the screen creates the plan: ${JSON.stringify(answer).slice(0, 300)}`);
      const saved = answer?.data?.modules ?? [];
      const unknown = saved.filter((m) => !listed.includes(m));
      expect.equal(unknown, [], `every module the screen saved is one the server lists (saved ${JSON.stringify(saved)})`);
      const missing = saved.length === 0 ? [] : listed.filter((m) => !saved.includes(m));
      expect.equal(missing, [], `with every feature ticked the plan leaves out none of the server's modules (saved ${JSON.stringify(saved)})`);
      await subscribe(h, expect, 'Acme', planId as string);
      const after = await switches("Acme's modules on the plan");
      const off = after.filter((f) => !f.on).map((f) => f.module);
      expect.equal(off, [], `on a plan with every feature ticked, no module of Acme is off (workflows ${JSON.stringify(after.find((f) => f.module === 'workflows'))}, ai ${JSON.stringify(after.find((f) => f.module === 'ai'))})`);
      const acme = await browser.page({ as: OWNER, subAccount: 'Acme' });
      try {
        await acme.goto(browser.path('Acme', 'contacts'));
        for (const [module, what] of [['automation', 'Workflows'], ['ai-agents', 'AI']] as const) {
          const shown = await acme.locator(`nav a[href$="/${module}"]`).first().waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
          expect.ok(shown, `Acme's menu shows ${what}`);
        }
      } finally {
        await acme.context().close();
      }
    } finally {
      await page.context().close();
      if (planId !== undefined) await owner(h).call('client-plans.update', { id: planId, modules: [] });
    }
  },
} satisfies Bindings;
