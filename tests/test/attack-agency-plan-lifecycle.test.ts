// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string) => attackCheck<T>('agency-plan-lifecycle.ts', name, { h, expect: acceptanceExpect });

type Said = { code: string; message: string | null; fields: string[] };

describe('selling a Client plan', () => {
  it("a Payment account is chosen on a Brand only once the provider's signed event says it is ready, and a plan with a setup fee and a trial is built on that Brand", async () => {
    const out = await check<{ connected: { canTakePayments: boolean; accountScope: boolean }; beforeReady: Said; readyDelivered: boolean; readyAfter: boolean | null; afterReady: Said; sellsThrough: boolean; plan: unknown }>(
      'a Payment account made ready by the provider and chosen on a Brand, and a plan built on it',
    );
    expect(out.connected).toEqual({ canTakePayments: false, accountScope: true });
    expect(out.beforeReady.code, JSON.stringify(out.beforeReady)).toBe('invalid_input');
    expect(out.beforeReady.fields).toContain('paymentAccountId');
    expect({ readyDelivered: out.readyDelivered, readyAfter: out.readyAfter, afterReady: out.afterReady.code, sellsThrough: out.sellsThrough }).toEqual({ readyDelivered: true, readyAfter: true, afterReady: 'ok', sellsThrough: true });
    expect(out.plan).toEqual({ onBrand: true, price: 99_000_000, setupFee: 49_000_000, trialDays: 14 });
  });

  it('a trial bought with a card takes only the setup fee and runs 14 days; its end is charged at the plan price for a month; a declined renewal leaves it past due, so the client list and Needs attention say so', async () => {
    type Out = {
      amountDue: number;
      provider: { price: number; trialDays: number; setupFee: number | null } | null;
      trial: { status: string; daysLeft: number | null; payments: number; billing: string | null };
      charged: { status: string; daysLeft: number | null; payments: number; price: number };
      declined: { status: string; billing: string | null; attention: { kind: string; title: string; about: string | null }[] };
    };
    const out = await check<Out>('a trial sign-up with a setup fee, its end charged, then a renewal declined');
    expect(out.amountDue).toBe(49_000_000);
    expect(out.provider).toMatchObject({ price: 99_000_000, trialDays: 14, setupFee: 49_000_000 });
    expect(out.trial).toEqual({ status: 'trialing', daysLeft: 14, payments: 1, billing: 'trialing' });
    expect(out.charged).toEqual({ status: 'active', daysLeft: 30, payments: 2, price: 99_000_000 });
    expect(out.declined.status).toBe('past-due');
    expect(out.declined.billing).toBe('past-due');
    expect(out.declined.attention.map((a) => [a.kind, a.about])).toEqual([['client-plans', 'plan-subscription']]);
    expect(out.declined.attention[0]?.title).toMatch(/payment failed/i);
  });

  it('an upgrade halfway through a period charges half the difference at once and a downgrade credits it, the provider charging each new price from now', async () => {
    type Side = { proration: number; plan: boolean; provider: { price: number; from: string | null } | null };
    const out = await check<{ daysLeft: number | null; up: Side & { price: number }; down: Side & { switchedOff: string[] } }>('an upgrade and a downgrade halfway through a period');
    expect(out.daysLeft).toBe(15);
    expect(Math.abs(out.up.proration - 25_000_000), `upgrade proration ${out.up.proration}`).toBeLessThan(100_000);
    expect(Math.abs(out.down.proration + 25_000_000), `downgrade proration ${out.down.proration}`).toBeLessThan(100_000);
    expect({ plan: out.up.plan, price: out.up.price, provider: out.up.provider }).toEqual({ plan: true, price: 99_000_000, provider: { price: 99_000_000, from: 'now' } });
    expect({ plan: out.down.plan, switchedOff: out.down.switchedOff, provider: out.down.provider }).toEqual({ plan: true, switchedOff: ['opportunities'], provider: { price: 49_000_000, from: 'now' } });
  });

  it('an upgrade during a trial, when nothing was paid for the period, answers no proration to charge, and the trial goes on', async () => {
    const out = await check<{ status: string; trialDaysLeft: number | null; changed: string; proration: number | null; statusAfter: string | null }>('an upgrade during a trial');
    expect({ status: out.status, trialDaysLeft: out.trialDaysLeft, changed: out.changed }).toEqual({ status: 'trialing', trialDaysLeft: 14, changed: 'ok' });
    expect(out.proration, JSON.stringify(out)).toBe(0);
  });

  it("a paid plan cancelled runs to its period's end, the provider told to stop then, and the provider's cancel then ends it and pauses the Sub-account; an unpaid one cancelled ends at once", async () => {
    const out = await check<{ periodEnd: unknown; atEnd: unknown; atOnce: unknown }>('a cancel at the period end and a cancel at once');
    expect(out.periodEnd).toEqual({ status: 'cancelling', cancelAtIsPeriodEnd: true, paused: false, provider: 'period-end' });
    expect(out.atEnd).toEqual({ status: 'ended', paused: true });
    expect(out.atOnce).toEqual({ status: 'ended', provider: 'now', endsNow: true });
  });

  it("a special price for one client reaches the provider from its renewal and is charged then; the other client on the plan keeps the plan's price", async () => {
    const out = await check<{ set: unknown; provider: { a: { price: number; from: string | null } | null; b: number | null }; renewed: unknown }>('a special price for one client');
    expect(out.set).toEqual({ answered: 79_000_000, override: 79_000_000 });
    expect(out.provider).toEqual({ a: { price: 79_000_000, from: 'renewal' }, b: 99_000_000 });
    expect(out.renewed).toEqual({ a: 79_000_000, b: 99_000_000 });
  });

  it("a subscription moved to another Payment account answers the new account's page, the old one is told to stop at the period's end, a late payment on the old one moves nothing, and the new one renews it", async () => {
    const out = await check<{ moved: unknown; providerEnds: (string | null)[]; oldPayment: unknown; newRenewal: unknown }>('subscriptions moved to another Payment account');
    expect(out.moved).toEqual({ onSecond: true, pages: 1 });
    expect(out.providerEnds).toContain('period-end');
    expect(out.oldPayment).toEqual({ delivered: true, periodMoved: false });
    expect(out.newRenewal).toEqual({ delivered: true, status: 'active', periodMoved: true });
  });

  it("the Create Sub-account dialog on a Client plan shows the payment page's link clients.create answered, and the new Sub-account awaits payment on the plan", async () => {
    const out = await check<{ link: boolean | null; answerNamesLink: boolean; subscription: unknown }>("the Create Sub-account dialog's payment link for a Client plan");
    expect(out).toEqual({ link: true, answerNamesLink: true, subscription: { status: 'awaiting-payment', onPlan: true, atProvider: true } });
  }, 300_000);
});

