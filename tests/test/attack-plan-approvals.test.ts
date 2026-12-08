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

interface Seen<S, A = undefined> {
  before: S;
  answered: string;
  request: { status: string; tool: string } | null;
  afterCall: S;
  approved: { decided: string; answered: string; state: S } | null;
  answer?: A;
}

const check = <S, A = undefined>(name: string) => attackCheck<Seen<S, A>>('plan-approvals.ts', name, { h, expect: acceptanceExpect });

const OWNER = 'the Owner in the web app';
const CONNECTED = "the Owner's Connected assistant";
const IN_APP = "the Owner's in-app assistant";

const atOnce = <S>(before: S, done: S): Seen<S> => ({ before, answered: 'ok', request: null, afterCall: done, approved: null });

const afterApproval = <S>(tool: string, before: S, done: S): Seen<S> => ({
  before,
  answered: 'approval_required',
  request: { status: 'waiting', tool },
  afterCall: before,
  approved: { decided: 'approved', answered: 'ok', state: done },
});

describe('client-plans.assign for a client on no plan', () => {
  type Assigned = { subscription: string | null; subscriptions: number; pages: number; emails: number; texts: number; charges: number; entries: number };
  const NONE: Assigned = { subscription: null, subscriptions: 0, pages: 0, emails: 0, texts: 0, charges: 0, entries: 0 };
  const ONCE: Assigned = { subscription: 'awaiting-payment', subscriptions: 1, pages: 1, emails: 0, texts: 0, charges: 0, entries: 1 };
  const title = (caller: string) =>
    `${caller} is answered at once with no approval asked: the client's one subscription awaits payment, with one payment page at the provider and one Activity log entry, no email or text sent and nothing charged`;
  const assigned = async (caller: string) => expect(await check<Assigned>(`client-plans.assign by ${caller}`)).toEqual(atOnce(NONE, ONCE));

  it(title(OWNER), () => assigned(OWNER));

  it(title(CONNECTED), () => assigned(CONNECTED));

  it(title(IN_APP), () => assigned(IN_APP));
});

describe('client-plans.change for a client on a paid, active plan', () => {
  type Changed = { plan: string | null; status: string | null; price: number | null; providerPrice: number | null; providerChanged: string | null; charges: number; entries: number };
  const GROWTH: Changed = { plan: 'Growth', status: 'active', price: 99_000_000, providerPrice: 99_000_000, providerChanged: null, charges: 0, entries: 0 };
  const changedTo = (plan: string, price: number): Changed => ({ plan, status: 'active', price, providerPrice: price, providerChanged: 'now', charges: expect.any(Number) as number, entries: 1 });
  const TO = { dearer: changedTo('Premier', 249_000_000), cheaper: changedTo('Essentials', 49_000_000) };
  type Which = keyof typeof TO;
  const title = (which: Which, caller: string) =>
    `to a ${which} plan, ${caller} is answered approval_required, its request waiting in the Approvals list, and until a person approves the subscription's plan and price are as before, the provider charges as before and there is no Activity log entry; approved, it goes through once`;
  const asked = async (which: Which, caller: string) =>
    expect(await check<Changed>(`client-plans.change to a ${which} plan by ${caller}`)).toEqual(afterApproval('client-plans.change', GROWTH, TO[which]));
  const atOnceBy = async (which: Which) => expect(await check<Changed>(`client-plans.change to a ${which} plan by ${OWNER}`)).toEqual(atOnce(GROWTH, TO[which]));

  it(`to a dearer plan, ${OWNER} is answered at once: the subscription is on the new plan at its price, as the provider charges it from now`, () => atOnceBy('dearer'));

  it(`to a cheaper plan, ${OWNER} is answered at once: the subscription is on the new plan at its price, as the provider charges it from now`, () => atOnceBy('cheaper'));

  it(`regression: ${title('dearer', CONNECTED)}`, () => asked('dearer', CONNECTED));

  it(`regression: ${title('dearer', IN_APP)}`, () => asked('dearer', IN_APP));

  it(`regression: ${title('cheaper', CONNECTED)}`, () => asked('cheaper', CONNECTED));

  it(`regression: ${title('cheaper', IN_APP)}`, () => asked('cheaper', IN_APP));
});

