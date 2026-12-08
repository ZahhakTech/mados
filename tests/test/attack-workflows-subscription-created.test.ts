// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appendAction } from '@mados/outbox';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Driver } from '../src/drivers.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const SLOW = 10 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const CREATED = 'payments.subscription.created';

interface Kit {
  admin: string;
  card: string;
  paymentAccount(): Promise<string>;
  secondAccount(): Promise<string>;
  product(name: string, monthly: number | null, oneTime?: number): Promise<{ monthly: string | null; oneTime: string }>;
  savedCard(contactId: string): Promise<string>;
  visitor(): Driver;
  passPeriodEnd(subscriptionId: string): Promise<void>;
  succeeded(contactId: string, subscriptionId: string): Promise<number>;
  bankOf(contactId: string): { decline(n?: number): void; restore(): void };
  addCardOnPage(url: string, what: string): Promise<void>;
  deliver(paymentAccountId: string, event: { type: string; data: Record<string, unknown> }): Promise<boolean>;
}

let h: Harness;
let Pay: Kit;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  Pay = await attackCheck<Kit>('workflows-subscription-created.ts', 'the payments kit', { h, expect: acceptanceExpect });
}, SLOW);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function calm(): Promise<void> {
  await h.engine?.settle();
  await pause(1_500);
  await h.engine?.settle();
}

let met = 0;
async function patient(first: string): Promise<{ id: string; email: string }> {
  const email = `${first}.${TAG}${++met}@baysidedental.example`.toLowerCase();
  return { id: ok<{ id: string }>(await owner().call('contacts.create', { firstName: first, lastName: 'Okafor', email }), `adding ${first}`).id, email };
}

async function treatment(name: string, monthly = 19): Promise<{ monthly: string; oneTime: string }> {
  const p = await Pay.product(`${name} ${key('p')}`, monthly);
  if (p.monthly === null) throw new Error('the product has no monthly price');
  return { monthly: p.monthly, oneTime: p.oneTime };
}

async function raised(subscriptionId: string): Promise<{ contactId: string | null; priceId: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ contact_id: string | null; price_id: string | null }>(
    "SELECT data->>'contactId' AS contact_id, data->>'priceId' AS price_id FROM outbox_events WHERE event_type = $1 AND data->>'subscriptionId' = $2 ORDER BY created_at",
    [CREATED, subscriptionId],
  );
  return rows.map((r) => ({ contactId: r.contact_id, priceId: r.price_id }));
}

const timesRaised = async (subscriptionId: string) => (await raised(subscriptionId)).length;

async function subscriptionRow(id: string): Promise<{ contactId: string; priceId: string; status: string } | null> {
  const { rows } = await h.pools.admin.query<{ contact_id: string; price_id: string; status: string }>('SELECT contact_id, price_id, status FROM payments.subscriptions WHERE id = $1', [id]);
  const row = rows[0];
  return row ? { contactId: row.contact_id, priceId: row.price_id, status: row.status } : null;
}

async function startedBy(checkoutId: string): Promise<{ id: string; priceId: string; status: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; price_id: string; status: string }>('SELECT id, price_id, status FROM payments.subscriptions WHERE checkout_id = $1 ORDER BY id', [checkoutId]);
  return rows.map((r) => ({ id: r.id, priceId: r.price_id, status: r.status }));
}

