// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { brandId, connectAccountPayments, kestrelOwner, owner, plan, subId } from '../_support/account.ts';
import { HARBOR_DIGITAL, KESTREL_OWNER, OWNER, accountScope, deliver, lacking, signed, usd } from '../_support/money.ts';
import { userId, withRole } from '../_support/steps.ts';
import { FAKE_PROVIDER } from '../contracts/payments.ts';

type Money = { amountMicros: number; currency: string };
type Subscription = {
  id: string;
  clientPlanId: string;
  status: string;
  price: Money;
  paymentAccountId: string;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
};
type Seats = { clientPlanId: string | null; subscription: Subscription | null };
type Listed = { id: string; name: string; pausedAt: string | null; billing: { state: string; clientPlanId: string | null } | null };

const DAY_MS = 24 * 3_600_000;
const tag = (): string => Math.random().toString(36).slice(2, 7);

const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const said = (outcome: Outcome): { code: string; message: string | null; fields: string[] } =>
  outcome.ok ? { code: 'ok', message: null, fields: [] } : { code: outcome.error.code, message: outcome.error.message, fields: (outcome.error.fields ?? []).map((f) => f.path) };

const seatsOf = async (h: Harness, expect: Expect, subAccountId: string, what: string): Promise<Seats> => expect.done<Seats>(await owner(h).call('client-plans.seats.get', { subAccountId }), what);
const subOf = async (h: Harness, expect: Expect, subAccountId: string, what: string): Promise<Subscription> => {
  const sub = (await seatsOf(h, expect, subAccountId, what)).subscription;
  if (!sub) throw new Error(`${what}: no subscription`);
  return sub;
};

async function rowOf(h: Harness, subscriptionId: string): Promise<{ status: string | null; override: number | null }> {
  const { rows } = await h.pools.migrator.query<{ status: string; override_price: Money | null }>('SELECT status, override_price FROM plan_subscriptions WHERE id = $1', [subscriptionId]);
  return { status: rows[0]?.status ?? null, override: rows[0]?.override_price?.amountMicros ?? null };
}

const daysFrom = (h: Harness, at: string | null): number | null => (at === null ? null : Math.round(((Date.parse(at) - h.clock.now()) / DAY_MS) * 10) / 10);

async function freshClient(h: Harness, expect: Expect, name: string): Promise<string> {
  return expect.done<{ id: string }>(await owner(h).call('clients.create', { name, timeZone: 'America/New_York', brandId: brandId(h) }), `the new client ${name}`).id;
}

async function report(h: Harness, expect: Expect, sub: Subscription, type: 'payment.succeeded' | 'payment.failed', amountMicros = sub.price.amountMicros): Promise<void> {
  const data = { paymentId: `pay_${randomUUID()}`, subscriptionId: sub.id, amountMicros, currency: sub.price.currency, ...(type === 'payment.failed' ? { reason: 'card_declined' } : {}) };
  const outcome = await deliver(h, sub.paymentAccountId, { type, data });
  expect.ok(outcome.ok, `the provider reports ${type}: ${JSON.stringify(outcome)}`);
}

async function paidClient(h: Harness, expect: Expect, planId: string, name: string): Promise<{ id: string; name: string; sub: Subscription }> {
  const id = await freshClient(h, expect, name);
  const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: id, clientPlanId: planId }), `putting ${name} on the plan`);
  await report(h, expect, assigned.subscription, 'payment.succeeded');
  return { id, name, sub: await subOf(h, expect, id, `${name}'s subscription once paid`) };
}

function atProvider(h: Harness, referenceId: string) {
  const s = [...h.fakes.payments.subscriptions.values()].filter((x) => x.reference.id === referenceId).at(-1);
  return s ? { price: s.price.amountMicros, trialDays: s.trialDays, setupFee: s.setupFee?.amountMicros ?? null, changed: s.changed, ended: s.ended, account: s.providerAccountId } : null;
}

async function madeNamed(h: Harness, expect: Expect, name: string, tries = 40): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    await h.engine?.settle();
    const found = expect.done<{ clients: Listed[] }>(await owner(h).call('clients.list', { q: name }), 'the client list').clients.filter((c) => c.name === name);
    if (found[0]) return found[0].id;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

