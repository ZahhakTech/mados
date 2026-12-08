// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/money.ts';
import { P as PAY } from '../_support/payments.ts';
import { open } from '../_support/sites.ts';
import { ADMIN, poll } from '../_support/steps.ts';
import * as RP from '../contracts/reporting.ts';
import type { In } from '../contracts/shared.ts';
import { DAY, M, SAM, asLacking, call, done, mentions, refused, rest } from './helpers.ts';
import { AFFILIATE_TOOLS, BROWSER, PAY_TOOLS, affiliate, commissionsWhen, oneTime, pays, person, program, referred } from './affiliates-support.ts';

const amount = (n: number) => usd(n).amountMicros;

function monthOf(at: number): { from: string; to: string } {
  const d = new Date(at);
  return { from: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(), to: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString() };
}

async function nextMonth(h: Harness): Promise<void> {
  const d = new Date(h.clock.now());
  const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 2, 12);
  await h.clock.advance(target - h.clock.now());
  await h.engine?.settle();
}

async function figure(h: Harness, expect: Expect, metric: string, period: { from: string; to: string }, affiliateId: string, want: number, d = rest(h, SAM)): Promise<number | null> {
  let last: number | null = null;
  const read = async () => (await done(expect, d, RP.MetricQuery, { metric, period, filter: { field: 'affiliateId', op: 'is', value: affiliateId } } as In<typeof RP.MetricQuery>, `reading ${metric}`)).total.value;
  await poll(async () => {
    last = await read();
    return last === want ? true : null;
  }, `${metric} reaching ${want}`, 30_000).catch(() => undefined);
  return last;
}

export const uses: BindingFile['uses'] = {
  'marketing.affiliate.report.ac1': [...AFFILIATE_TOOLS, 'affiliates.clicks.record', 'affiliates.sales.add'],
  'marketing.affiliate.report.ac2': [...AFFILIATE_TOOLS, 'affiliates.sales.add'],
  'marketing.affiliate.report.ac3': AFFILIATE_TOOLS,
  'marketing.affiliate.report.ac4': [...PAY_TOOLS, 'payments.refunds.create'],
  'marketing.affiliate.report.ac5': [...AFFILIATE_TOOLS, 'affiliates.sales.add'],
};