async function listener(name: string, change = 'created'): Promise<string> {
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`subscribed ${TAG}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind: 'subscription.changed', options: { change }, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `${name} ${TAG}-${key('w')}`, type: 'marketing', from }), `making '${name}'`);
  ok(await owner().call('workflows.publish', { id: made.id }), `publishing '${name}'`);
  return made.id;
}

async function runs(workflowId: string, contactId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ facts: unknown }>(
    'SELECT log->0 AS facts FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2 AND NOT test AND deleted_at IS NULL ORDER BY started_at, id',
    [workflowId, contactId],
  );
  return rows.map((r) => {
    const text = JSON.stringify(r.facts);
    return /"subscriptionId":"([0-9a-f-]{36})"/.exec(text)?.[1] ?? `no subscription id in ${text.slice(0, 200)}`;
  });
}

async function runsWhen(workflowId: string, contactId: string, n: number, ms = 30_000): Promise<string[]> {
  const until = Date.now() + ms;
  let seen = await runs(workflowId, contactId);
  while (seen.length < n && Date.now() < until) {
    await h.engine?.settle();
    await pause(250);
    seen = await runs(workflowId, contactId);
  }
  await calm();
  return runs(workflowId, contactId);
}

async function staffSubscription(contactId: string, priceId: string, extra: Record<string, unknown> = {}, operationId?: string) {
  const card = await Pay.savedCard(contactId);
  const input = { contactId, priceId, paymentMethodId: card, ...extra };
  const made = ok<{ subscription: { id: string }; payment: { status: string } | null }>(
    await owner().call('payments.subscriptions.create', input, operationId === undefined ? {} : { operationId }),
    'starting a subscription',
  );
  return { id: made.subscription.id, payment: made.payment, card, input };
}

async function checkout(email: string, priceIds: readonly string[], options: { upsell?: string[] } = {}) {
  await Pay.paymentAccount();
  const items = priceIds.map((priceId) => ({ priceId, quantity: 1 }));
  const made = ok<{ id: string }>(
    options.upsell === undefined
      ? await Pay.visitor().call('payments.checkouts.create', { items, customer: { email } })
      : await rest(h, Pay.admin).call('payments.checkouts.create', { items, customer: { email }, upsell: options.upsell }),
    'starting a checkout',
  );
  const paid = await Pay.visitor().call('payments.checkouts.complete', { id: made.id, card: Pay.card });
  return { id: made.id, paid: await withBuyer(made.id, paid) };
}

async function withBuyer(checkoutId: string, outcome: Outcome): Promise<Outcome> {
  if (!outcome.ok) return outcome;
  const { rows } = await h.pools.admin.query<{ contact_id: string | null }>(
    `SELECT coalesce((SELECT o.contact_id FROM payments.orders o WHERE o.checkout_id = $1 AND o.contact_id IS NOT NULL ORDER BY o.created_at LIMIT 1),
                     (SELECT c.contact_id FROM payments.checkouts c WHERE c.id = $1)) AS contact_id`,
    [checkoutId],
  );
  const contactId = rows[0]?.contact_id ?? null;
  const data = outcome.data as { checkout: Record<string, unknown>; order: Record<string, unknown> | null };
  return { ...outcome, data: { ...data, checkout: { ...data.checkout, contactId }, order: data.order === null ? null : { ...data.order, contactId } } };
}

function buyerOf(outcome: Awaited<ReturnType<typeof checkout>>['paid']): string {
  const out = ok<{ checkout: { contactId: string | null }; order: { contactId: string | null } | null }>(outcome, 'paying the checkout');
  const buyer = out.order?.contactId ?? out.checkout.contactId;
  if (buyer === null) throw new Error(`the paid checkout names no Contact: ${JSON.stringify(out).slice(0, 300)}`);
  return buyer;
}

async function providerSettles(failed = false): Promise<void> {
  h.fakes.payments.settleUnknown(failed ? { outcome: 'failed' } : undefined);
  ok(await owner().call('payments.subscriptions.list', { limit: 1 }), 'a request after the provider settled');
  await calm();
  ok(await owner().call('payments.subscriptions.list', { limit: 1 }), 'a request after the provider settled');
  await calm();
}

async function cardKept(): Promise<void> {
  for (let i = 0; i < 3; i++) await h.engine?.settle();
}

async function acceptUpsell(checkoutId: string, priceId: string): Promise<{ subscriptionId: string | null; payment: string | null }> {
  const out = ok<{ subscriptionId: string | null; payment: { status: string } | null }>(
    await Pay.visitor().call('payments.upsells.accept', { checkoutId, priceId }, { operationId: newId() }),
    'accepting the upsell',
  );
  return { subscriptionId: out.subscriptionId, payment: out.payment?.status ?? null };
}

let created = '';
beforeAll(async () => {
  await Pay.paymentAccount();
  created = await listener('Welcome to the plan');
}, SLOW);

describe("staff's create raises it once, at the create", () => {
  it("a subscription staff start (charged now) raises it once with its Contact and price, and enrols her once, handed its id; its first renewal, and the same create sent again under its operation, raise no second", async () => {
    const ada = await patient('Ada');
    const p = await treatment('Hygiene plan');
    const operationId = newId();
    const sub = await staffSubscription(ada.id, p.monthly, {}, operationId);
    const first = await runsWhen(created, ada.id, 1);
    const again = ok<{ subscription: { id: string } }>(await owner().call('payments.subscriptions.create', sub.input, { operationId }), 'the same create sent again');
    await Pay.passPeriodEnd(sub.id);
    const renewed = await Pay.succeeded(ada.id, sub.id);
    const after = await runsWhen(created, ada.id, 2, 5_000);
    expect({ charged: sub.payment?.status, first, again: again.subscription.id === sub.id, renewals: renewed, raised: await raised(sub.id), after }).toEqual({
      charged: 'succeeded',
      first: [sub.id],
      again: true,
      renewals: 2,
      raised: [{ contactId: ada.id, priceId: p.monthly }],
      after: [sub.id],
    });
  }, SLOW);

  it('a subscription with a bill start date raises it at the create, though nothing is charged then; its first charge on the start day raises no second', async () => {
    const bea = await patient('Bea');
    const p = await treatment('Aligner plan');
    const day = new Date(h.clock.now() + 2 * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const sub = await staffSubscription(bea.id, p.monthly, { startsOn: day });
    const atCreate = await runsWhen(created, bea.id, 1);
    const raisedAtCreate = await timesRaised(sub.id);
    await Pay.passPeriodEnd(sub.id);
    const charges = await Pay.succeeded(bea.id, sub.id);
    const after = await runsWhen(created, bea.id, 2, 5_000);
    expect({ paidAtCreate: sub.payment, atCreate, raisedAtCreate, firstCharge: charges, raised: await timesRaised(sub.id), after }).toEqual({
      paidAtCreate: null,
      atCreate: [sub.id],
      raisedAtCreate: 1,
      firstCharge: 1,
      raised: 1,
      after: [sub.id],
    });
  }, SLOW);

  it('a card declined at the create starts no subscription and raises nothing; the same patient starting one on a good card after is enrolled once', async () => {
    const cal = await patient('Cal');
    const p = await treatment('Whitening plan');
    const card = await Pay.savedCard(cal.id);
    const bank = Pay.bankOf(cal.id);
    let refused: string | undefined;
    try {
      bank.decline(1);
      const out = await owner().call('payments.subscriptions.create', { contactId: cal.id, priceId: p.monthly, paymentMethodId: card });
      refused = out.ok ? 'ok' : out.error.code;
    } finally {
      bank.restore();
    }
    await calm();
    const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.subscriptions WHERE contact_id = $1', [cal.id]);
    const before = await runs(created, cal.id);
    const sub = await staffSubscription(cal.id, p.monthly);
    expect({ refused: refused !== undefined && refused !== 'ok', subscriptions: rows.length, before, after: await runsWhen(created, cal.id, 1), raised: await timesRaised(sub.id) }, refused).toEqual({
      refused: true,
      subscriptions: 0,
      before: [],
      after: [sub.id],
      raised: 1,
    });
  }, SLOW);
});

describe('a checkout raises it once its first payment succeeded, once per subscription, never when it fails', () => {
  it('a checkout of one monthly price paid by card at once raises it once for the subscription it started, and enrols the buyer once', async () => {
    const p = await treatment('Night guard plan');
    const email = `dana.${TAG}@baysidedental.example`;
    const co = await checkout(email, [p.monthly]);
    const dana = buyerOf(co.paid);
    const [sub] = await startedBy(co.id);
    if (!sub) throw new Error('the checkout started no subscription');
    expect({ runs: await runsWhen(created, dana, 1), raised: await raised(sub.id) }).toEqual({ runs: [sub.id], raised: [{ contactId: dana, priceId: p.monthly }] });
  }, SLOW);

  it('a checkout of two monthly prices raises it once for each subscription it started, and no subscription starts the workflow twice', async () => {
    const a = await treatment('Cleaning plan');
    const b = await treatment('Fluoride plan', 9);
    const co = await checkout(`eli.${TAG}@baysidedental.example`, [a.monthly, b.monthly]);
    const eli = buyerOf(co.paid);
    const subs = await startedBy(co.id);
    const seen = await runsWhen(created, eli, 2);
    expect({
      subscriptions: subs.length,
      raised: await Promise.all(subs.map((s) => timesRaised(s.id))),
      started: seen.length >= 1 && seen.every((id) => subs.some((s) => s.id === id)),
      twice: seen.filter((id, i) => seen.indexOf(id) !== i),
    }).toEqual({ subscriptions: 2, raised: [1, 1], started: true, twice: [] });
  }, SLOW);

  it("a checkout whose card payment the provider settles later raises nothing while it is processing, then once when the provider's payment.succeeded comes, and nothing more when that event comes again", async () => {
    const p = await treatment('Implant care plan');
    const account = await Pay.paymentAccount();
    h.fakes.payments.unknownNext();
    const co = await checkout(`fay.${TAG}@baysidedental.example`, [p.monthly]);
    const out = ok<{ payment: { status: string } | null }>(co.paid, 'paying the checkout');
    const fay = buyerOf(co.paid);
    const charge = [...h.fakes.payments.unknown][0] ?? '';
    const [sub] = await startedBy(co.id);
    if (!sub) throw new Error('the checkout started no subscription');
    await calm();
    const whileProcessing = { payment: out.payment?.status, raised: await timesRaised(sub.id), runs: await runs(created, fay) };
    await providerSettles();
    const settled = await runsWhen(created, fay, 1);
    const succeeded = { type: 'payment.succeeded', data: { paymentId: charge, amountMicros: 1, currency: 'USD' } };
    const againTaken = await Pay.deliver(account, succeeded);
    await calm();
    expect({ whileProcessing, settled, raised: await timesRaised(sub.id), againTaken, after: await runs(created, fay) }).toEqual({
      whileProcessing: { payment: 'processing', raised: 0, runs: [] },
      settled: [sub.id],
      raised: 1,
      againTaken: true,
      after: [sub.id],
    });
  }, SLOW);

  it('preserves the creation receipt when staff undo and redo a cancellation made before the fake payment settled', async () => {
    const plan = await treatment('Weekend hygiene care');
    const account = await Pay.paymentAccount();
    h.fakes.payments.unknownNext();
    const co = await checkout(`mira.${TAG}@baysidedental.example`, [plan.monthly]);
    const buyer = buyerOf(co.paid);
    const [sub] = await startedBy(co.id);
    if (!sub) throw new Error('the checkout started no subscription');
    const charge = [...h.fakes.payments.unknown][0];
    expect(charge).toBeTruthy();
    const state = async () => (await h.pools.admin.query<{
      marker: string | null; cancelled: boolean; version: string; price_id: string; quantity: number;
    }>(`SELECT created_told_at::text AS marker, cancel_at_period_end AS cancelled, version::text, price_id, quantity
          FROM payments.subscriptions WHERE id = $1`, [sub.id])).rows[0]!;
    expect(await state()).toMatchObject({ marker: null, cancelled: false, price_id: plan.monthly, quantity: 1 });
    const cancel = await owner().call('payments.subscriptions.cancel', { id: sub.id, at: 'period-end' });
    ok(cancel, 'schedule cancellation for the end of the billing period');
    const entry = cancel.ok ? cancel.operation?.entryId : undefined;
    if (!entry) throw new Error('the reversible cancellation has no activity entry');
    const scheduled = await state();
    expect(scheduled).toMatchObject({ marker: null, cancelled: true });
    await providerSettles();
    const paid = await state();
    expect(paid.marker).toEqual(expect.any(String));
    expect(paid).toMatchObject({ version: scheduled.version, cancelled: true, price_id: plan.monthly, quantity: 1 });
    const undo = ok<{ entryId: string; conflicts: unknown[] }>(await owner().call('activity-log.undo', { entryId: entry }), 'undo the cancellation');
    expect(undo.conflicts).toEqual([]);
    expect(await state()).toMatchObject({ marker: paid.marker, cancelled: false, price_id: plan.monthly, quantity: 1 });
    const redo = ok<{ conflicts: unknown[] }>(await owner().call('activity-log.undo', { entryId: undo.entryId }), 'redo the cancellation');
    expect(redo.conflicts).toEqual([]);
    expect(await state()).toMatchObject({ marker: paid.marker, cancelled: true, price_id: plan.monthly, quantity: 1 });
    await Pay.deliver(account, { type: 'payment.succeeded', data: { paymentId: charge, amountMicros: 1, currency: 'USD' } });
    await calm();
    expect(await raised(sub.id)).toEqual([{ contactId: buyer, priceId: plan.monthly }]);
    expect(await runs(created, buyer)).toEqual([sub.id]);
  }, SLOW);

  it('a checkout whose card payment the provider settles as failed raises nothing and its subscription ends; a card declined at once starts none and raises nothing; the same buyer paying again after is enrolled once', async () => {
    const p = await treatment('Veneer plan');
    const email = `gus.${TAG}@baysidedental.example`;
    h.fakes.payments.unknownNext();
    const failing = await checkout(email, [p.monthly]);
    const gus = buyerOf(failing.paid);
    const [failed] = await startedBy(failing.id);
    if (!failed) throw new Error('the checkout started no subscription');
    await providerSettles(true);
    h.fakes.payments.failNext({ code: 'card_declined', message: 'Your card was declined.' });
    const declined = await checkout(email, [p.monthly]);
    await calm();
    const before = await runs(created, gus);
    const good = await checkout(email, [p.monthly]);
    const [sub] = await startedBy(good.id);
    expect({
      failed: { status: (await subscriptionRow(failed.id))?.status, raised: await timesRaised(failed.id) },
      declined: { refused: declined.paid.ok ? 'ok' : declined.paid.error.code, subscriptions: (await startedBy(declined.id)).length },
      before,
      after: await runsWhen(created, gus, 1),
      raised: sub === undefined ? -1 : await timesRaised(sub.id),
      buyer: buyerOf(good.paid) === gus,
    }).toEqual({
      failed: { status: 'cancelled', raised: 0 },
      declined: { refused: 'invalid_input', subscriptions: 0 },
      before: [],
      after: [sub?.id],
      raised: 1,
      buyer: true,
    });
  }, SLOW);
});

describe("an upsell's subscription raises it once its payment succeeded; the checkout's own is never raised again", () => {
  it("a monthly upsell paid at once raises it once for the upsell's subscription; the checkout's own subscription keeps its one", async () => {
    const main = await treatment('Hygiene membership');
    const extra = await treatment('Whitening top-up', 15);
    const co = await checkout(`hal.${TAG}@baysidedental.example`, [main.monthly], { upsell: [extra.monthly] });
    const hal = buyerOf(co.paid);
    const [own] = await startedBy(co.id);
    if (!own) throw new Error('the checkout started no subscription');
    await cardKept();
    const up = await acceptUpsell(co.id, extra.monthly);
    const seen = await runsWhen(created, hal, 2);
    expect({ payment: up.payment, own: await timesRaised(own.id), upsell: up.subscriptionId === null ? -1 : await raised(up.subscriptionId), runs: [...seen].sort() }).toEqual({
      payment: 'succeeded',
      own: 1,
      upsell: [{ contactId: hal, priceId: extra.monthly }],
      runs: [own.id, up.subscriptionId].sort(),
    });
  }, SLOW);

  it('a monthly upsell whose payment the provider settles later raises nothing while it is processing and once when it succeeds; one settled as failed raises nothing and its subscription ends', async () => {
    const main = await treatment('Ortho membership');
    const extra = await treatment('Retainer cover', 12);
    const settles = await checkout(`ivy.${TAG}@baysidedental.example`, [main.monthly], { upsell: [extra.monthly] });
    const ivy = buyerOf(settles.paid);
    await cardKept();
    h.fakes.payments.unknownNext();
    const up = await acceptUpsell(settles.id, extra.monthly);
    await calm();
    const whileProcessing = { payment: up.payment, raised: up.subscriptionId === null ? -1 : await timesRaised(up.subscriptionId) };
    await providerSettles();
    const upSettled = up.subscriptionId === null ? -1 : await timesRaised(up.subscriptionId);
    const fails = await checkout(`jo.${TAG}@baysidedental.example`, [main.monthly], { upsell: [extra.monthly] });
    await cardKept();
    h.fakes.payments.unknownNext();
    const down = await acceptUpsell(fails.id, extra.monthly);
    await providerSettles(true);
    expect({
      whileProcessing,
      upSettled,
      ivyRuns: (await runsWhen(created, ivy, 2)).length,
      failed: down.subscriptionId === null ? null : { status: (await subscriptionRow(down.subscriptionId))?.status, raised: await timesRaised(down.subscriptionId) },
    }).toEqual({ whileProcessing: { payment: 'processing', raised: 0 }, upSettled: 1, ivyRuns: 2, failed: { status: 'cancelled', raised: 0 } });
  }, SLOW);

  it("regression: a one-time upsell whose payment the provider settles later raises nothing: the checkout's own monthly subscription keeps its one event and starts the workflow once", async () => {
    const main = await treatment('Perio membership');
    const extra = await Pay.product(`Electric brush ${key('p')}`, null, 60);
    const co = await checkout(`kai.${TAG}@baysidedental.example`, [main.monthly], { upsell: [extra.oneTime] });
    const kai = buyerOf(co.paid);
    const [own] = await startedBy(co.id);
    if (!own) throw new Error('the checkout started no subscription');
    await runsWhen(created, kai, 1);
    await cardKept();
    h.fakes.payments.unknownNext();
    const up = await acceptUpsell(co.id, extra.oneTime);
    await providerSettles();
    const { rows } = await h.pools.admin.query<{ status: string }>("SELECT p.status FROM payments.payments p JOIN payments.orders o ON o.id = p.order_id WHERE o.checkout_id = $1 AND o.source = 'upsell'", [co.id]);
    expect({ upsell: { subscription: up.subscriptionId, payment: up.payment, settled: rows.map((r) => r.status) }, own: await timesRaised(own.id), runs: await runsWhen(created, kai, 2, 5_000) }).toEqual({
      upsell: { subscription: null, payment: 'processing', settled: ['succeeded'] },
      own: 1,
      runs: [own.id],
    });
  }, SLOW);
});

describe('neither a move to another Payment account nor a change of price raises it', () => {
  it("a subscription moved to another Payment account: its new subscription raises nothing and the patient's one run stays her first subscription's", async () => {
    const second = await Pay.secondAccount();
    const lia = await patient('Lia');
    const p = await treatment('Crown care plan');
    const sub = await staffSubscription(lia.id, p.monthly);
    await runsWhen(created, lia.id, 1);
    const m = ok<{ cardUrl: string }>(await rest(h, Pay.admin).call('payments.subscriptions.move', { id: sub.id, toPaymentAccountId: second }), 'moving the subscription to the second account');
    await Pay.addCardOnPage(m.cardUrl, 'Lia adds her card through the link');
    let moved: string | undefined;
    for (let i = 0; i < 40 && moved === undefined; i++) {
      const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.subscriptions WHERE contact_id = $1 AND id <> $2', [lia.id, sub.id]);
      moved = rows[0]?.id;
      if (moved === undefined) await pause(250);
    }
    await calm();
    expect({ moved: moved !== undefined, newRaised: moved === undefined ? -1 : await timesRaised(moved), oldRaised: await timesRaised(sub.id), runs: await runsWhen(created, lia.id, 2, 5_000) }).toEqual({
      moved: true,
      newRaised: 0,
      oldRaised: 1,
      runs: [sub.id],
    });
  }, SLOW);

  it('a subscription changed to another price at once, and then switched to a third at its period\'s end, raises no second event and starts the workflow once', async () => {
    const max = await patient('Max');
    const p = await treatment('Basic plan');
    const dearer = await treatment('Plus plan', 29);
    const third = await treatment('Premium plan', 39);
    const sub = await staffSubscription(max.id, p.monthly);
    await runsWhen(created, max.id, 1);
    ok(await owner().call('payments.subscriptions.update', { id: sub.id, priceId: dearer.monthly }), 'changing it to the dearer price at once');
    ok(await owner().call('payments.subscriptions.update', { id: sub.id, priceId: third.monthly, at: 'period-end' }), "switching it to the third price at its period's end");
    await Pay.passPeriodEnd(sub.id);
    await calm();
    expect({ price: (await subscriptionRow(sub.id))?.priceId, raised: await raised(sub.id), runs: await runsWhen(created, max.id, 2, 5_000) }).toEqual({
      price: third.monthly,
      raised: [{ contactId: max.id, priceId: p.monthly }],
      runs: [sub.id],
    });
  }, SLOW);
});

describe('the trigger picker', () => {
  it('"Subscription created" is its own entry in the Add trigger panel: choosing it saves subscription.changed with change created, shown as Started, and the draft publishes', async () => {
    const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`subscribed ${TAG}`], next: null };
    const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `New plan welcome ${TAG}-${key('w')}`, type: 'marketing', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'drafting a workflow');
    const browser = await h.browser();
    let page: BrowserPage | undefined;
    let shown: string | undefined;
    let listed: string | undefined;
    try {
      page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.goto(browser.path('Acme', `automation/workflows/${made.id}`));
      await page.getByTestId('workflow-editor').waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByTestId('add-trigger').click({ timeout: 20_000 });
      await page.getByTestId('trigger-picker-search').fill('Subscription created');
      const entry = page.getByTestId('trigger-choice-subscription-created');
      await entry.waitFor({ state: 'visible', timeout: 10_000 });
      listed = (await entry.innerText()).trim();
      await entry.click();
      for (let i = 0; i < 60; i++) {
        const w = ok<{ draft: { triggers: { kind: string; options: Record<string, unknown> }[] } }>(await owner().call('workflows.get', { id: made.id }), 'reading the draft');
        if (w.draft.triggers.length > 0) break;
        await pause(250);
      }
      await pause(500);
      shown = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    } finally {
      await page?.context().close().catch(() => undefined);
    }
    const saved = ok<{ draft: { triggers: { kind: string; options: Record<string, unknown> }[] } }>(await owner().call('workflows.get', { id: made.id }), 'reading the draft').draft.triggers;
    const published = await owner().call('workflows.publish', { id: made.id });
    expect({ listed, saved: saved.map((t) => ({ kind: t.kind, change: t.options['change'] })), started: (shown ?? '').includes('Started'), published: published.ok }, (shown ?? '').slice(0, 600)).toEqual({
      listed: 'Subscription created',
      saved: [{ kind: 'subscription.changed', change: 'created' }],
      started: true,
      published: true,
    });
  }, SLOW);
});

describe('payments.subscription.created is reserved to the principals that raise it', () => {
  class Rolled extends Error {
    readonly value: string;
    constructor(value: string) {
      super('rolled back on purpose');
      this.value = value;
    }
  }

  async function append(tenant: TenantContext, type: string, data: Record<string, string>): Promise<string> {
    try {
      await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
        await appendAction(c, tenant, { action: 'attack.raise', actionClass: 'irreversible', lines: [], events: [{ type, schemaVersion: 1, recordKind: 'subscription', recordId: data['subscriptionId'] ?? newId(), data }] }, { tenantEntered: true });
        throw new Rolled('appended');
      });
      return 'nothing';
    } catch (error) {
      if (error instanceof Rolled) return error.value;
      const message = (error as Error).message;
      return message.includes(type) ? 'refused, naming it' : `refused: ${message.slice(0, 300)}`;
    }
  }

  it("a member's, a Live AI agent's, a workflow AI step's and an Import's transaction may not append it naming a real subscription and its Contact, each refused naming the type, while a type no row reserves goes from each; the Owner's goes; nothing more is raised for the subscription and she is not enrolled again", async () => {
    const nia = await patient('Nia');
    const p = await treatment('Sealant plan');
    const sub = await staffSubscription(nia.id, p.monthly);
    await runsWhen(created, nia.id, 1);
    const data = { subscriptionId: sub.id, contactId: nia.id, priceId: p.monthly };
    const acme = h.world.subAccount('Acme');
    const as = (kind: string, id: string): TenantContext => ({ accountId: acme.accountId, subAccountId: acme.id, principal: { kind, id } as TenantContext['principal'], permissionVersion: 1 });
    const UNRESERVED = 'calendars.reminder.due';
    const cells: [string, TenantContext][] = [
      ['a member', as('member', nia.id)],
      ['a Live AI agent', as('live-ai-agent', newId())],
      ["a workflow's AI step", as('workflow-ai-step', `${created}/${key('ai')}`)],
      ['an Import', as('import', newId())],
      ['the Owner', await h.tenant(OWNER, 'Acme')],
    ];
    const seen: Record<string, { reserved: string; unreserved: string }> = {};
    for (const [label, tenant] of cells) seen[label] = { reserved: await append(tenant, CREATED, data), unreserved: await append(tenant, UNRESERVED, data) };
    const { rows } = await h.pools.admin.query<{ principals: string[] }>('SELECT principals FROM outbox_reserved_events WHERE event_type = $1', [CREATED]);
    await calm();
    const refused = { reserved: 'refused, naming it', unreserved: 'appended' };
    expect({ reserved: rows.length, seen, raised: await timesRaised(sub.id), runs: await runsWhen(created, nia.id, 2, 5_000) }).toEqual({
      reserved: 1,
      seen: { 'a member': refused, 'a Live AI agent': refused, "a workflow's AI step": refused, 'an Import': refused, 'the Owner': { reserved: 'appended', unreserved: 'appended' } },
      raised: 1,
      runs: [sub.id],
    });
  }, SLOW);
});
