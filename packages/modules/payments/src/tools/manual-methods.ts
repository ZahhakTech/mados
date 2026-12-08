// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent } from '@mados/engine';
import { kept, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { CATALOGUE, type Deps, SEND_MESSAGE, dbOf, invalid, logRow, notFound, one, payTool, placeOf, retakeUnder, rows, settingsOf, snap, today, dueUnder } from '../common.ts';
import { reportTakes } from '../references.ts';
import {
  AWAITS_BY_HAND_SQL,
  MANUAL_METHODS,
  ManualMethodKind,
  RELEASE_DAYS_MAX,
  RELEASE_EVENT,
  RELEASE_TOOL,
  keepRelease,
  manualMethodsIn,
  releaseAt,
  releaseDaysIn,
  type ManualMethodSetting,
} from '../manual-methods.ts';
import { EXAMPLE_ID, Id, LocalDate, Order, Payment, z } from '../schemas.ts';
import { type OrderRow, type PaymentRow, orderOut, paymentOut, paymentRow } from '../store.ts';
import { REPORT_TOOLS } from '../references.ts';
import { settlePayment } from './checks.ts';
import { orderWaiting, releaseOrderStock, reportedCheckout, retakeOrderStock, seen } from './sales.ts';

const INSTRUCTIONS_MAX = 2000;

const ManualMethodOut = z.object({ method: ManualMethodKind, on: z.boolean(), instructions: z.string() });
const Out = z.object({
  methods: z.array(ManualMethodOut),
  releaseAfterDays: z.number().int().min(1).max(RELEASE_DAYS_MAX),
});

async function waitingOrder(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<{ order: OrderRow; payment: PaymentRow | null; paid: boolean }> {
  const found = await retakeUnder(
    context,
    place,
    'order',
    id,
    () => orderWaiting(db, place, id),
    async () => {
      const checkout = await reportedCheckout(db, place, { orderId: id });
      const named = await reportTakes(context, checkout ? [checkout] : []);
      return { also: named.records, changes: named.changes };
    },
  );
  if (!found) throw notFound();
  if (found.order.contact_id !== null && !(await seen(context, place, [found.order.contact_id])).has(found.order.contact_id)) throw notFound();
  return found;
}

function notWaiting(order: OrderRow, paid: boolean) {
  return invalid(
    'id',
    paid
      ? `Order ${order.number} is paid already. To give money back, refund its payment with payments.refunds.create.`
      : `Order ${order.number} waits for no payment by cash, cheque or bank transfer. A card or bank payment is settled by its provider, never by hand.`,
  );
}

async function answer(db: ClientBase, place: Place, orderId: string, payment: PaymentRow) {
  const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, orderId]);
  const now = await paymentRow(db, place, payment.id);
  if (!order || !now) throw notFound();
  return { order: await orderOut(db, place, order), payment: paymentOut(now) };
}