const bound = {
  'marketing.affiliate.report.ac1': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20, { landingUrl: 'https://acme.example/coaching' });
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    for (let i = 0; i < 40; i++) {
      const visit = await open(h, ada.referralUrl, { 'user-agent': BROWSER });
      expect.equal(visit.status, 302, `click ${i + 1} on Ada's link leads on to the landing page`);
    }
    for (let i = 0; i < 4; i++) await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }, `paid sale ${i + 1}`);
    const last = monthOf(h.clock.now());
    await nextMonth(h);
    const got = {
      clicks: await figure(h, expect, 'affiliates.clicks', last, ada.id, 40),
      sales: await figure(h, expect, 'affiliates.sales', last, ada.id, 4),
      revenue: await figure(h, expect, 'affiliates.revenue', last, ada.id, amount(400)),
      commissions: await figure(h, expect, 'affiliates.commissions-owed', last, ada.id, amount(80)),
    };
    expect.equal(got, { clicks: 40, sales: 4, revenue: amount(400), commissions: amount(80) }, 'Ada shows 40 clicks, 4 sales, 400 in revenue and 80 in commissions for last month');
  },

  'marketing.affiliate.report.ac2': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }, 'a sale');
    const period = monthOf(h.clock.now());
    await asLacking(h, 'marketing', ['view'], async (d) => refused(expect, await call(d, RP.MetricQuery, { metric: 'affiliates.revenue', period, filter: { field: 'programId', op: 'is', value: p.id } } as In<typeof RP.MetricQuery>), 'forbidden', "opening the program's figures"));
  },

  'marketing.affiliate.report.ac3': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const now = h.clock.now();
    const message = refused(
      expect,
      await call(rest(h, SAM), RP.MetricQuery, { metric: 'affiliates.revenue', period: { from: new Date(now).toISOString(), to: new Date(now - 7 * DAY).toISOString() }, filter: { field: 'programId', op: 'is', value: p.id } } as In<typeof RP.MetricQuery>),
      'invalid_input',
      'a period that ends before it starts',
      'period',
    );
    mentions(expect, message, ['not valid'], 'the error says the period is not valid');
  },

  'marketing.affiliate.report.ac4': async ({ h, expect }) => {
    const { program: p, product } = await program(h, expect, 20);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    await referred(h, expect, ada, bob.id);
    const payment = await pays(h, expect, bob.id, oneTime(product).id);
    await commissionsWhen(h, expect, ada.id, (x) => x.length === 1, "the sale's commission, made from the payment");
    const march = monthOf(h.clock.now());
    await nextMonth(h);
    await done(expect, rest(h, ADMIN), PAY.RefundCreate, { paymentId: payment.id, reason: 'requested_by_customer' }, 'refunding the sale the next month');
    const april = monthOf(h.clock.now());
    expect.equal(await figure(h, expect, 'affiliates.revenue', march, ada.id, amount(100)), amount(100), 'the first month keeps the sale');
    expect.equal(await figure(h, expect, 'affiliates.revenue', april, ada.id, -amount(100)), -amount(100), 'the next shows minus 100 in revenue');
    expect.equal(await figure(h, expect, 'affiliates.commissions-owed', april, ada.id, -amount(20)), -amount(20), 'and minus 20 in commissions');
  },

  'marketing.affiliate.report.ac5': async ({ h, expect }) => {
    const { program: p } = await program(h, expect, 20);
    const { affiliate: ada, contact } = await affiliate(h, expect, p.id, 'Ada');
    const { affiliate: bob } = await affiliate(h, expect, p.id, 'Bob');
    await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }, "Ada's sale");
    await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: bob.id, amount: usd(300) }, "Bob's sale");
    const period = monthOf(h.clock.now());
    const portal = h.member('Acme', contact.id).driver('internal');
    const all = await poll(async () => {
      const out = await call(portal, RP.MetricQuery, { metric: 'affiliates.revenue', period } as In<typeof RP.MetricQuery>);
      return out.ok && (out.data as { total: { value: number | null } }).total.value === amount(100) ? out : null;
    }, 'her own revenue', 30_000).catch(async () => call(portal, RP.MetricQuery, { metric: 'affiliates.revenue', period } as In<typeof RP.MetricQuery>));
    expect.ok(all.ok && (all.data as { total: { value: number | null } }).total.value === amount(100), `Ada sees only her own figures (${JSON.stringify(all).slice(0, 300)})`);
    const bobs = await call(portal, RP.MetricQuery, { metric: 'affiliates.revenue', period, filter: { field: 'affiliateId', op: 'is', value: bob.id } } as In<typeof RP.MetricQuery>);
    expect.ok(!bobs.ok || (bobs.data as { total: { value: number | null } }).total.value !== amount(300), `nothing about Bob (${JSON.stringify(bobs).slice(0, 300)})`);
  },
} satisfies Bindings;

const METRICS = "waits for affiliates' Metrics (affiliates.clicks, .sales, .revenue, .commissions-owed) in metrics.query, which comes later; its binding waits in `waiting` below";

const WAITING: readonly string[] = [];

const FAILING: Record<string, string> = {
};

export const pending: BindingFile['pending'] = { ...Object.fromEntries(WAITING.map((key) => [key, METRICS])), ...FAILING };

export const waiting: Bindings = Object.fromEntries(Object.entries(bound).filter(([key]) => WAITING.includes(key)));

export const failing: Bindings = Object.fromEntries(Object.entries(bound).filter(([key]) => key in FAILING));

export default Object.fromEntries(Object.entries(bound).filter(([key]) => !WAITING.includes(key) && !(key in FAILING))) satisfies Bindings;