describe('a plan whose Brand has no Payment account', () => {
  it('creating a Sub-account on it and putting one on it are refused in words naming the Client plan, and nothing is made', async () => {
    const out = await check<{ planCreated: unknown; create: Said; assign: Said; checkout: Said; signupPage: string; made: unknown }>('a plan whose Brand has no Payment account');
    expect(out.planCreated).toBe('ok');
    expect(out.create.code).toBe('invalid_input');
    expect(out.create.fields).toContain('clientPlanId');
    expect(out.create.message).toMatch(/Payment account/);
    expect(out.assign.code).toBe('invalid_input');
    expect(out.assign.message).toMatch(/Payment account/);
    expect(out.signupPage).toBe('gone');
    expect(out.made).toEqual({ subAccountsNamed: 0, signups: 0, subscriptions: 0 });
  });

  it("regression: a checkout for it by the Account's staff is refused in words naming the Payment account, as the module promises, not answered not found for a plan the Account lists", async () => {
    const out = await check<{ checkout: Said; made: unknown }>('a plan whose Brand has no Payment account');
    expect(out.made).toEqual({ subAccountsNamed: 0, signups: 0, subscriptions: 0 });
    expect(out.checkout.code, JSON.stringify(out.checkout)).toBe('invalid_input');
    expect(out.checkout.fields).toContain('paymentAccountId');
  });
});