async function namedCount(h: Harness, name: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM sub_accounts WHERE account_id = $1 AND name = $2', [h.world.account('Harbor').id, name]);
  return rows[0]?.n ?? 0;
}

async function paymentsOf(h: Harness, subscriptionId: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM plan_payments WHERE subscription_id = $1', [subscriptionId]);
  return rows[0]?.n ?? 0;
}

const CARD = { token: 'fake_pm_visa_4242', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 };

async function checkout(h: Harness, expect: Expect, planId: string, name: string): Promise<{ checkoutId: string; amountDue: Money; paymentAccountId: string; checkoutUrl: string }> {
  return expect.done(
    await h.anonymous(HARBOR_DIGITAL).driver('rest').call('client-plans.checkout', { clientPlanId: planId, businessName: name, email: `owner.${tag()}@${name.toLowerCase().replace(/[^a-z]+/g, '')}.example` }),
    `a visitor signs up as ${name}`,
  );
}

function signupPaid(c: { checkoutId: string; amountDue: Money }, id?: string) {
  return { ...(id === undefined ? {} : { id }), type: 'payment.succeeded', data: { paymentId: `pay_${c.checkoutId}`, checkoutId: c.checkoutId, amountMicros: c.amountDue.amountMicros, currency: c.amountDue.currency, savedMethod: CARD } };
}

async function trialClient(h: Harness, expect: Expect, planId: string, name: string): Promise<{ id: string; sub: Subscription }> {
  const c = await checkout(h, expect, planId, name);
  const started = await deliver(h, c.paymentAccountId, signupPaid(c));
  expect.ok(started.ok, `the provider starts the trial: ${JSON.stringify(started)}`);
  const id = await madeNamed(h, expect, name);
  if (id === null) throw new Error(`the sign-up made no Sub-account ${name}`);
  return { id, sub: await subOf(h, expect, id, `${name}'s subscription`) };
}

type Attention = { kind: string; title: string; about: { kind: string; id: string } | null; fix: { label: string; tool: string | null; url: string | null } };

async function attentionAbout(h: Harness, expect: Expect, id: string): Promise<{ kind: string; title: string; about: string | null }[]> {
  const list = expect.done<{ items: Attention[] }>(await owner(h).call('needs-attention.list', { wholeAccount: true }), 'Needs attention');
  return list.items.filter((i) => i.about?.id === id).map((i) => ({ kind: i.kind, title: i.title, about: i.about?.kind ?? null }));
}

async function billingOf(h: Harness, expect: Expect, name: string, input: Record<string, unknown> = {}): Promise<Listed | null> {
  const list = expect.done<{ clients: Listed[] }>(await owner(h).call('clients.list', { q: name, ...input }), 'the client list');
  return list.clients.find((c) => c.name === name) ?? null;
}

const inside = (h: Harness, who: string, subAccount: string): Driver => h.as(who, { subAccount }).driver('rest');

