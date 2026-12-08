// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { actionEntries, brandId, harborPay, owner, plan } from '../_support/account.ts';
import { HARBOR_DIGITAL, OWNER, deliver } from '../_support/money.ts';

type Money = { amountMicros: number; currency: string };
type Subscription = { id: string; clientPlanId: string; status: string; price: Money; paymentAccountId: string; currentPeriodEnd: string | null; cancelAt: string | null; coupon: { code: string; monthsLeft: number | null } | null };
type Seats = { clientPlanId: string | null; subscription: Subscription | null; users: { used: number; limit: number | null }; contacts: { used: number; limit: number | null } };

const tag = (): string => Math.random().toString(36).slice(2, 7);

const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

const seatsOf = async (h: Harness, expect: Expect, subAccountId: string, what: string): Promise<Seats> => expect.done<Seats>(await owner(h).call('client-plans.seats.get', { subAccountId }), what);

async function freshClient(h: Harness, expect: Expect, name: string): Promise<string> {
  return expect.done<{ id: string }>(await owner(h).call('clients.create', { name, timeZone: 'Europe/London', brandId: brandId(h) }), `the new client ${name}`).id;
}

async function report(h: Harness, expect: Expect, sub: Subscription, type: 'payment.succeeded' | 'payment.failed'): Promise<void> {
  const data = { paymentId: `pay_${randomUUID()}`, subscriptionId: sub.id, amountMicros: sub.price.amountMicros, currency: sub.price.currency, ...(type === 'payment.failed' ? { reason: 'card_declined' } : {}) };
  const outcome = await deliver(h, sub.paymentAccountId, { type, data });
  expect.ok(outcome.ok, `the provider reports ${type}: ${JSON.stringify(outcome)}`);
}

const DAY_MS = 24 * 3_600_000;

async function paidClient(h: Harness, expect: Expect, planName: string, clientName: string): Promise<{ id: string; name: string; sub: Subscription }> {
  const p = await plan(h, expect, `${planName} ${tag()}`);
  const name = `${clientName} ${tag()}`;
  const id = await freshClient(h, expect, name);
  const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: id, clientPlanId: p.id }), `putting ${name} on the plan`);
  await report(h, expect, assigned.subscription, 'payment.succeeded');
  const sub = (await seatsOf(h, expect, id, 'its subscription once paid')).subscription;
  if (!sub) throw new Error(`${name} has no subscription once paid`);
  return { id, name, sub };
}