describe('clients.create', () => {
  type Created = { named: number; clients: number; trashed: number; subscriptions: number; pages: number; plan: string | null; subscription: string | null; by: string[] };
  type Answer = { paymentRequestUrl: boolean; onGrowth: boolean };
  const NOTHING: Created = { named: 0, clients: 0, trashed: 0, subscriptions: 0, pages: 0, plan: null, subscription: null, by: [] };
  const BY: Record<string, string> = { [OWNER]: 'user', [CONNECTED]: 'connected-assistant', [IN_APP]: 'in-app-assistant' };
  const created = async (caller: string, onPlan: boolean) => {
    const made: Created = { named: 1, clients: 1, trashed: 0, subscriptions: onPlan ? 1 : 0, pages: onPlan ? 1 : 0, plan: onPlan ? 'Growth' : null, subscription: onPlan ? 'awaiting-payment' : null, by: [BY[caller] ?? 'nobody'] };
    expect(await check<Created, Answer>(`clients.create on ${onPlan ? 'a' : 'no'} plan by ${caller}`)).toEqual({ ...atOnce(NOTHING, made), answer: { paymentRequestUrl: onPlan, onGrowth: onPlan } });
  };
  const onPlan = (caller: string) =>
    `on a Client plan, ${caller} is answered at once with no approval asked: exactly one Sub-account is made on the plan, its one subscription awaiting payment, the entry the caller's, and the answer carries paymentRequestUrl`;
  const onNone = (caller: string) => `on no plan, ${caller} is answered at once with no approval asked: exactly one Sub-account, no subscription, and no paymentRequestUrl`;

  it(onPlan(OWNER), () => created(OWNER, true));

  it(onPlan(CONNECTED), () => created(CONNECTED, true));

  it(onPlan(IN_APP), () => created(IN_APP, true));

  it(onNone(OWNER), () => created(OWNER, false));

  it(onNone(CONNECTED), () => created(CONNECTED, false));

  it(onNone(IN_APP), () => created(IN_APP, false));
});

describe('client-plans.price-override.set and client-plans.subscriptions.move, which asked an agent before the rule', () => {
  type Overridden = { overridePrice: number | null; providerPrice: number | null; providerChanged: string | null; entries: number };
  const PLAIN: Overridden = { overridePrice: null, providerPrice: 99_000_000, providerChanged: null, entries: 0 };
  const SPECIAL: Overridden = { overridePrice: 79_000_000, providerPrice: 79_000_000, providerChanged: 'renewal', entries: 1 };
  const overridden = async (caller: string) =>
    expect(await check<Overridden>(`client-plans.price-override.set by ${caller}`)).toEqual(afterApproval('client-plans.price-override.set', PLAIN, SPECIAL));

  type Moved = { paymentAccount: string | null; providerPages: (string | null)[]; entries: number };
  const FIRST: Moved = { paymentAccount: 'first', providerPages: [null], entries: 0 };
  const SECOND: Moved = { paymentAccount: 'second', providerPages: ['period-end', null], entries: 1 };
  const moved = async (caller: string) =>
    expect(await check<Moved>(`client-plans.subscriptions.move by ${caller}`)).toEqual(afterApproval('client-plans.subscriptions.move', FIRST, SECOND));

  const override = (caller: string) =>
    `client-plans.price-override.set by ${caller} is answered approval_required with nothing changed; approved, the client holds its special price of 79, which the provider charges from its renewal`;
  const move = (caller: string) =>
    `client-plans.subscriptions.move by ${caller} is answered approval_required with nothing changed; approved, the subscription is on the second Payment account, the first's page set to end with its period and a new page started`;

  it(override(CONNECTED), () => overridden(CONNECTED));

  it(override(IN_APP), () => overridden(IN_APP));

  it(move(CONNECTED), () => moved(CONNECTED));

  it(move(IN_APP), () => moved(IN_APP));
});
