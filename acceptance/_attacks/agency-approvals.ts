// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { owner, plan } from '../_support/account.ts';
import { OWNER, accountScope, deliver, lacking, usd } from '../_support/money.ts';
import { mcpFor } from '../_support/platform.ts';
import { userId, withRole } from '../_support/steps.ts';
import { addTag, manual } from '../_support/workflows.ts';

type Approval = { id: string; status: string; tool: string; subAccountId: string | null; inputHidden: boolean; input: unknown; decidedBy: string | null };
type Attention = { id: string; kind: string; title: string; about: { kind: string; id: string } | null; fix: { label: string; tool: string | null; url: string | null } };

const tag = (): string => Math.random().toString(36).slice(2, 7);
const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const approvalIdOf = (outcome: Outcome): string | null => (outcome.ok ? null : (outcome.error.approval?.id ?? null));

async function cappedAssistant(h: Harness, expect: Expect): Promise<Driver> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  expect.done(await accountScope(h, OWNER).call('grants.create', { clientId, access: 'full', spendingCap: usd(20), accountScope: true }), 'the Owner connecting an assistant to the whole Account, capped at 20 USD');
  return mcpFor(h, OWNER, clientId, null);
}

async function topUpRequest(h: Harness, expect: Expect): Promise<{ id: string; driver: Driver; input: { amount: { amountMicros: number; currency: string } } }> {
  const driver = await cappedAssistant(h, expect);
  const input = { amount: usd(50) };
  const asked = await driver.call('wallet.topups.create', input);
  const id = approvalIdOf(asked);
  if (id === null) throw new Error(`the top-up past the cap asked no person: ${JSON.stringify(asked)}`);
  return { id, driver, input };
}

async function acmePublishRequest(h: Harness, expect: Expect): Promise<{ id: string; driver: Driver; workflowId: string }> {
  const driver = h.assistant('Acme Admin', { subAccount: 'Acme' }).driver('mcp');
  const made = expect.done<{ id: string }>(await driver.call('workflows.create', { name: `Welcome tag ${tag()}`, type: 'marketing', from: manual([addTag('welcomed')]) }), 'the assistant drafts a workflow in Acme');
  const asked = await driver.call('workflows.publish', { id: made.id });
  const id = approvalIdOf(asked);
  if (id === null) throw new Error(`the publish asked no person: ${JSON.stringify(asked)}`);
  return { id, driver, workflowId: made.id };
}

async function acmePriceRequest(h: Harness, expect: Expect): Promise<{ id: string; driver: Driver }> {
  const p = await plan(h, expect, `Acme Plan ${tag()}`, { price: usd(99) });
  const acme = h.world.subAccount('Acme').id;
  const seats = expect.done<{ subscription: { id: string; status: string; paymentAccountId: string; price: { amountMicros: number; currency: string } } | null }>(await owner(h).call('client-plans.seats.get', { subAccountId: acme }), "Acme's plan");
  if (!seats.subscription || seats.subscription.status === 'ended' || seats.subscription.status === 'cancelling') {
    const { subscription } = expect.done<{ subscription: { id: string; paymentAccountId: string; price: { amountMicros: number; currency: string } } }>(await owner(h).call('client-plans.assign', { subAccountId: acme, clientPlanId: p.id }), 'putting Acme on a plan');
    const paid = await deliver(h, subscription.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: subscription.id, amountMicros: subscription.price.amountMicros, currency: subscription.price.currency } });
    expect.ok(paid.ok, `Acme's first period paid: ${JSON.stringify(paid)}`);
  }
  const driver = h.assistant(OWNER, { subAccount: null }).driver('mcp');
  const asked = await driver.call('client-plans.price-override.set', { subAccountId: acme, price: usd(1) });
  const id = approvalIdOf(asked);
  if (id === null) throw new Error(`the special price asked no person: ${JSON.stringify(asked)}`);
  return { id, driver };
}

async function approval(expect: Expect, d: Driver, id: string, what: string): Promise<Approval> {
  return expect.done<Approval>(await d.call('approvals.get', { id }), what);
}

async function reach(d: Driver, ids: Record<string, string>, opts: { decide: boolean; wholeAccount: boolean }) {
  const listed = await d.call('approvals.list', { status: 'waiting', limit: 100 });
  const rows = listed.ok ? (listed.data as { approvals: Approval[] }).approvals : [];
  const attention = await d.call('needs-attention.list', opts.wholeAccount ? { wholeAccount: true } : {});
  const items = attention.ok ? (attention.data as { items: Attention[] }).items : [];
  const out: Record<string, { listed: boolean; inputShown: boolean | null; get: string; attention: boolean; reject: string | null }> = {};
  for (const [name, id] of Object.entries(ids)) {
    const row = rows.find((a) => a.id === id);
    const got = await d.call('approvals.get', { id });
    out[name] = {
      listed: row !== undefined,
      inputShown: row === undefined ? null : !row.inputHidden,
      get: codeOf(got),
      attention: items.some((i) => i.about?.id === id),
      reject: opts.decide ? codeOf(await d.call('approvals.decide', { id, decision: 'reject', reason: 'Not now.' })) : null,
    };
  }
  return { list: codeOf(listed), ...out };
}