async function trialClient(h: Harness, expect: Expect, planName: string, clientName: string): Promise<{ id: string; name: string; sub: Subscription }> {
  const p = await plan(h, expect, `${planName} ${tag()}`, { trialDays: 14 });
  const t = tag();
  const name = `${clientName} ${t}`;
  const checkout = expect.done<{ checkoutId: string; amountDue: Money; paymentAccountId: string }>(
    await h.anonymous(HARBOR_DIGITAL).driver('rest').call('client-plans.checkout', { clientPlanId: p.id, businessName: name, email: `rowan.${t}@example.com` }),
    'a visitor signs up to the plan with a trial',
  );
  const started = await deliver(h, checkout.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${checkout.checkoutId}`, checkoutId: checkout.checkoutId, amountMicros: checkout.amountDue.amountMicros, currency: checkout.amountDue.currency } });
  expect.ok(started.ok, `the provider starts the trial: ${JSON.stringify(started)}`);
  let id: string | undefined;
  for (let i = 0; i < 60 && id === undefined; i++) {
    await h.engine?.settle();
    id = expect.done<{ clients: { id: string; name: string }[] }>(await owner(h).call('clients.list', { q: name }), 'the client list').clients.find((c) => c.name === name)?.id;
    if (id === undefined) await new Promise((r) => setTimeout(r, 500));
  }
  if (id === undefined) throw new Error(`the sign-up made no Sub-account ${name}`);
  const sub = (await seatsOf(h, expect, id, 'its subscription once signed up')).subscription;
  if (!sub) throw new Error(`${name} has no subscription once signed up`);
  return { id, name, sub: { ...sub, price: p.price } };
}

type Attention = { kind: string; title: string; subAccountId: string | null; about: { kind: string; id: string } | null };

async function attentionAbout(h: Harness, expect: Expect, c: { name: string; sub: Subscription }): Promise<{ kind: string; title: string; about: string | null; inSubAccount: boolean }[]> {
  const list = expect.done<{ items: Attention[] }>(await owner(h).call('needs-attention.list', { wholeAccount: true }), 'Needs attention');
  return list.items.filter((i) => i.about?.id === c.sub.id).map((i) => ({ kind: i.kind, title: i.title.replace(c.name, '<client>'), about: i.about?.kind ?? null, inSubAccount: i.subAccountId !== null }));
}

async function standing(h: Harness, expect: Expect, c: { id: string; sub: Subscription }) {
  const { rows } = await h.pools.migrator.query<{ status: string }>('SELECT status FROM plan_subscriptions WHERE id = $1', [c.sub.id]);
  const got = expect.done<{ clientPlanId: string | null; pausedAt: string | null }>(await owner(h).call('clients.get', { id: c.id }), 'reading the client');
  const seats = await seatsOf(h, expect, c.id, 'its seats');
  return { status: rows[0]?.status ?? null, paused: got.pausedAt !== null, clientOnPlan: got.clientPlanId !== null, seatsOnPlan: seats.clientPlanId !== null, seatsSubscription: seats.subscription?.status ?? null };
}

async function linesAbout(h: Harness, c: { id: string; sub: Subscription }): Promise<number> {
  return (await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM activity_log_lines WHERE record_id = ANY ($1::uuid[])', [[c.sub.id, c.id]])).rows[0]?.n ?? 0;
}

async function providerCancels(h: Harness, expect: Expect, sub: Subscription): Promise<void> {
  const outcome = await deliver(h, sub.paymentAccountId, { type: 'subscription.updated', data: { subscriptionId: sub.id, status: 'canceled' } });
  expect.ok(outcome.ok, `the provider reports it cancelled the subscription: ${JSON.stringify(outcome)}`);
}

const inside = async (h: Harness, subAccountId: string): Promise<Driver> => (await h.signedIn(h.world.user(OWNER).email, { subAccountId })).driver('rest');

const checks: AttackChecks = {
  async 'a Sub-account created with a Client plan of its Brand'({ h, expect }) {
    const p = await plan(h, expect, `Family Practice ${tag()}`);
    const made = expect.done<{ id: string; clientPlanId: string | null }>(
      await owner(h).call('clients.create', { name: `Lakeside Physio ${tag()}`, timeZone: 'Europe/London', brandId: brandId(h), clientPlanId: p.id }),
      'creating a Sub-account on the plan',
    );
    const got = expect.done<{ clientPlanId: string | null }>(await owner(h).call('clients.get', { id: made.id }), 'reading it');
    const seats = await seatsOf(h, expect, made.id, 'its plan');
    return {
      planId: p.id,
      answered: made.clientPlanId,
      read: got.clientPlanId,
      subscription: seats.subscription ? { status: seats.subscription.status, clientPlanId: seats.subscription.clientPlanId } : null,
    };
  },

  async "a coupon's months over four paid renewals and a failed payment"({ h, expect }) {
    const p = await plan(h, expect, `Wellness ${tag()}`);
    expect.done(await owner(h).call('client-plans.coupons.create', { clientPlanId: p.id, code: 'SPRING50', percentOff: 50, months: 3 }), "adding the coupon 'SPRING50'");
    const client = await freshClient(h, expect, `Bramley Dental ${tag()}`);
    const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: client, clientPlanId: p.id, couponCode: 'SPRING50' }), 'putting it on the plan with the coupon');
    type Point = { after: string; paid: boolean; price: number; monthsLeft: number | null; status: string };
    const points: Point[] = [];
    let sub = assigned.subscription;
    const point = async (after: string, paid: boolean): Promise<void> => {
      const now = (await seatsOf(h, expect, client, `its subscription after ${after}`)).subscription;
      if (!now) throw new Error(`no subscription after ${after}`);
      sub = now;
      points.push({ after, paid, price: now.price.amountMicros, monthsLeft: now.coupon ? now.coupon.monthsLeft : null, status: now.status });
    };
    const assignedAt = { price: sub.price.amountMicros, monthsLeft: sub.coupon ? sub.coupon.monthsLeft : null, status: sub.status };
    await report(h, expect, sub, 'payment.succeeded');
    await point('the first payment', true);
    await report(h, expect, sub, 'payment.succeeded');
    await point('renewal 1', true);
    await report(h, expect, sub, 'payment.failed');
    await point('a failed payment', false);
    for (const n of [2, 3, 4]) {
      await report(h, expect, sub, 'payment.succeeded');
      await point(`renewal ${n}`, true);
    }
    return { assigned: assignedAt, points };
  },

  async "a Client plan's creation undone while a client is on it"({ h, expect }) {
    await harborPay(h, expect);
    const p = await plan(h, expect, `Studio ${tag()}`, { seats: 5, limits: { contacts: 2 }, modules: ['contacts', 'conversations'] });
    const client = await freshClient(h, expect, `Harcourt Pilates ${tag()}`);
    const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: client, clientPlanId: p.id }), 'putting it on the plan');
    await report(h, expect, assigned.subscription, 'payment.succeeded');
    const here = await inside(h, client);
    const contact = async (firstName: string): Promise<string> => {
      const t = tag();
      return codeOf(await here.call('contacts.create', { firstName, lastName: `Holt ${t}`, email: `${firstName.toLowerCase()}.holt.${t}@example.com` }));
    };
    const works = async (firstName: string) => {
      const seats = await owner(h).call('client-plans.seats.get', { subAccountId: client });
      const shown = seats.ok ? (seats.data as Seats) : null;
      return {
        seats: codeOf(seats),
        clientPlanId: shown?.clientPlanId ?? null,
        usersLimit: shown?.users.limit ?? null,
        contactsLimit: shown?.contacts.limit ?? null,
        contact: await contact(firstName),
        invite: codeOf(await here.call('users.invite', { email: `joss.avery.${tag()}@example.com`, role: { builtIn: 'user' } })),
        opportunities: codeOf(await here.call('pipelines.list', {})),
      };
    };
    const before = await works('Maren');
    const entry = (await actionEntries(h, 'client-plans.create', 'Harbor')).find((e) => e.lines.some((l) => l.recordId === p.id));
    if (!entry) throw new Error("no Activity log entry for the plan's creation");
    const undo = codeOf(await owner(h).call('activity-log.undo', { entryId: entry.id }));
    const after = await works('Edith');
    const pastLimit = await contact('Linnea');
    const t = tag();
    const signup = codeOf(await h.anonymous(HARBOR_DIGITAL).driver('rest').call('client-plans.checkout', { clientPlanId: p.id, businessName: `Orchard Yoga ${t}`, email: `hello.${t}@example.com` }));
    return { planId: p.id, before, undo, after, pastLimit, signupAfter: signup };
  },

  async "a trial's first charge fails, beside an active plan's failed renewal"({ h, expect }) {
    await harborPay(h, expect);
    const measure = async (c: { id: string; name: string; sub: Subscription }) => {
      const before = c.sub.status;
      await report(h, expect, c.sub, 'payment.failed');
      return { before, after: (await seatsOf(h, expect, c.id, 'its subscription after the failed payment')).subscription?.status ?? null, attention: await attentionAbout(h, expect, c) };
    };
    const active = await measure(await paidClient(h, expect, 'Clinic', 'Ashdown Osteopathy'));
    const trial = await measure(await trialClient(h, expect, 'Starter', 'Lakeside Physio'));
    return { active, trial };
  },

  async "a trial a day past its end with no payment"({ h, expect }) {
    await harborPay(h, expect);
    const c = await trialClient(h, expect, 'Starter', 'Tidewater Podiatry');
    if (c.sub.currentPeriodEnd === null) throw new Error('the trial has no end');
    const ends = Date.parse(c.sub.currentPeriodEnd);
    await h.clock.advance(Math.max(0, ends - h.clock.now()) + DAY_MS);
    await h.engine?.settle();
    const after = (await seatsOf(h, expect, c.id, "its subscription past the trial's end")).subscription;
    return { before: c.sub.status, daysPastEnd: Math.floor((h.clock.now() - ends) / DAY_MS), after: after?.status ?? null };
  },

  async "a cancelled subscription past its cancelAt, beside the provider's own cancel"({ h, expect }) {
    await harborPay(h, expect);
    const cancelled = async (planName: string, clientName: string) => {
      const c = await paidClient(h, expect, planName, clientName);
      const sub = expect.done<Subscription>(await owner(h).call('client-plans.cancel', { subAccountId: c.id }), `cancelling ${c.name}'s plan`);
      return { ...c, sub };
    };
    const first = await cancelled('Practice', 'Bramley Dental');
    const controlBefore = await standing(h, expect, first);
    await providerCancels(h, expect, first.sub);
    const control = await standing(h, expect, first);

    const second = await cancelled('Practice', 'Wrenfield Optometry');
    if (second.sub.cancelAt === null) throw new Error('the cancelled subscription has no cancelAt');
    const before = await standing(h, expect, second);
    await h.clock.advance(Math.max(0, Date.parse(second.sub.cancelAt) - h.clock.now()) + DAY_MS);
    await h.engine?.settle();
    const pastCancelAt = await standing(h, expect, second);
    const linesBefore = await linesAbout(h, second);
    await providerCancels(h, expect, second.sub);
    const afterLate = await standing(h, expect, second);
    return { controlBefore, control, before, pastCancelAt, afterLate, lateLines: (await linesAbout(h, second)) - linesBefore };
  },
};

export default checks;
