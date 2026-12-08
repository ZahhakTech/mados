// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { CARD, checkout, complete, monthly, oneTime, payAccount, product, usd, visitor } from './attack-payments.ts';
import { person, saveCard } from './attack-payments-lifecycle.ts';
import { ok, OWNER, rest } from './attack-records.ts';
import { draft, key, live, read } from './attack-workflows.ts';

const SLOW = 5 * 60_000;
const MINUTE = 60_000;
let h: Harness;
beforeAll(async () => {
  const now = Date.now();
  h = await boot({ template: await acceptanceTemplate(), engine: true, now: () => now });
  await payAccount(h);
}, 10 * 60_000);
afterAll(async () => { await h?.close(); });

const code = (prefix: string) => prefix + randomUUID().slice(0, 8).toUpperCase();
const at = (time: number) => new Date(time).toISOString();
const advanceTo = (time: number) => h.clock.advance(time - h.clock.now());

async function listener(kind: string, options: Record<string, unknown>, filter: Record<string, unknown> | null = null): Promise<string> {
  const step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'minutes' }, next: null };
  const wf = await live(h, { format: 1, triggers: [{ id: key('t'), kind, options, start: step.id, filter }], steps: [step], settings: { reentry: true } });
  return wf.id;
}

interface Detail {
  record: { id: string; kind: string } | null;
  log: { stepId: string | null; outcome: string; input?: Record<string, unknown> }[];
}