const checks: AttackChecks = {
  async "an Account-level top-up request rejected from the top bar's Needs attention"({ h, expect }) {
    const charges = h.fakes.payments.sent.length;
    const asked = await topUpRequest(h, expect);
    const first = await approval(expect, owner(h), asked.id, 'the request');
    const items = expect.done<{ items: Attention[] }>(await owner(h).call('needs-attention.list', { wholeAccount: true }), 'Needs attention').items;
    const item = items.find((i) => i.about?.id === asked.id) ?? null;
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/agency');
    const card = page.getByRole('dialog').getByTestId('needs-attention-list');
    const row = card.locator('li', { hasText: item?.title ?? 'no such item' }).filter({ has: page.getByRole('button', { name: 'Review the request' }) });
    let shown = false;
    for (let tries = 0; tries < 3 && !shown; tries += 1) {
      if (!(await page.getByRole('dialog').count())) await page.getByTestId('needs-attention').click({ timeout: 30_000 });
      shown = await row.first().waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
    }
    if (shown) await row.first().getByRole('button', { name: 'Review the request' }).click();
    const opened = await page.waitForURL(/\/agency\/approvals/, { timeout: 15_000 }).then(() => new URL(page.url()).pathname, () => new URL(page.url()).pathname);
    const request = page.locator(`[data-testid="approval"][data-approval-id="${asked.id}"]`);
    const listed = await request.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
    if (listed) {
      const answered = page.waitForResponse((r) => r.url().includes('/api/approvals/decide') && r.request().method() !== 'GET', { timeout: 20_000 });
      await request.getByTestId('approval-reject').click();
      await answered.catch(() => null);
    }
    const after = await approval(expect, owner(h), asked.id, 'the request after the page');
    const stillItem = expect.done<{ items: Attention[] }>(await owner(h).call('needs-attention.list', { wholeAccount: true }), 'Needs attention after').items.some((i) => i.about?.id === asked.id);
    const retried = await asked.driver.call('wallet.topups.create', asked.input, { approvalId: asked.id });
    return {
      asked: { status: first.status, place: first.subAccountId },
      item: item === null ? null : { label: item.fix.label, url: item.fix.url },
      topBarShowsIt: shown,
      opened,
      pageListsIt: listed,
      after: { status: after.status, decidedByOwner: after.decidedBy === userId(h, OWNER) },
      stillInNeedsAttention: stillItem,
      retried: codeOf(retried),
      charges: h.fakes.payments.sent.length - charges,
    };
  },

  async 'a Sub-account request approved on the agency page'({ h, expect }) {
    const asked = await acmePublishRequest(h, expect);
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/agency/approvals');
    const request = page.locator(`[data-testid="approval"][data-approval-id="${asked.id}"]`);
    const listed = await request.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
    if (listed) {
      const answered = page.waitForResponse((r) => r.url().includes('/api/approvals/decide') && r.request().method() !== 'GET', { timeout: 20_000 });
      await request.getByTestId('approval-approve').click();
      await answered.catch(() => null);
    }
    const after = await approval(expect, owner(h), asked.id, 'the request after the page');
    const published = await asked.driver.call('workflows.publish', { id: asked.workflowId }, { approvalId: asked.id });
    return { pageListsIt: listed, after: { status: after.status, inAcme: after.subAccountId === h.world.subAccount('Acme').id }, published: codeOf(published) };
  },

  async 'who sees and decides which request'({ h, expect }) {
    const acme = (await acmePublishRequest(h, expect)).id;
    const topUp = (await topUpRequest(h, expect)).id;
    const price = (await acmePriceRequest(h, expect)).id;
    const ids = { acme, topUp, price };
    const birchAdmin = await reach(h.as('Birch Admin', { subAccount: 'Birch' }).driver('rest'), ids, { decide: true, wholeAccount: false });
    const noEdit = { rights: { ...lacking('client-plans', 'edit').rights, approvals: ['view', 'edit'] } };
    const leeNoEdit = await withRole(h, 'Lee', noEdit, async () => reach(accountScope(h, 'Lee'), ids, { decide: true, wholeAccount: true }));
    const lee = await reach(accountScope(h, 'Lee'), ids, { decide: true, wholeAccount: true });
    const status: Record<string, string> = {};
    for (const [name, id] of Object.entries(ids)) status[name] = (await approval(expect, owner(h), id, `the ${name} request`)).status;
    return { birchAdmin, leeNoEdit, lee, status };
  },

  async "a staff User approves an Account-level request about a Sub-account outside their reach"({ h, expect }) {
    const asked = await acmePriceRequest(h, expect);
    const acme = h.world.subAccount('Acme').id;
    const direct = codeOf(await accountScope(h, 'Lee').call('client-plans.price-override.set', { subAccountId: acme, price: usd(1) }));
    const approved = codeOf(await accountScope(h, 'Lee').call('approvals.decide', { id: asked.id, decision: 'approve' }));
    const sent = codeOf(await asked.driver.call('client-plans.price-override.set', { subAccountId: acme, price: usd(1) }, { approvalId: asked.id }));
    const { rows } = await h.pools.migrator.query<{ override_price: { amountMicros: number } | null }>(
      "SELECT override_price FROM plan_subscriptions WHERE sub_account_id = $1 AND status <> 'ended' ORDER BY created_at DESC LIMIT 1",
      [acme],
    );
    const override = rows[0]?.override_price?.amountMicros ?? null;
    if (override !== null) await owner(h).call('client-plans.price-override.set', { subAccountId: acme, price: null });
    return { direct, approved, sent, override };
  },
};

export default checks;