const checks: AttackChecks = {
  async 'a Payment account made ready by the provider and chosen on a Brand, and a plan built on it'({ h, expect }) {
    const d = owner(h);
    const { account } = expect.done<{ account: { id: string; canTakePayments: boolean; subAccountId: string | null } }>(await d.call('payments.accounts.connect', { provider: FAKE_PROVIDER }), 'connecting a Payment account');
    const brand = expect.done<{ id: string }>(await d.call('brands.create', { name: `Seabright Studio ${tag()}` }), 'a new Brand');
    const beforeReady = said(await d.call('brands.payment-account.set', { brandId: brand.id, paymentAccountId: account.id }));
    const ready = await deliver(h, account.id, { type: 'account.updated', data: { ready: true, lossesCarriedBy: 'provider', requirements: [] } });
    const listed = expect.done<{ accounts: { id: string; canTakePayments: boolean; subAccountId: string | null }[] }>(await d.call('payments.accounts.list', {}), 'the Payment accounts');
    const afterReady = said(await d.call('brands.payment-account.set', { brandId: brand.id, paymentAccountId: account.id }));
    const brands = expect.done<{ brands: { id: string; paymentAccountId: string | null }[] }>(await d.call('brands.list', {}), 'the Brands');
    const made = await d.call('client-plans.create', { brandId: brand.id, name: `Clinic Growth ${tag()}`, price: usd(99), interval: 'month', setupFee: usd(49), trialDays: 14 });
    const p = made.ok ? (made.data as { brandId: string; price: Money; setupFee: Money | null; trialDays: number }) : null;
    return {
      connected: { canTakePayments: account.canTakePayments, accountScope: account.subAccountId === null },
      beforeReady,
      readyDelivered: ready.ok,
      readyAfter: listed.accounts.find((a) => a.id === account.id)?.canTakePayments ?? null,
      afterReady,
      sellsThrough: brands.brands.find((b) => b.id === brand.id)?.paymentAccountId === account.id,
      plan: p === null ? said(made) : { onBrand: p.brandId === brand.id, price: p.price.amountMicros, setupFee: p.setupFee?.amountMicros ?? null, trialDays: p.trialDays },
    };
  },

  async 'a trial sign-up with a setup fee, its end charged, then a renewal declined'({ h, expect }) {
    const p = await plan(h, expect, `Dental Growth ${tag()}`, { setupFee: usd(49), trialDays: 14 });
    const name = `Riverside Dental ${tag()}`;
    const c = await checkout(h, expect, p.id, name);
    const provider = atProvider(h, c.checkoutId);
    const started = await deliver(h, c.paymentAccountId, signupPaid(c));
    expect.ok(started.ok, `the provider starts the trial: ${JSON.stringify(started)}`);
    const id = await madeNamed(h, expect, name);
    if (id === null) throw new Error(`the sign-up made no Sub-account ${name}`);
    let sub = await subOf(h, expect, id, 'the trial');
    const trial = { status: sub.status, daysLeft: daysFrom(h, sub.currentPeriodEnd), payments: await paymentsOf(h, sub.id), billing: (await billingOf(h, expect, name))?.billing?.state ?? null };
    await h.clock.advance(14 * DAY_MS);
    await report(h, expect, sub, 'payment.succeeded', p.price.amountMicros);
    sub = await subOf(h, expect, id, 'after the trial');
    const charged = { status: sub.status, daysLeft: daysFrom(h, sub.currentPeriodEnd), payments: await paymentsOf(h, sub.id), price: sub.price.amountMicros };
    await h.clock.advance(30 * DAY_MS);
    await report(h, expect, sub, 'payment.failed', p.price.amountMicros);
    sub = await subOf(h, expect, id, 'after the declined renewal');
    const declined = { status: sub.status, billing: (await billingOf(h, expect, name))?.billing?.state ?? null, attention: (await attentionAbout(h, expect, sub.id)).map((a) => ({ ...a, title: a.title.replace(name, '<client>') })) };
    return { amountDue: c.amountDue.amountMicros, provider, trial, charged, declined };
  },

  async 'an upgrade and a downgrade halfway through a period'({ h, expect }) {
    const t = tag();
    const basic = await plan(h, expect, `Starter ${t}`, { price: usd(49), modules: ['contacts', 'conversations'] });
    const pro = await plan(h, expect, `Professional ${t}`, { price: usd(99), modules: ['contacts', 'conversations', 'opportunities'] });
    const c = await paidClient(h, expect, basic.id, `Lakeview Chiropractic ${t}`);
    await h.clock.advance(15 * DAY_MS);
    const left = daysFrom(h, c.sub.currentPeriodEnd);
    const up = expect.done<{ subscription: Subscription; proration: Money; switchedOff: string[] }>(await owner(h).call('client-plans.change', { subAccountId: c.id, clientPlanId: pro.id }), 'the upgrade');
    const atUp = atProvider(h, c.sub.id);
    const down = expect.done<{ subscription: Subscription; proration: Money; switchedOff: string[] }>(await owner(h).call('client-plans.change', { subAccountId: c.id, clientPlanId: basic.id }), 'the downgrade');
    const atDown = atProvider(h, c.sub.id);
    return {
      daysLeft: left,
      up: { proration: up.proration.amountMicros, plan: up.subscription.clientPlanId === pro.id, price: up.subscription.price.amountMicros, provider: atUp ? { price: atUp.price, from: atUp.changed } : null },
      down: { proration: down.proration.amountMicros, plan: down.subscription.clientPlanId === basic.id, switchedOff: down.switchedOff, provider: atDown ? { price: atDown.price, from: atDown.changed } : null },
    };
  },

  async 'an upgrade during a trial'({ h, expect }) {
    const t = tag();
    const trialPlan = await plan(h, expect, `Wellness Trial ${t}`, { price: usd(99), trialDays: 14 });
    const dearer = await plan(h, expect, `Wellness Plus ${t}`, { price: usd(199) });
    const c = await trialClient(h, expect, trialPlan.id, `Brookside Physio ${t}`);
    const changed = await owner(h).call('client-plans.change', { subAccountId: c.id, clientPlanId: dearer.id });
    const out = changed.ok ? (changed.data as { subscription: Subscription; proration: Money }) : null;
    return { status: c.sub.status, trialDaysLeft: daysFrom(h, c.sub.currentPeriodEnd), changed: codeOf(changed), proration: out?.proration.amountMicros ?? null, statusAfter: out?.subscription.status ?? null };
  },

  async 'a cancel at the period end and a cancel at once'({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Salon Essentials ${t}`, { price: usd(59) });
    const paid = await paidClient(h, expect, p.id, `Copper Kettle Salon ${t}`);
    const cancelled = expect.done<Subscription>(await owner(h).call('client-plans.cancel', { subAccountId: paid.id }), 'cancelling the paid plan');
    const pausedAfterCancel = expect.done<{ pausedAt: string | null }>(await owner(h).call('clients.get', { id: paid.id }), 'reading it').pausedAt !== null;
    const providerAfterCancel = atProvider(h, paid.sub.id)?.ended ?? null;
    await h.clock.advance(30 * DAY_MS);
    const ended = await deliver(h, paid.sub.paymentAccountId, { type: 'subscription.updated', data: { subscriptionId: paid.sub.id, status: 'canceled' } });
    expect.ok(ended.ok, `the provider reports the cancel: ${JSON.stringify(ended)}`);
    const atEnd = await rowOf(h, paid.sub.id);
    const pausedAtEnd = expect.done<{ pausedAt: string | null }>(await owner(h).call('clients.get', { id: paid.id }), 'reading it').pausedAt !== null;
    const unpaidId = await freshClient(h, expect, `Juniper Florist ${t}`);
    const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: unpaidId, clientPlanId: p.id }), 'putting it on the plan');
    const now = expect.done<Subscription>(await owner(h).call('client-plans.cancel', { subAccountId: unpaidId }), 'cancelling the unpaid plan');
    return {
      periodEnd: { status: cancelled.status, cancelAtIsPeriodEnd: cancelled.cancelAt === paid.sub.currentPeriodEnd, paused: pausedAfterCancel, provider: providerAfterCancel },
      atEnd: { status: atEnd.status, paused: pausedAtEnd },
      atOnce: { status: now.status, provider: atProvider(h, assigned.subscription.id)?.ended ?? null, endsNow: now.cancelAt !== null && Math.abs(Date.parse(now.cancelAt) - h.clock.now()) < 60_000 },
    };
  },

  async 'a special price for one client'({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Practice Pro ${t}`, { price: usd(99) });
    const a = await paidClient(h, expect, p.id, `Elm Street Vets ${t}`);
    const b = await paidClient(h, expect, p.id, `Hilltop Vets ${t}`);
    const set = expect.done<Subscription>(await owner(h).call('client-plans.price-override.set', { subAccountId: a.id, price: usd(79) }), 'the special price');
    const setRow = await rowOf(h, a.sub.id);
    const providerA = atProvider(h, a.sub.id);
    const providerB = atProvider(h, b.sub.id);
    await h.clock.advance(30 * DAY_MS);
    await report(h, expect, a.sub, 'payment.succeeded', 79_000_000);
    await report(h, expect, b.sub, 'payment.succeeded');
    const afterA = await subOf(h, expect, a.id, 'the first after its renewal');
    const afterB = await subOf(h, expect, b.id, 'the second after its renewal');
    return {
      set: { answered: set.price.amountMicros, override: setRow.override },
      provider: { a: providerA ? { price: providerA.price, from: providerA.changed } : null, b: providerB?.price ?? null },
      renewed: { a: afterA.price.amountMicros, b: afterB.price.amountMicros },
    };
  },

  async 'subscriptions moved to another Payment account'({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Studio Monthly ${t}`, { price: usd(89) });
    const c = await paidClient(h, expect, p.id, `Northgate Yoga ${t}`);
    const second = await connectAccountPayments(h, expect);
    const moved = expect.done<{ subscriptions: Subscription[]; paymentRequests: { subscriptionId: string; url: string }[] }>(
      await owner(h).call('client-plans.subscriptions.move', { subscriptionIds: [c.sub.id], paymentAccountId: second.id }),
      'moving the subscription',
    );
    const atProviders = [...h.fakes.payments.subscriptions.values()].filter((s) => s.reference.id === c.sub.id).map((s) => s.ended);
    await h.clock.advance(30 * DAY_MS);
    const late = await deliver(h, c.sub.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: c.sub.id, amountMicros: 89_000_000, currency: 'USD' } });
    const afterOld = await subOf(h, expect, c.id, 'after a payment on the old account');
    const renewed = await deliver(h, second.id, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: c.sub.id, amountMicros: 89_000_000, currency: 'USD' } });
    const afterNew = await subOf(h, expect, c.id, 'after a renewal on the new account');
    return {
      moved: { onSecond: moved.subscriptions[0]?.paymentAccountId === second.id, pages: moved.paymentRequests.filter((r) => r.subscriptionId === c.sub.id && /^https?:\/\//.test(r.url)).length },
      providerEnds: atProviders,
      oldPayment: { delivered: late.ok, periodMoved: afterOld.currentPeriodEnd !== c.sub.currentPeriodEnd },
      newRenewal: { delivered: renewed.ok, status: afterNew.status, periodMoved: afterNew.currentPeriodEnd !== afterOld.currentPeriodEnd },
    };
  },

  async 'a plan whose Brand has no Payment account'({ h, expect }) {
    const t = tag();
    const d = kestrelOwner(h);
    const brand = h.world.brand('Kestrel');
    const made = await d.call('client-plans.create', { brandId: brand.id, name: `Kingfisher Care ${t}`, price: usd(79), interval: 'month' });
    const planId = made.ok ? (made.data as { id: string }).id : null;
    if (planId === null) return { planCreated: said(made) };
    const tried = `Marsh Lane Clinic ${t}`;
    const create = said(await d.call('clients.create', { name: tried, timeZone: 'Europe/London', brandId: brand.id, clientPlanId: planId }));
    const existing = expect.done<{ id: string }>(await d.call('clients.create', { name: `Wharf Road Clinic ${t}`, timeZone: 'Europe/London', brandId: brand.id }), 'a client of that Brand on no plan').id;
    const assign = said(await d.call('client-plans.assign', { subAccountId: existing, clientPlanId: planId }));
    const staffCheckout = said(await d.call('client-plans.checkout', { clientPlanId: planId, businessName: `Pier Street Clinic ${t}`, email: `owner.${t}@pierstreet.example` }));
    const signupPage = await d.call('client-plans.signup-page.get', { clientPlanId: planId });
    const { rows: signups } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM plan_signups WHERE client_plan_id = $1', [planId]);
    const { rows: subs } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM plan_subscriptions WHERE client_plan_id = $1', [planId]);
    return {
      planCreated: 'ok',
      create,
      assign,
      checkout: staffCheckout,
      signupPage: signupPage.ok ? (signupPage.data as { status: string }).status : codeOf(signupPage),
      made: { subAccountsNamed: await namedCount(h, tried), signups: signups[0]?.n ?? 0, subscriptions: subs[0]?.n ?? 0 },
    };
  },

  async "the Create Sub-account dialog's payment link for a Client plan"({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Family Dentistry ${t}`, { price: usd(129) });
    const name = `Oakmont Family Dental ${t}`;
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/agency/clients');
    await page.getByTestId('create-client-open').click({ timeout: 30_000 });
    await page.getByTestId('start-none').click({ timeout: 15_000 });
    await page.locator('#client-name').fill(name);
    await page.locator('#client-plan').click();
    await page.getByRole('option', { name: p.name }).click({ timeout: 15_000 });
    const answered = page.waitForResponse((r) => r.url().includes('/api/clients/create') && r.request().method() !== 'GET', { timeout: 30_000 });
    await page.getByTestId('create-client-submit').click();
    const body = await (await answered).text();
    const shown = await page.getByTestId('create-client-payment-link').waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
    const link = shown ? await page.getByTestId('create-client-payment-link').inputValue() : null;
    const id = await madeNamed(h, expect, name, 10);
    const seats = id === null ? null : await seatsOf(h, expect, id, 'its plan');
    return {
      link: link === null ? null : /^https?:\/\//.test(link),
      answerNamesLink: link !== null && body.includes(link),
      subscription: seats?.subscription ? { status: seats.subscription.status, onPlan: seats.subscription.clientPlanId === p.id, atProvider: atProvider(h, seats.subscription.id) !== null } : null,
    };
  },

  async "who may change a client's plan from inside it"({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Cedar Plan ${t}`, { price: usd(99) });
    const other = await plan(h, expect, `Cedar Other ${t}`, { price: usd(149) });
    const cedar = subId(h, 'Cedar');
    const before = (await seatsOf(h, expect, cedar, "Cedar's plan")).subscription;
    if (!before || before.status === 'ended' || before.status === 'cancelling') {
      const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: cedar, clientPlanId: p.id }), 'putting Cedar on a plan');
      await report(h, expect, assigned.subscription, 'payment.succeeded');
    }
    const start = await subOf(h, expect, cedar, "Cedar's subscription");
    const attempts = (d: Driver) => ({
      assign: () => d.call('client-plans.assign', { subAccountId: cedar, clientPlanId: other.id }),
      change: () => d.call('client-plans.change', { subAccountId: cedar, clientPlanId: other.id }),
      override: () => d.call('client-plans.price-override.set', { subAccountId: cedar, price: usd(1) }),
      cancel: () => d.call('client-plans.cancel', { subAccountId: cedar }),
    });
    const tryAll = async (d: Driver) => {
      const out: Record<string, string> = {};
      for (const [k, f] of Object.entries(attempts(d))) out[k] = codeOf(await f());
      return out;
    };
    const after = async () => {
      const s = await subOf(h, expect, cedar, "Cedar's subscription");
      return { status: s.status, samePlan: s.clientPlanId === start.clientPlanId, override: (await rowOf(h, s.id)).override };
    };
    const seen: Record<string, { codes: Record<string, string>; after: Awaited<ReturnType<typeof after>> }> = {};
    const restore = async () => {
      const s = await subOf(h, expect, cedar, "Cedar's subscription");
      if ((await rowOf(h, s.id)).override !== null) expect.done(await owner(h).call('client-plans.price-override.set', { subAccountId: cedar, price: null }), 'clearing the special price');
      if (s.status === 'cancelling') {
        const assigned = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: cedar, clientPlanId: start.clientPlanId }), 'putting Cedar back on its plan');
        await report(h, expect, assigned.subscription, 'payment.succeeded');
      }
      const now = await subOf(h, expect, cedar, "Cedar's subscription");
      if (now.clientPlanId !== start.clientPlanId) expect.done(await owner(h).call('client-plans.change', { subAccountId: cedar, clientPlanId: start.clientPlanId }), 'moving Cedar back');
    };
    const noEdit = { rights: { ...lacking('client-plans', 'edit').rights } };
    const samId = userId(h, 'Sam');
    const reach = (ids: string[]) => owner(h).call('users.reach.set', { userId: samId, reach: { subAccountIds: ids } });
    const reached = codeOf(await reach([subId(h, 'Acme'), cedar]));
    for (const [who, d] of [
      ['Cedar Admin', inside(h, 'Cedar Admin', 'Cedar')],
      ['Cedar User', inside(h, 'Cedar User', 'Cedar')],
    ] as const) {
      seen[who] = { codes: await tryAll(d), after: await after() };
      await restore();
    }
    await withRole(h, 'Sam', noEdit, async () => {
      seen['Sam without edit, inside Cedar'] = { codes: await tryAll(inside(h, 'Sam', 'Cedar')), after: await after() };
      await restore();
      seen['Sam without edit, at Account scope'] = { codes: await tryAll(accountScope(h, 'Sam')), after: await after() };
      await restore();
    });
    await reach([subId(h, 'Acme')]);
    return { reached, seen };
  },

  async "another Account names a client's plan"({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Harbor Only ${t}`, { price: usd(99) });
    const c = await paidClient(h, expect, p.id, `Seaview Dental ${t}`);
    const k = accountScope(h, KESTREL_OWNER);
    const codes = {
      seats: codeOf(await k.call('client-plans.seats.get', { subAccountId: c.id })),
      assign: codeOf(await k.call('client-plans.assign', { subAccountId: c.id, clientPlanId: p.id })),
      change: codeOf(await k.call('client-plans.change', { subAccountId: c.id, clientPlanId: p.id })),
      override: codeOf(await k.call('client-plans.price-override.set', { subAccountId: c.id, price: usd(1) })),
      cancel: codeOf(await k.call('client-plans.cancel', { subAccountId: c.id })),
      move: codeOf(await k.call('client-plans.subscriptions.move', { subscriptionIds: [c.sub.id], paymentAccountId: c.sub.paymentAccountId })),
    };
    const after = await subOf(h, expect, c.id, 'after Kestrel');
    return { codes, after: { status: after.status, override: (await rowOf(h, after.id)).override, account: after.paymentAccountId === c.sub.paymentAccountId } };
  },

  async "the provider's events replayed, forged and edited"({ h, expect }) {
    const t = tag();
    const trialPlan = await plan(h, expect, `Replay Trial ${t}`, { price: usd(99), trialDays: 14 });
    const name = `Willow Creek Spa ${t}`;
    const c = await checkout(h, expect, trialPlan.id, name);
    const forgedSignup = await deliver(h, c.paymentAccountId, signupPaid(c), { secret: 'not-the-providers-secret' });
    await h.engine?.settle();
    const afterForged = await namedCount(h, name);
    const eventId = `evt_${randomUUID()}`;
    const real = await deliver(h, c.paymentAccountId, signupPaid(c, eventId));
    const id = await madeNamed(h, expect, name);
    if (id === null) throw new Error(`the sign-up made no Sub-account ${name}`);
    const trial = await subOf(h, expect, id, 'the trial');
    const replayedSignup = await deliver(h, c.paymentAccountId, signupPaid(c, eventId));
    await h.engine?.settle();
    const afterReplay = { subAccounts: await namedCount(h, name), payments: await paymentsOf(h, trial.id), sub: await subOf(h, expect, id, 'the trial after the replay') };

    const p = await plan(h, expect, `Replay Monthly ${t}`, { price: usd(99) });
    const paid = await paidClient(h, expect, p.id, `Granite Gym ${t}`);
    const renewal = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: paid.sub.id, amountMicros: 99_000_000, currency: 'USD' } };
    const first = await deliver(h, paid.sub.paymentAccountId, renewal);
    const once = await subOf(h, expect, paid.id, 'after the renewal');
    const onceCount = await paymentsOf(h, paid.sub.id);
    const again = await deliver(h, paid.sub.paymentAccountId, renewal);
    const twice = await subOf(h, expect, paid.id, 'after the renewal again');
    const far = new Date(h.clock.now() + 3 * 365 * DAY_MS).toISOString();
    const forgedRenewal = await deliver(h, paid.sub.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: paid.sub.id, amountMicros: 99_000_000, currency: 'USD', periodEnd: far } }, { secret: 'not-the-providers-secret' });
    const afterForgedRenewal = await subOf(h, expect, paid.id, 'after a forged renewal');
    const honest = signed({ type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: paid.sub.id, amountMicros: 1_000_000, currency: 'USD' } });
    const edited = honest.payload.replace('"amountMicros":1000000', `"amountMicros":99000000,"periodEnd":"${far}"`);
    const editedOutcome = await h.anonymous(HARBOR_DIGITAL).driver('rest').call('payments.events.receive', { provider: FAKE_PROVIDER, paymentAccountId: paid.sub.paymentAccountId, payload: edited, signature: honest.signature });
    const afterEdited = await subOf(h, expect, paid.id, 'after an edited event');

    const unpaidId = await freshClient(h, expect, `Bayside Bakery ${t}`);
    const waiting = expect.done<{ subscription: Subscription }>(await owner(h).call('client-plans.assign', { subAccountId: unpaidId, clientPlanId: p.id }), 'putting it on the plan').subscription;
    const kestrel = await connectAccountPayments(h, expect, { who: KESTREL_OWNER });
    const elsewhere = await deliver(h, kestrel.id, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: waiting.id, amountMicros: 99_000_000, currency: 'USD' } });
    const afterElsewhere = await subOf(h, expect, unpaidId, 'after a payment under another Account');
    return {
      signup: {
        forged: { delivered: forgedSignup.ok, subAccounts: afterForged },
        real: { delivered: real.ok, status: trial.status },
        replayed: { delivered: replayedSignup.ok, subAccounts: afterReplay.subAccounts, payments: afterReplay.payments, status: afterReplay.sub.status, periodSame: afterReplay.sub.currentPeriodEnd === trial.currentPeriodEnd },
      },
      renewal: {
        first: { delivered: first.ok, moved: once.currentPeriodEnd !== paid.sub.currentPeriodEnd },
        replayed: { delivered: again.ok, periodSame: twice.currentPeriodEnd === once.currentPeriodEnd, payments: [onceCount, await paymentsOf(h, paid.sub.id)] },
        forged: { delivered: forgedRenewal.ok, periodSame: afterForgedRenewal.currentPeriodEnd === twice.currentPeriodEnd },
        edited: { delivered: editedOutcome.ok, periodSame: afterEdited.currentPeriodEnd === twice.currentPeriodEnd },
      },
      otherAccount: { delivered: codeOf(elsewhere), status: afterElsewhere.status, payments: await paymentsOf(h, waiting.id) },
    };
  },

  async "a paused Sub-account's billing state in the client list"({ h, expect }) {
    const t = tag();
    const p = await plan(h, expect, `Pause Check ${t}`, { price: usd(39) });
    const none = `Ivy Lane Tailors ${t}`;
    const onPlan = `Foxglove Pottery ${t}`;
    const ended = `Mill Pond Cafe ${t}`;
    const noneId = await freshClient(h, expect, none);
    const onPlanClient = await paidClient(h, expect, p.id, onPlan);
    const endedClient = await paidClient(h, expect, p.id, ended);
    expect.done(await owner(h).call('clients.pause', { id: noneId }), 'pausing the one on no plan');
    expect.done(await owner(h).call('clients.pause', { id: onPlanClient.id }), 'pausing the one on a plan');
    const cancelled = await deliver(h, endedClient.sub.paymentAccountId, { type: 'subscription.updated', data: { subscriptionId: endedClient.sub.id, status: 'canceled' } });
    expect.ok(cancelled.ok, `the provider cancels the third: ${JSON.stringify(cancelled)}`);
    const names = [none, onPlan, ended];
    const state = async (n: string) => (await billingOf(h, expect, n))?.billing?.state ?? null;
    const among = async (input: Record<string, unknown>) => {
      const list = expect.done<{ clients: Listed[] }>(await owner(h).call('clients.list', { q: t, limit: 100, ...input }), 'the client list');
      return names.filter((n) => list.clients.some((c) => c.name === n));
    };
    return {
      state: { none: await state(none), onPlan: await state(onPlan), ended: await state(ended) },
      pausedFilter: await among({ billingState: ['paused'] }),
      active: await among({ paused: false }),
      pausedView: await among({ paused: true }),
    };
  },
};

export default checks;
