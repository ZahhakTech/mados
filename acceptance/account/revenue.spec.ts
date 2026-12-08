// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, SALE_TOOLS, owner, plan, subId, subscribe } from '../_support/account.ts';
import { OWNER, accountScope, deliver, usd, withoutRight } from '../_support/money.ts';
import { call, done, forbidden, mentions, refused } from '../_support/steps.ts';
import type { Out, z } from '../contracts/shared.ts';

type Revenue = Out<typeof A.RevenueGet>;
type Sub = z.output<typeof A.Subscription>;

const thisMonth = (): string => new Date().toISOString().slice(0, 7);
function nextMonth(): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
}

const usdOf = (list: readonly { amountMicros: number; currency: string }[]): number => list.find((m) => m.currency === 'USD')?.amountMicros ?? 0;

const paid = new WeakMap<Harness, Map<string, { subscription: Sub; paymentId: string }>>();

async function paying(h: Harness, expect: Expect, subs: readonly string[] = ['Acme', 'Birch']) {
  let known = paid.get(h);
  if (!known) paid.set(h, (known = new Map()));
  const monthly = await plan(h, expect, 'Monthly 100', { price: usd(100), interval: 'month' });
  const yearly = await plan(h, expect, 'Yearly 1200', { price: usd(1200), interval: 'year' });
  for (const sub of subs) {
    if (known.has(sub)) continue;
    known.set(sub, await subscribe(h, expect, sub, sub === 'Birch' ? yearly.id : monthly.id));
  }
  return known;
}

async function revenue(h: Harness, expect: Expect, who = OWNER): Promise<Revenue> {
  return done(expect, accountScope(h, who), A.RevenueGet, { month: thisMonth() }, `${who} opens revenue for this month`);
}

const line = (r: Revenue, h: Harness, sub: string) => r.lines.find((l) => l.subAccountId === subId(h, sub) && l.source === 'client-plan');

const TOOLS = [...SALE_TOOLS];

export const uses: BindingFile['uses'] = {
  'account.revenue.ac1': TOOLS,
  'account.revenue.ac2': TOOLS,
  'account.revenue.ac3': TOOLS,
  'account.revenue.ac5': TOOLS,
  'account.revenue.ac6': TOOLS,
  'account.revenue.ac7': TOOLS,
};

export default {
  'account.revenue.ac1': async ({ h, expect }) => {
    await paying(h, expect);
    const r = await revenue(h, expect);
    expect.equal(usdOf(r.mrr), 200_000_000, 'monthly recurring revenue is 200');
    expect.equal(line(r, h, 'Acme')?.mrr.amountMicros, 100_000_000, 'Acme adds 100');
    expect.equal(line(r, h, 'Birch')?.mrr.amountMicros, 100_000_000, 'Birch adds a twelfth of 1,200');
    expect.ok((line(r, h, 'Birch')?.how ?? '').length > 0, 'the breakdown shows how each adds to it');
  },
  'account.revenue.ac2': async ({ h, expect }) => {
    await paying(h, expect);
    await withoutRight(h, 'client-plans', 'view', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.RevenueGet, { month: thisMonth() }), `over ${d.surface}`);
    });
  },
  'account.revenue.ac3': async ({ h, expect }) => {
    await paying(h, expect, ['Acme', 'Birch', 'Cedar']);
    const r = await revenue(h, expect, 'Lee');
    const counted = [...new Set(r.lines.map((l) => l.subAccountId))].sort();
    expect.equal(counted, [subId(h, 'Birch'), subId(h, 'Cedar')].sort(), "only Birch's and Cedar's subscriptions count");
    expect.equal(usdOf(r.mrr), 200_000_000, 'and only they add up');
  },
  'account.revenue.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(owner(h), A.RevenueGet, { month: nextMonth() }), 'invalid_input', 'a month that has not started, through REST', 'month');
    mentions(expect, message, [nextMonth()], 'the error names the month');
  },
  'account.revenue.ac5': async ({ h, expect }) => {
    const birch = (await paying(h, expect)).get('Birch');
    if (!birch?.paymentId) throw new Error("Birch's payment is unknown");
    const before = await revenue(h, expect);
    const refund = await deliver(h, birch.subscription.paymentAccountId, {
      type: 'refund.succeeded',
      data: { refundId: `re_${randomUUID()}`, paymentId: birch.paymentId, amountMicros: 1_200_000_000, currency: 'USD' },
    });
    expect.ok(refund.ok, `the provider reports the refund: ${JSON.stringify(refund)}`);
    const after = await revenue(h, expect);
    expect.equal(usdOf(before.net) - usdOf(after.net), 1_200_000_000, "this month's figures drop by the refund");
    expect.ok(after.refunds.some((x) => x.subAccountId === subId(h, 'Birch') && x.amount.amountMicros === 1_200_000_000), 'and the breakdown names it');
  },
  'account.revenue.ac6': async ({ h, expect }) => {
    const acme = (await paying(h, expect)).get('Acme');
    if (!acme) throw new Error("Acme's subscription is unknown");
    const failed = await deliver(h, acme.subscription.paymentAccountId, {
      type: 'payment.failed',
      data: { paymentId: `pay_${randomUUID()}`, amountMicros: 100_000_000, currency: 'USD', subscriptionId: acme.subscription.id, reason: 'card_declined' },
    });
    expect.ok(failed.ok, `the provider reports the failed renewal: ${JSON.stringify(failed)}`);
    const r = await revenue(h, expect);
    expect.ok(r.failedPayments.some((f) => f.subAccountId === subId(h, 'Acme')), 'Acme is listed under failed payments');
    expect.equal(line(r, h, 'Acme')?.mrr.amountMicros, 100_000_000, 'and stays in monthly recurring revenue until its subscription ends');
  },
  'account.revenue.ac7': async ({ h, expect }) => {
    await paying(h, expect);
    const web = await revenue(h, expect);
    const mcp = await done(expect, h.assistant(OWNER, { subAccount: null }).driver('mcp'), A.RevenueGet, { month: thisMonth() }, "the assistant asks for this month's recurring revenue");
    expect.equal([mcp.mrr, mcp.lines], [web.mrr, web.lines], 'it gets the same figure and breakdown as the web');
  },
} satisfies Bindings;