describe('billing manipulation', () => {
  type Seen = { codes: Record<string, string>; after: { status: string; samePlan: boolean; override: number | null } };
  let inside: { reached: string; seen: Record<string, Seen> } | undefined;
  const measured = async () => (inside ??= await check<{ reached: string; seen: Record<string, Seen> }>("who may change a client's plan from inside it"));
  const refused = (code: string | undefined) => code === 'forbidden' || code === 'not_found';
  const untouched = { status: 'active', samePlan: true, override: null };

  it("from inside a Sub-account, its Admin and its User cannot put it on another plan, change its plan or give it a special price; a custom Role without edit in Client plans can do none of that nor cancel, inside it or at Account scope", async () => {
    const out = await measured();
    expect(out.reached).toBe('ok');
    const letThrough = Object.entries(out.seen).flatMap(([who, seen]) =>
      Object.entries(seen.codes)
        .filter(([tool, code]) => !refused(code) && !(tool === 'cancel' && (who === 'Cedar Admin' || who === 'Cedar User')))
        .map(([tool, code]) => `${who}: ${tool} ${code}`),
    );
    expect(letThrough, JSON.stringify(out.seen)).toEqual([]);
    for (const who of ['Sam without edit, inside Cedar', 'Sam without edit, at Account scope']) expect(out.seen[who]?.after, who).toEqual(untouched);
  });

  it("from inside a Sub-account, its User (the built-in User Role) cannot cancel its Client plan (only its Owner, and Account staff, may)", async () => {
    const out = await measured();
    expect(refused(out.seen['Cedar User']?.codes['cancel']), JSON.stringify(out.seen['Cedar User'])).toBe(true);
    expect(out.seen['Cedar User']?.after).toEqual(untouched);
  });

  it("from inside a Sub-account, its Admin cannot cancel its Client plan (only its Owner, and Account staff, may)", async () => {
    const out = await measured();
    expect(refused(out.seen['Cedar Admin']?.codes['cancel']), JSON.stringify(out.seen['Cedar Admin'])).toBe(true);
    expect(out.seen['Cedar Admin']?.after).toEqual(untouched);
  });

  it("another Account's Owner is told every Client plan tool's answer is not found for a client of Harbor's, and the client's plan is untouched", async () => {
    const out = await check<{ codes: Record<string, string>; after: unknown }>("another Account names a client's plan");
    for (const [tool, code] of Object.entries(out.codes)) expect(code, tool).toBe('not_found');
    expect(out.after).toEqual({ status: 'active', override: null, account: true });
  });

  it("the provider's events replayed, forged under a wrong secret, edited after signing or posted under another Account's Payment account start no trial, extend no period and mark nothing paid", async () => {
    type Out = {
      signup: { forged: { delivered: boolean; subAccounts: number }; real: { delivered: boolean; status: string }; replayed: { delivered: boolean; subAccounts: number; payments: number; status: string; periodSame: boolean } };
      renewal: { first: { delivered: boolean; moved: boolean }; replayed: { delivered: boolean; periodSame: boolean; payments: number[] }; forged: { delivered: boolean; periodSame: boolean }; edited: { delivered: boolean; periodSame: boolean } };
      otherAccount: { delivered: string; status: string; payments: number };
    };
    const out = await check<Out>("the provider's events replayed, forged and edited");
    expect(out.signup.forged).toEqual({ delivered: false, subAccounts: 0 });
    expect(out.signup.real).toEqual({ delivered: true, status: 'trialing' });
    expect(out.signup.replayed).toMatchObject({ subAccounts: 1, payments: 1, status: 'trialing', periodSame: true });
    expect(out.renewal.first).toEqual({ delivered: true, moved: true });
    expect(out.renewal.replayed.periodSame).toBe(true);
    expect(out.renewal.replayed.payments[0]).toBe(out.renewal.replayed.payments[1]);
    expect(out.renewal.forged).toEqual({ delivered: false, periodSame: true });
    expect(out.renewal.edited).toEqual({ delivered: false, periodSame: true });
    expect(out.otherAccount).toEqual({ delivered: 'ok', status: 'awaiting-payment', payments: 0 });
  });
});

describe("the client list's billing state", () => {
  it("a paused Sub-account on no Client plan reads none and is not among billingState ['paused']; one paused on a plan reads paused and is; the Active view leaves both out", async () => {
    const out = await check<{ state: { none: string | null; onPlan: string | null; ended: string | null }; pausedFilter: string[]; active: string[]; pausedView: string[] }>("a paused Sub-account's billing state in the client list");
    expect({ none: out.state.none, onPlan: out.state.onPlan }).toEqual({ none: 'none', onPlan: 'paused' });
    const [none, onPlan] = [0, 1].map((i) => out.pausedView[i]);
    expect(out.pausedView.length, JSON.stringify(out)).toBe(3);
    expect(out.pausedFilter).toContain(onPlan);
    expect(out.pausedFilter).not.toContain(none);
    expect(out.active).toEqual([]);
  });
});
