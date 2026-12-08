// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string) => attackCheck<T>('client-plan-faults.ts', name, { h, expect: acceptanceExpect });

describe('a Sub-account created on a Client plan', () => {
  it("regression: clients.create given a Client plan of its Brand starts the Sub-account on it as client-plans.assign does: the answer and clients.get name the plan, and its subscription awaits payment", async () => {
    const out = await check<{ planId: string; answered: string | null; read: string | null; subscription: { status: string; clientPlanId: string } | null }>('a Sub-account created with a Client plan of its Brand');
    expect(out).toEqual({ planId: out.planId, answered: out.planId, read: out.planId, subscription: { status: 'awaiting-payment', clientPlanId: out.planId } });
  });
});

describe("a coupon's months", () => {
  type Point = { after: string; paid: boolean; price: number; monthsLeft: number | null; status: string };

  it('a coupon of 50% for 3 months on a plan at 99 discounts the first payment and the next two paid renewals, a failed payment counting none, and from then on the subscription charges 99 with no months left', async () => {
    const out = await check<{ assigned: { price: number; monthsLeft: number | null; status: string }; points: Point[] }>("a coupon's months over four paid renewals and a failed payment");
    expect(out.assigned).toEqual({ price: 49_500_000, monthsLeft: 3, status: 'awaiting-payment' });
    expect(out.points.map((p) => p.after)).toEqual(['the first payment', 'renewal 1', 'a failed payment', 'renewal 2', 'renewal 3', 'renewal 4']);
    const half = 49_500_000;
    expect(out.points.map((p) => ({ after: p.after, price: p.price, monthsLeft: p.monthsLeft ?? 0, status: p.status })), JSON.stringify(out.points)).toEqual([
      { after: 'the first payment', price: half, monthsLeft: 2, status: 'active' },
      { after: 'renewal 1', price: half, monthsLeft: 1, status: 'active' },
      { after: 'a failed payment', price: half, monthsLeft: 1, status: 'past-due' },
      { after: 'renewal 2', price: 99_000_000, monthsLeft: 0, status: 'active' },
      { after: 'renewal 3', price: 99_000_000, monthsLeft: 0, status: 'active' },
      { after: 'renewal 4', price: 99_000_000, monthsLeft: 0, status: 'active' },
    ]);
  });
});

describe("a Client plan's creation undone while a client is on it", () => {
  it("regression: the client keeps its plan's limits, seats and modules: after the undo (or its refusal) client-plans.seats.get still answers its plan, its 5 seats and its limit of 2 Contacts, a second Contact and an invitation still go through, a third Contact is refused, and Opportunities stays off", async () => {
    type Works = { seats: string; clientPlanId: string | null; usersLimit: number | null; contactsLimit: number | null; contact: string; invite: string; opportunities: string };
    const out = await check<{ planId: string; before: Works; undo: string; after: Works; pastLimit: string; signupAfter: string }>("a Client plan's creation undone while a client is on it");
    const working: Works = { seats: 'ok', clientPlanId: out.planId, usersLimit: 5, contactsLimit: 2, contact: 'ok', invite: 'ok', opportunities: out.before.opportunities };
    expect(out.before, 'before the undo').toEqual(working);
    expect(out.before.opportunities, 'Opportunities is off on the plan before the undo').not.toBe('ok');
    expect({ ...out.after, pastLimit: out.pastLimit }, `after the undo, which answered ${out.undo} (a sign-up to the plan then: ${out.signupAfter})`).toEqual({ ...working, pastLimit: 'invalid_input' });
    expect([out.undo, out.signupAfter], 'the undo goes through and the plan is off sale: nobody new signs up to it').toEqual(['ok', 'not_found']);
  });
});

describe('a trial that is not paid', () => {
  type Seen = { before: string; after: string | null; attention: { kind: string; title: string; about: string | null; inSubAccount: boolean }[] };

  it("a trial whose first charge fails goes past due with the Needs attention item an active plan's failed renewal gets", async () => {
    const out = await check<{ active: Seen; trial: Seen }>("a trial's first charge fails, beside an active plan's failed renewal");
    expect(out.active.before, 'the control is active').toBe('active');
    expect(out.active.after, 'the control goes past due').toBe('past-due');
    expect(out.active.attention.map((a) => [a.kind, a.about]), "the control's item").toEqual([['client-plans', 'plan-subscription']]);
    expect(out.trial).toEqual({ before: 'trialing', after: 'past-due', attention: out.active.attention });
  });

  it("a trial a day past its end with no payment is no longer trialing", async () => {
    const out = await check<{ before: string; daysPastEnd: number; after: string | null }>('a trial a day past its end with no payment');
    expect({ before: out.before, daysPastEnd: out.daysPastEnd }).toEqual({ before: 'trialing', daysPastEnd: 1 });
    expect(out.after).not.toBe('trialing');
  });
});

describe('a cancelled subscription at its cancelAt', () => {
  it("it ends a day past its cancelAt with no word from the provider, as the provider's own cancel ends one (the Sub-account paused), and the provider's cancel arriving later changes nothing and logs nothing", async () => {
    type Standing = { status: string | null; paused: boolean; clientOnPlan: boolean; seatsOnPlan: boolean; seatsSubscription: string | null };
    const out = await check<{ controlBefore: Standing; control: Standing; before: Standing; pastCancelAt: Standing; afterLate: Standing; lateLines: number }>("a cancelled subscription past its cancelAt, beside the provider's own cancel");
    expect(out.controlBefore, 'the control before the provider cancels').toMatchObject({ status: 'cancelling', paused: false });
    expect(out.control, "the control after the provider's cancel").toMatchObject({ status: 'ended', paused: true });
    expect(out.before, 'the second before the clock moves').toEqual(out.controlBefore);
    expect({ pastCancelAt: out.pastCancelAt, afterLate: out.afterLate, lateLines: out.lateLines }).toEqual({ pastCancelAt: out.control, afterLate: out.control, lateLines: 0 });
  });
});
