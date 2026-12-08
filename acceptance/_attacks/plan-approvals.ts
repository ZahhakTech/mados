// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks, AttackContext } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { accountId, actionEntries, brandId, connectAccountPayments, harborPay, owner, plan } from '../_support/account.ts';
import { HARBOR_ADMIN, OWNER, accountScope, deliver, usd } from '../_support/money.ts';
import { entries } from '../_support/steps.ts';

type Money = { amountMicros: number; currency: string };
type Subscription = { id: string; clientPlanId: string; status: string; price: Money; paymentAccountId: string };
type Seats = { clientPlanId: string | null; subscription: Subscription | null };
type Approval = { id: string; status: string; tool: string };

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const approvalIdOf = (outcome: Outcome): string | null => (outcome.ok ? null : (outcome.error.approval?.id ?? null));

const CALLERS: Record<string, (h: Harness) => Driver> = {
  'the Owner in the web app': (h) => owner(h),
  "the Owner's Connected assistant": (h) => h.assistant(OWNER, { subAccount: null }).driver('mcp'),
  "the Owner's in-app assistant": (h) => h.inAppAssistant(OWNER, { subAccount: null }).driver('internal'),
};
const OWNER_CALLER = 'the Owner in the web app';

const tiers = async (h: Harness, expect: Expect) => ({
  essentials: await plan(h, expect, 'Essentials', { price: usd(49) }),
  growth: await plan(h, expect, 'Growth', { price: usd(99) }),
  premier: await plan(h, expect, 'Premier', { price: usd(249) }),
});

const BUSINESSES = [
  'Lakeside Physio', 'Bramley Dental', 'Harcourt Pilates', 'Ashdown Osteopathy', 'Tidewater Podiatry', 'Wrenfield Optometry', 'Orchard Yoga', 'Marlow Veterinary',
  'Fernhill Chiropractic', 'Castle Street Barbers', 'Oakridge Hearing', 'Saltmarsh Bakery', 'Penrose Framing', 'Linden Court Dental', 'Hollybank Nursery', 'Kingsmead Tutors',
  'Riverbend Cycles', 'Thornbury Florist', 'Abbey Road Physio', 'Greenway Landscapes', 'Juniper Lane Spa', 'Whitlock Accounting', 'Ember Street Kitchen', 'Calder Roofing',
  'Stonebridge Dental', 'Maple Row Opticians', 'Northgate Joinery', 'Willowbrook Kennels', 'Seaview Guesthouse', 'Pinecrest Plumbing', 'Hartley Photography', 'Elmfield Pharmacy',
];
let taken = 0;

function businessName(): string {
  const name = BUSINESSES[taken++];
  if (name === undefined) throw new Error('every business name is taken: add more');
  return name;
}

async function freshClient(h: Harness, expect: Expect): Promise<string> {
  const name = businessName();
  return expect.done<{ id: string }>(await owner(h).call('clients.create', { name, timeZone: 'Europe/London', brandId: brandId(h) }), `the new client ${name}`).id;
}

async function paidClient(h: Harness, expect: Expect): Promise<{ id: string; sub: Subscription }> {
  const { growth } = await tiers(h, expect);
  const id = await freshClient(h, expect);
  const { subscription } = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: id, clientPlanId: growth.id }), "the Owner putting it on 'Growth'");
  const paid = await deliver(h, subscription.paymentAccountId, {
    type: 'payment.succeeded',
    data: { paymentId: `pay_${randomUUID()}`, subscriptionId: subscription.id, amountMicros: subscription.price.amountMicros, currency: subscription.price.currency },
  });
  expect.ok(paid.ok, `the provider reports its first period paid: ${JSON.stringify(paid)}`);
  const sub = expect.done<Seats>(await owner(h).call('client-plans.seats.get', { subAccountId: id }), 'its subscription once paid').subscription;
  if (!sub || sub.status !== 'active') throw new Error(`the client is not on a paid, active plan: ${JSON.stringify(sub)}`);
  return { id, sub };
}

const second = new WeakMap<Harness, string>();

async function secondAccount(h: Harness, expect: Expect): Promise<string> {
  const known = second.get(h);
  if (known !== undefined) return known;
  await harborPay(h, expect);
  const made = (await connectAccountPayments(h, expect)).id;
  second.set(h, made);
  return made;
}

interface Row {
  id: string;
  clientPlanId: string;
  status: string;
  price: Money;
  overridePrice: Money | null;
  paymentAccountId: string;
}