async function enrollments(workflowId: string) {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
  const { enrollments: list } = ok<{ enrollments: { id: string; test: boolean }[] }>(await rest(h).call('workflows.enrollments.list', { workflowId, limit: 200 }), 'listing Enrollments');
  const actual = [];
  for (const { id, test } of list) {
    if (test) continue;
    const { record, log } = ok<Detail>(await rest(h).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    actual.push({ record, facts: log.find((step) => step.stepId === null && step.outcome === 'started')?.input });
  }
  return actual;
}

const addCoupon = (couponCode: string, extra: Record<string, unknown> = {}) =>
  rest(h).call('payments.coupons.create', { code: couponCode, percentOffBps: 1000, ...extra });
const change = async (id: string, patch: Record<string, unknown>) =>
  ok(await rest(h).call('payments.coupons.update', { id, ...patch }), 'changing the coupon');
const undo = (entryId: string) => rest(h).call('activity-log.undo', { entryId });
function entryOf(outcome: Outcome): string {
  if (!outcome.ok || !outcome.operation?.entryId) throw new Error('the coupon change has no undo entry');
  return outcome.operation.entryId;
}

it('the last of two uses enrolls the winning buyer once, even when both checkouts compete for the last use and the winner is replayed', async () => {
  const coffee = await product(h, { oneTime: usd(49) });
  const tea = await product(h, { oneTime: usd(49) });
  const couponCode = code('COFFEE');
  const coupon = ok<{ id: string }>(await addCoupon(couponCode, { productIds: [coffee.id], maxRedemptions: 2 }), 'adding the two-use coupon');
  const spent = await listener('coupon.exhausted', { code: couponCode, productId: coffee.id });
  const redeemed = await listener('coupon.redeemed', { code: couponCode, productId: coffee.id });
  const wrongProduct = await listener('coupon.exhausted', { productId: tea.id, code: couponCode });
  const wrongCode = await listener('coupon.exhausted', { code: code('UNUSED'), productId: coffee.id });
  const total = usd(93.10);
  const aboveFloor = await listener('coupon.exhausted', { code: couponCode }, { field: 'amount', op: 'more_than', value: total.amountMicros - 1 });
  const aboveExact = await listener('coupon.exhausted', { code: couponCode }, { field: 'amount', op: 'more_than', value: total.amountMicros });
  const prices = [{ priceId: oneTime(coffee).id }, { priceId: oneTime(tea).id }];
  const first = await checkout(h, prices, { couponCode });
  ok(await complete(h, first.id), 'using the first redemption');
  expect(await enrollments(spent)).toEqual([]);
  const a = await checkout(h, prices, { couponCode });
  const b = await checkout(h, prices, { couponCode });
  const attempts = [a, b].map(({ id }) => {
    const operationId = randomUUID();
    return () => visitor(h).call('payments.checkouts.complete', { id, card: CARD }, { operationId });
  });
  const results = await Promise.all(attempts.map((attempt) => attempt()));
  const winners = results.flatMap((outcome, i) => {
    if (!outcome.ok) return [];
    const data = outcome.data as { order: { id: string; contactId: string; discount: { amountMicros: number }; total: unknown } | null };
    return data.order && data.order.discount.amountMicros > 0 ? [{ retry: attempts[i], order: data.order }] : [];
  });
  const [winner] = winners;
  expect(winners).toHaveLength(1);
  if (!winner?.retry) throw new Error('no checkout used the last redemption');
  const replay = ok<{ order: { id: string } }>(await winner.retry(), 'replaying the winning completion');
  expect(replay.order.id).toBe(winner.order.id);
  expect(winner.order.total).toEqual(total);
  const buyer = (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM payments.orders WHERE id = $1', [winner.order.id])).rows[0]?.contact_id;
  const expected = { couponId: coupon.id, code: couponCode, productIds: [coffee.id], orderId: winner.order.id, redemptions: 2, maxRedemptions: 2, amount: total };
  expect(await enrollments(spent)).toMatchObject([{ record: { kind: 'contact', id: buyer }, facts: expected }]);
  expect(await enrollments(redeemed)).toHaveLength(2);
  expect(await enrollments(aboveFloor)).toMatchObject([{ record: { id: buyer }, facts: expected }]);
  expect(await enrollments(aboveExact)).toEqual([]);
  expect(await enrollments(wrongProduct)).toEqual([]);
  expect(await enrollments(wrongCode)).toEqual([]);
}, SLOW);

it('starting a subscription with a one-use coupon enrolls its Contact once on both redeemed and exhausted', async () => {
  const membership = await product(h, { monthly: usd(25) });
  const couponCode = code('MONTH');
  const coupon = ok<{ id: string }>(await addCoupon(couponCode, { maxRedemptions: 1 }), 'adding the subscription coupon');
  const option = { code: couponCode, productId: membership.id };
  const redeemed = await listener('coupon.redeemed', option);
  const exhausted = await listener('coupon.exhausted', option);
  const buyer = await person(h, 'Hannah', 'Moreno');
  const card = await saveCard(h, buyer.id);
  const input = { contactId: buyer.id, priceId: monthly(membership).id, paymentMethodId: card.id, couponCode };
  const options = { operationId: randomUUID() };
  const start = () => rest(h).call('payments.subscriptions.create', input, options);
  const { subscription } = ok<{ subscription: { id: string } }>(await start(), 'starting the subscription on the fake card');
  ok(await start(), 'replaying the subscription start');
  const expected = [{ record: { kind: 'contact', id: buyer.id }, facts: { couponId: coupon.id, code: couponCode, subscriptionId: subscription.id, productIds: [membership.id], redemptions: 1, maxRedemptions: 1 } }];
  expect(await enrollments(redeemed)).toMatchObject(expected);
  expect(await enrollments(exhausted)).toMatchObject(expected);
}, SLOW);

it('a moved end expires once after its inclusive deadline, on no Contact, with only the matching product and code', async () => {
  const loaf = await product(h);
  const butter = await product(h);
  const couponCode = code('BAKERY');
  const start = h.clock.now();
  const first = start + 10 * MINUTE, last = start + 20 * MINUTE;
  const coupon = ok<{ id: string }>(await addCoupon(couponCode, { productIds: [loaf.id], endsAt: at(first) }), 'adding the expiring coupon');
  const expires = await listener('coupon.expired', { code: couponCode, productId: loaf.id });
  const wrongProduct = await listener('coupon.expired', { code: couponCode, productId: butter.id });
  const wrongCode = await listener('coupon.expired', { code: code('UNUSED'), productId: loaf.id });
  await change(coupon.id, { endsAt: at(last) });
  await advanceTo(first + 1);
  expect(await enrollments(expires)).toEqual([]);
  await advanceTo(last - MINUTE);
  expect(await enrollments(expires)).toEqual([]);
  await advanceTo(last);
  const basket = { items: [{ priceId: oneTime(loaf).id }], customer: { email: 'marta.baker@example.com' }, couponCode };
  const onTime = ok<{ discount: { amountMicros: number } }>(await visitor(h).call('payments.checkouts.create', basket), 'using the coupon exactly at its end');
  expect(onTime.discount.amountMicros).toBeGreaterThan(0);
  await advanceTo(last + 1);
  const late = await visitor(h).call('payments.checkouts.create', { ...basket, customer: { email: 'liam.baker@example.com' } });
  expect(late.ok ? 'accepted' : late.error.code).toBe('invalid_input');
  const expected = [{ record: null, facts: { couponId: coupon.id, code: couponCode, productIds: [loaf.id], endsAt: at(last) } }];
  expect(await enrollments(expires)).toMatchObject(expected);
  expect(await enrollments(wrongProduct)).toEqual([]);
  expect(await enrollments(wrongCode)).toEqual([]);
  await change(coupon.id, { name: 'Archived bakery offer' });
  await h.clock.advance(5 * MINUTE);
  expect(await enrollments(expires)).toMatchObject(expected);
  const revivedEnd = h.clock.now() + 10 * MINUTE;
  await change(coupon.id, { endsAt: at(revivedEnd) });
  await advanceTo(revivedEnd + 1);
  const histories = (await enrollments(expires)).map((e) => e.facts?.['endsAt']).sort();
  expect(histories).toEqual([at(last), at(revivedEnd)]);
}, SLOW);

it('clearing an end withdraws the old expiry; undoing a coupon creation withdraws it, and undoing that removal restores the future expiry', async () => {
  const start = h.clock.now(), oldEnd = start + 3 * MINUTE, newEnd = start + 8 * MINUTE;
  const clearedCode = code('CLEAR'), restoredCode = code('RETURN'), withdrawnCode = code('WITHDRAW');
  const cleared = ok<{ id: string }>(await addCoupon(clearedCode, { endsAt: at(oldEnd) }), 'adding the coupon whose date is cleared');
  const made = await addCoupon(restoredCode, { endsAt: at(newEnd) });
  const restored = ok<{ id: string }>(made, 'adding the coupon to restore');
  const other = await addCoupon(withdrawnCode, { endsAt: at(newEnd) });
  const noOldDate = await listener('coupon.expired', { code: clearedCode });
  const back = await listener('coupon.expired', { code: restoredCode });
  const gone = await listener('coupon.expired', { code: withdrawnCode });
  await change(cleared.id, { endsAt: null });
  const withdrew = await undo(entryOf(made));
  ok(withdrew, 'undoing the coupon creation');
  ok(await undo(entryOf(other)), 'withdrawing the other coupon');
  await advanceTo(oldEnd + 1);
  expect(await enrollments(noOldDate)).toEqual([]);
  ok(await undo(entryOf(withdrew)), 'restoring the coupon with its future end date');
  await advanceTo(newEnd + 1);
  expect(await enrollments(back)).toMatchObject([{ record: null, facts: { couponId: restored.id, code: restoredCode, endsAt: at(newEnd) } }]);
  expect(await enrollments(gone)).toEqual([]);
  expect(await enrollments(noOldDate)).toEqual([]);
}, SLOW);

it.each(['trigger.amount', 'amount'])('the coupon trigger editor opens, saves and reopens a %s threshold in currency units', async (field) => {
  const triggerId = key('t');
  const step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'minutes' }, next: null };
  const wf = await draft(h, {
    format: 1, triggers: [{ id: triggerId, kind: 'coupon.exhausted', options: {}, start: step.id, filter: { field, op: 'more_than', value: usd(12.34).amountMicros } }], steps: [step], settings: {},
  });
  const browser = await h.browser();
  const address = browser.path('Acme', `automation/workflows/${wf.id}`);
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  try {
    const open = async () => {
      await page.goto(address);
      await page.getByTestId(`trigger-${triggerId}`).click({ timeout: 30_000 });
      return page.getByTestId('trigger-filters').getByRole('textbox', { name: 'Value', exact: true });
    };
    const amount = await open();
    await expect.poll(() => amount.inputValue(), { timeout: 15_000 }).toBe('12.34');
    await amount.fill('93.10');
    await amount.press('Tab');
    await expect.poll(async () => (await read(h, wf.id)).draft.triggers[0]?.['filter'], { timeout: 20_000 })
      .toMatchObject({ op: 'more_than', value: usd(93.10).amountMicros });
    const reopened = await open();
    await expect.poll(() => reopened.inputValue(), { timeout: 15_000 }).toBe('93.1');
  } finally {
    await page.close();
  }
}, SLOW);