export function manualMethodTools(deps: Deps): AnyTool[] {
  const get = payTool({
    name: 'payments.manual-methods.get',
    title: 'Read the manual payment methods',
    description:
      "The ways this Sub-account takes payment outside its payment provider: cash, cheque (check) and bank transfer, each switched on or off, with the instructions its payers are shown (where to pay, who to make a cheque out to, the bank details). One switched on is offered on invoice pay pages and at checkouts beside the card fields.",
    input: z.object({}),
    output: Out,
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: CATALOGUE,
    examples: [{}],
    async handler(_input, context) {
      const settings = await settingsOf(dbOf(context), placeOf(context));
      return { methods: manualMethodsIn(settings.manual_methods), releaseAfterDays: releaseDaysIn(settings) };
    },
  });

  const update = payTool({
    name: 'payments.manual-methods.update',
    title: 'Change the manual payment methods',
    description:
      'Switches cash, cheque (check) or bank transfer on or off as a way to pay, and sets the instructions payers are shown for it. A method left out stays as it is. Switched on, it is offered on invoice pay pages and at checkouts: the invoice stays due and the order is placed unpaid until staff record the payment (payments.invoices.record-payment, payments.orders.mark-paid). With one on, invoices can be sent with no Payment account connected. Saving what is already set changes nothing.',
    input: z.object({
      methods: z
        .array(z.object({ method: ManualMethodKind, on: z.boolean().optional(), instructions: z.string().trim().max(INSTRUCTIONS_MAX).optional() }))
        .min(1)
        .max(MANUAL_METHODS.length)
        .optional(),
      releaseAfterDays: z.number().int().min(1).max(RELEASE_DAYS_MAX).optional(),
    }),
    output: Out,
    tables: ['payments.settings'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: CATALOGUE,
    sensitive: { kind: 'keys-permissions-payments' },
    examples: [{ methods: [{ method: 'bank-transfer', on: true, instructions: 'Pay Acme Dental, sort code 12-34-56, account 12345678, with your invoice number as the reference.' }] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const given = input.methods ?? [];
      if (input.methods === undefined && input.releaseAfterDays === undefined) throw invalid('methods', 'Name a method to change, or releaseAfterDays.');
      given.forEach((m, i) => {
        if (given.findIndex((x) => x.method === m.method) !== i) throw invalid(`methods.${i}.method`, `${m.method} is listed twice.`);
      });
      const settings = await settingsOf(db, place, { lock: true });
      const current = manualMethodsIn(settings.manual_methods);
      const next: ManualMethodSetting[] = current.map((c) => {
        const now = given.find((m) => m.method === c.method);
        return now === undefined ? c : { method: c.method, on: now.on ?? c.on, instructions: now.instructions ?? c.instructions };
      });
      const daysBefore = releaseDaysIn(settings);
      const days = input.releaseAfterDays ?? daysBefore;
      if (sameValue(next, current) && days === daysBefore) return kept(context, { methods: current, releaseAfterDays: daysBefore });
      let id = settings.id;
      if (id === null) {
        id = uuidv7();
        await db.query('INSERT INTO payments.settings (sub_account_id, account_id, id) VALUES ($1, $2, $3)', [place.subAccountId, place.accountId, id]);
      }
      const before = await snap(db, 'payment-settings', place, id);
      await db.query('UPDATE payments.settings SET manual_methods = $3, manual_release_days = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId, JSON.stringify(next), days]);
      await logRow(context, 'payment-settings', place, id, before);
      if (days !== daysBefore) {
        const waiting = await rows<{ order_id: string; created_at: Date }>(
          db,
          `SELECT p.order_id, p.created_at FROM payments.payments p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.order_id IS NOT NULL AND p.deleted_at IS NULL AND ${AWAITS_BY_HAND_SQL} ORDER BY p.id`,
          [place.subAccountId, place.accountId],
        );
        for (const w of waiting) await keepRelease(context, w.order_id, Math.max(context.now(), releaseAt(w.created_at, days)));
      }
      return { methods: next, releaseAfterDays: days };
    },
  });

  const markPaid = payTool({
    name: 'payments.orders.mark-paid',
    title: 'Mark an order paid by hand',
    description:
      "For an order placed to be paid by cash, cheque or bank transfer (a checkout completed with a manual method), once the money has come: its waiting payment becomes paid on the day given (paidOn, today when left out, never a day to come) with an optional note, the order is paid, the buyer gets the order's receipt and whatever else was sold with it (an appointment) is told, exactly as when a provider settles a payment. An order is settled whole; part payments are an invoice's (payments.invoices.record-payment). To correct it afterwards, refund the payment with payments.refunds.create, which asks no provider.",
    input: z.object({ id: Id, paidOn: LocalDate.optional(), note: z.string().trim().max(INSTRUCTIONS_MAX).optional() }),
    output: z.object({ order: Order, payment: Payment }),
    tables: ['payments.orders', 'payments.payments', 'payments.checkouts', 'payments.variants'],
    actionClass: 'compensatable',
    action: 'edit',
    includes: [SEND_MESSAGE, ...REPORT_TOOLS],
    examples: [{ id: EXAMPLE_ID, note: 'Paid in cash at the counter' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const { order, payment, paid } = await waitingOrder(context, db, place, input.id);
      if (!payment) throw notWaiting(order, paid);
      const now = today(context);
      if (input.paidOn !== undefined && input.paidOn > now) throw invalid('paidOn', `An order marked paid was paid already: ${input.paidOn} is after today (${now}).`);
      const paidAt = input.paidOn === undefined || input.paidOn === now ? new Date(context.now()) : new Date(`${input.paidOn}T12:00:00Z`);
      await retakeOrderStock(context, place, order);
      const before = await snap(db, 'payment', place, payment.id);
      await db.query('UPDATE payments.payments SET created_at = $4, note = COALESCE($5, note), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        payment.id,
        paidAt,
        input.note === undefined || input.note === '' ? null : input.note,
      ]);
      await logRow(context, 'payment', place, payment.id, before);
      const dated = await paymentRow(db, place, payment.id, { lock: true });
      if (!dated) throw notFound();
      await settlePayment(context, deps, place, dated, null, true, null);
      return answer(db, place, order.id, payment);
    },
  });

  const markUnpaid = payTool({
    name: 'payments.orders.mark-unpaid',
    title: 'Call off an order never paid by hand',
    description:
      'For an order placed to be paid by cash, cheque or bank transfer whose money never came: its waiting payment fails with the reason given, its checkout fails, and the order gives back what it took (its stock, its coupon use, and a part a gift card paid goes back on the card), exactly as when a provider says a payment failed. Nothing was received, so nothing is refunded. It cannot be undone; the buyer can pay the checkout again.',
    input: z.object({ id: Id, reason: z.string().trim().min(1).max(500).optional() }),
    output: z.object({ order: Order, payment: Payment }),
    tables: ['payments.orders', 'payments.payments', 'payments.checkouts', 'payments.variants', 'payments.coupons', 'payments.gift_cards', 'payments.refunds'],
    actionClass: 'compensatable',
    action: 'edit',
    includes: [...REPORT_TOOLS],
    examples: [{ id: EXAMPLE_ID, reason: 'The cheque never arrived' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const { order, payment, paid } = await waitingOrder(context, db, place, input.id);
      if (!payment) throw notWaiting(order, paid);
      await settlePayment(context, deps, place, payment, null, false, input.reason ?? 'The order was never paid.');
      return answer(db, place, order.id, payment);
    },
  });

  const releaseUnpaid = payTool({
    name: RELEASE_TOOL,
    title: 'Call off an order left unpaid by hand',
    description:
      "For the engine's timers only: an order placed to be paid by cash, cheque or bank transfer and still unpaid after the days the manual payment methods' settings name (releaseAfterDays, 7 unless changed) gives its stock back, and nothing else: it stays unpaid and can still be paid (payments.orders.mark-paid takes the stock again while enough is left) or called off (payments.orders.mark-unpaid). One paid or called off meanwhile is left as it is, and one the settings now give longer waits until then.",
    input: DueEvent,
    output: z.object({ released: z.boolean() }),
    tables: ['payments.orders', 'payments.variants'],
    actionClass: 'compensatable',
    action: 'edit',
    principals: ['system'],
    examples: [{ eventId: EXAMPLE_ID, type: RELEASE_EVENT, recordKind: 'order', recordId: EXAMPLE_ID, data: { orderId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const id = typeof input.data['orderId'] === 'string' ? input.data['orderId'] : null;
      const { due: isDue, row: found } = await dueUnder(context, place, input.eventId, 'order', id, (oid) => orderWaiting(db, place, oid));
      if (!isDue || !found?.payment) return kept(context, { released: false });
      const days = releaseDaysIn(await settingsOf(db, place));
      const due = releaseAt(found.payment.created_at, days);
      if (context.now() < due) {
        await keepRelease(context, found.order.id, due);
        return kept(context, { released: false });
      }
      const released = await releaseOrderStock(context, place, found.order);
      return released ? { released } : kept(context, { released });
    },
  });

  return [get, update, markPaid, markUnpaid, releaseUnpaid];
}