async function rowsOf(h: Harness, client: string): Promise<Row[]> {
  const { rows } = await h.pools.migrator.query<Row>(
    `SELECT id, client_plan_id AS "clientPlanId", status, price, override_price AS "overridePrice", payment_account_id AS "paymentAccountId"
       FROM plan_subscriptions WHERE sub_account_id = $1 ORDER BY created_at, id`,
    [client],
  );
  return rows;
}

const running = (h: Harness, id: string) => [...h.fakes.payments.subscriptions.values()].filter((s) => s.reference.id === id);

async function entriesAbout(h: Harness, tool: string, client: string): Promise<number> {
  const ids = [client, ...(await rowsOf(h, client)).map((r) => r.id)];
  return (await actionEntries(h, tool, 'Harbor')).filter((e) => {
    const lines = JSON.stringify(e.lines);
    return ids.some((id) => lines.includes(id));
  }).length;
}

const sentSoFar = (h: Harness) => ({ emails: h.fakes.email.sent.length, texts: h.fakes.sms.sent.length, charges: h.fakes.payments.sent.length });

async function waitingInList(h: Harness, expect: Expect, id: string): Promise<{ status: string; tool: string } | null> {
  let cursor: string | undefined;
  for (;;) {
    const page = expect.done<{ approvals: Approval[]; cursor: string | null }>(await owner(h).call('approvals.list', { status: 'waiting', ...(cursor === undefined ? {} : { cursor }) }), "the Owner's Approvals list");
    const found = page.approvals.find((a) => a.id === id);
    if (found) return { status: found.status, tool: found.tool };
    if (page.cursor === null) return null;
    cursor = page.cursor;
  }
}

async function asked<S, A = undefined>(ctx: AttackContext, caller: string, tool: string, input: Record<string, unknown>, state: () => Promise<S>, read?: (first: Outcome) => A) {
  const { h, expect } = ctx;
  const make = CALLERS[caller];
  if (!make) throw new Error(`no caller named ${caller}`);
  const d = make(h);
  await h.engine?.settle();
  const before = await state();
  const first = await d.call(tool, input);
  await h.engine?.settle();
  const approvalId = approvalIdOf(first);
  const request = approvalId === null ? null : await waitingInList(h, expect, approvalId);
  const afterCall = await state();
  let approved: { decided: string; answered: string; state: S } | null = null;
  if (approvalId !== null) {
    const decision = await accountScope(h, HARBOR_ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' });
    const again = await d.call(tool, input, { approvalId });
    await h.engine?.settle();
    approved = { decided: decision.ok ? (decision.data as Approval).status : decision.error.code, answered: said(again), state: await state() };
  }
  return { before, answered: said(first), request, afterCall, approved, ...(read ? { answer: read(first) } : {}) };
}

const assign = (caller: string) => async (ctx: AttackContext) => {
  const { h, expect } = ctx;
  const { growth } = await tiers(h, expect);
  const client = await freshClient(h, expect);
  await h.engine?.settle();
  const mark = sentSoFar(h);
  const state = async () => {
    const rows = await rowsOf(h, client);
    const now = sentSoFar(h);
    return {
      subscription: expect.done<Seats>(await owner(h).call('client-plans.seats.get', { subAccountId: client }), 'its plan').subscription?.status ?? null,
      subscriptions: rows.length,
      pages: rows.flatMap((r) => running(h, r.id)).length,
      emails: now.emails - mark.emails,
      texts: now.texts - mark.texts,
      charges: now.charges - mark.charges,
      entries: await entriesAbout(h, 'client-plans.assign', client),
    };
  };
  return asked(ctx, caller, 'client-plans.assign', { subAccountId: client, clientPlanId: growth.id }, state);
};

const change = (caller: string, to: 'premier' | 'essentials') => async (ctx: AttackContext) => {
  const { h, expect } = ctx;
  const plans = await tiers(h, expect);
  const names = new Map<string, string>([[plans.essentials.id, 'Essentials'], [plans.growth.id, 'Growth'], [plans.premier.id, 'Premier']]);
  const client = await paidClient(h, expect);
  await h.engine?.settle();
  const mark = sentSoFar(h);
  const state = async () => {
    const row = (await rowsOf(h, client.id)).at(-1);
    const provider = running(h, client.sub.id).at(-1);
    return {
      plan: row ? (names.get(row.clientPlanId) ?? row.clientPlanId) : null,
      status: row?.status ?? null,
      price: row?.price.amountMicros ?? null,
      providerPrice: provider?.price.amountMicros ?? null,
      providerChanged: provider?.changed ?? null,
      charges: sentSoFar(h).charges - mark.charges,
      entries: await entriesAbout(h, 'client-plans.change', client.id),
    };
  };
  return asked(ctx, caller, 'client-plans.change', { subAccountId: client.id, clientPlanId: plans[to].id }, state);
};

const override = (caller: string) => async (ctx: AttackContext) => {
  const { h, expect } = ctx;
  const client = await paidClient(h, expect);
  const state = async () => {
    const row = (await rowsOf(h, client.id)).at(-1);
    const provider = running(h, client.sub.id).at(-1);
    return {
      overridePrice: row?.overridePrice?.amountMicros ?? null,
      providerPrice: provider?.price.amountMicros ?? null,
      providerChanged: provider?.changed ?? null,
      entries: await entriesAbout(h, 'client-plans.price-override.set', client.id),
    };
  };
  return asked(ctx, caller, 'client-plans.price-override.set', { subAccountId: client.id, price: usd(79) }, state);
};

const move = (caller: string) => async (ctx: AttackContext) => {
  const { h, expect } = ctx;
  const to = await secondAccount(h, expect);
  const client = await paidClient(h, expect);
  const state = async () => {
    const row = (await rowsOf(h, client.id)).at(-1);
    return {
      paymentAccount: row === undefined ? null : row.paymentAccountId === to ? 'second' : row.paymentAccountId === client.sub.paymentAccountId ? 'first' : row.paymentAccountId,
      providerPages: running(h, client.sub.id).map((s) => s.ended),
      entries: await entriesAbout(h, 'client-plans.subscriptions.move', client.id),
    };
  };
  return asked(ctx, caller, 'client-plans.subscriptions.move', { subscriptionIds: [client.sub.id], paymentAccountId: to }, state);
};

const count = async (h: Harness, sql: string, values: unknown[]): Promise<number> => (await h.pools.migrator.query<{ n: number }>(sql, values)).rows[0]?.n ?? -1;

const create = (caller: string, onPlan: boolean) => async (ctx: AttackContext) => {
  const { h, expect } = ctx;
  const { growth } = await tiers(h, expect);
  const harbor = accountId(h, 'Harbor');
  const name = businessName();
  const held = async () => ({
    clients: await count(h, 'SELECT count(*)::int AS n FROM sub_accounts WHERE account_id = $1', [harbor]),
    trashed: await count(h, 'SELECT count(*)::int AS n FROM client_settings WHERE account_id = $1 AND deleted_at IS NOT NULL', [harbor]),
    subscriptions: await count(h, 'SELECT count(*)::int AS n FROM plan_subscriptions WHERE account_id = $1', [harbor]),
    pages: h.fakes.payments.subscriptions.size,
  });
  await h.engine?.settle();
  const mark = await held();
  const state = async () => {
    const now = await held();
    const made = (await h.pools.migrator.query<{ id: string }>('SELECT id FROM sub_accounts WHERE account_id = $1 AND name = $2 ORDER BY id', [harbor, name])).rows;
    const first = made[0]?.id;
    const row = first === undefined ? undefined : (await rowsOf(h, first)).at(-1);
    return {
      named: made.length,
      clients: now.clients - mark.clients,
      trashed: now.trashed - mark.trashed,
      subscriptions: now.subscriptions - mark.subscriptions,
      pages: now.pages - mark.pages,
      plan: row === undefined ? null : row.clientPlanId === growth.id ? 'Growth' : row.clientPlanId,
      subscription: row?.status ?? null,
      by: first === undefined ? [] : (await entries(h, first)).map((e) => e.principalKind),
    };
  };
  const read = (first: Outcome) => {
    const data = first.ok ? (first.data as { clientPlanId?: string | null; paymentRequestUrl?: string | null }) : null;
    return { paymentRequestUrl: typeof data?.paymentRequestUrl === 'string' && /^https?:\/\//.test(data.paymentRequestUrl), onGrowth: data?.clientPlanId === growth.id };
  };
  return asked(ctx, caller, 'clients.create', { name, timeZone: 'Europe/London', brandId: brandId(h), ...(onPlan ? { clientPlanId: growth.id } : {}) }, state, read);
};

const checks: AttackChecks = {};
for (const caller of Object.keys(CALLERS)) {
  checks[`client-plans.assign by ${caller}`] = assign(caller);
  checks[`client-plans.change to a dearer plan by ${caller}`] = change(caller, 'premier');
  checks[`client-plans.change to a cheaper plan by ${caller}`] = change(caller, 'essentials');
  checks[`clients.create on a plan by ${caller}`] = create(caller, true);
  checks[`clients.create on no plan by ${caller}`] = create(caller, false);
  if (caller === OWNER_CALLER) continue;
  checks[`client-plans.price-override.set by ${caller}`] = override(caller);
  checks[`client-plans.subscriptions.move by ${caller}`] = move(caller);
}

export default checks;
