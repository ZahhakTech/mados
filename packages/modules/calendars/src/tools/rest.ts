// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, lockRecords, one, placeOf, recordTool, rows } from '@mados/record-core';
import { EventJobInput, sameValue, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { BOOKING_KIND, REST_DUE, bookingTrashed, loadBookings, logBooking, takeUnderContact, type BookingRow } from '../booking.ts';
import type { CalendarData } from '../calendar.ts';
import { Id } from '../schemas.ts';
import { KINDS, getObject } from '../store.ts';
import { spoken } from '../time.ts';
import { updateBooking } from './bookings.ts';
import { CALENDARS } from './calendars.ts';

const INVOICE_PAID = 'payments.invoice.paid';
const REFUND_MADE = 'payments.refund.made';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It charges a payment, which is never copied.' } as const;

export function restTools(options: { now: () => number }): AnyTool[] {
  const charge = recordTool({
    name: 'calendars.rest.charge',
    title: "Charge an appointment's rest",
    description:
      "The platform's own job: when a deposit's rest comes due, charges what the appointment still owes to the Contact's saved card, as the Sub-account. Declined, the appointment stays booked with the rest unpaid, the Contact is emailed a link to pay it, and Needs attention shows the failed payment.",
    input: EventJobInput,
    output: z.object({ bookingId: Id.nullable(), charged: z.boolean(), skipped: z.string().nullable() }),
    tables: ['bookings', 'records'],
    actionClass: 'irreversible',
    undo: { none: 'A payment taken is refunded through Payments, not undone.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    onEvents: [REST_DUE],
    platformCalls: ['payments.cards.charge', 'payments.invoices.create', 'payments.invoices.send'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: REST_DUE, recordKind: BOOKING_KIND, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const bookingId = input.recordKind === BOOKING_KIND ? input.recordId : null;
      const nothing = (skipped: string) => kept(context, { bookingId, charged: false, skipped });
      if (bookingId === null) return nothing('The event names no booking.');
      await takeUnderContact(db, place, bookingId);
      const version = (await lockRecords(db, place, [bookingId])).get(bookingId);
      const [row] = await loadBookings(db, place, [bookingId]);
      if (!row || version === undefined) return nothing('The booking is gone.');
      if (await bookingTrashed(db, place, bookingId)) return nothing('The booking is in the trash with its Contact.');
      const due = row.payment.due;
      if (row.status === 'cancelled' || row.status === 'held') return nothing(`The booking is ${row.status}.`);
      if (due === null || due.amountMicros <= 0) return nothing('Nothing is left to pay.');
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      const what = `${cal.data.name} on ${spoken(row.start_at.getTime(), row.time_zone, true)}`;
      const charged = await context.tools.call('payments.cards.charge', { contactId: row.contact_id, amount: due, description: `The rest for ${what}` }, { key: `rest:${row.id}` });
      if (charged.ok) {
        const payment = charged.data as { id: string };
        const paid = (row.payment.paid?.amountMicros ?? 0) + due.amountMicros;
        const saved = await updateBooking(db, place, { ...row, payment: { ...row.payment, status: 'paid', paymentIds: [...row.payment.paymentIds, payment.id], paid: { amountMicros: paid, currency: due.currency }, due: null } }, options.now());
        logBooking(context, { row, version }, saved);
        return { bookingId, charged: true, skipped: null };
      }
      const why = charged.error.message;
      const invoice = await context.tools.call(
        'payments.invoices.create',
        { contactId: row.contact_id, lines: [{ description: `The rest for ${what}`, unitAmount: due, quantity: 1 }] },
        { key: `rest-invoice:${row.id}` },
      );
      const invoiceId = invoice.ok ? (invoice.data as { id: string }).id : null;
      const sent = invoiceId === null ? null : await context.tools.call('payments.invoices.send', { ids: [invoiceId], channels: ['email'] }, { key: `rest-link:${row.id}` });
      const linked = sent?.ok === true;
      const saved = await updateBooking(db, place, { ...row, payment: { ...row.payment, restInvoiceId: invoiceId, restFailedAt: new Date(options.now()).toISOString() } }, options.now());
      logBooking(context, { row, version }, saved);
      context.activity.event({
        type: 'needs-attention.raised',
        schemaVersion: 1,
        data: {
          kind: 'booking-rest-failed',
          title: `The rest for ${what} was not paid`,
          detail: `Charging the Contact's saved card failed: ${why}${linked ? ' They were emailed an invoice with a link to pay it.' : ''}`,
          about: { kind: BOOKING_KIND, id: row.id },
          fix: null,
        },
      });
      return { bookingId, charged: false, skipped: why };
    },
  });
  const settle = recordTool({
    name: 'calendars.rest.settle',
    title: "Settle an appointment's rest from its invoice",
    description:
      "The platform's own job: when the invoice a Contact was sent for an appointment's rest is paid, the appointment shows the rest paid.",
    input: EventJobInput,
    output: z.object({ bookingId: Id.nullable(), settled: z.boolean(), skipped: z.string().nullable() }),
    tables: ['bookings', 'records'],
    actionClass: 'irreversible',
    undo: { none: 'A payment shown follows Payments; a refund there shows here.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    onEvents: [INVOICE_PAID],
    platformCalls: ['payments.invoices.list'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: INVOICE_PAID, recordKind: 'invoice', recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const invoiceId = input.recordKind === 'invoice' ? input.recordId : null;
      const nothing = (skipped: string, bookingId: string | null = null) => kept(context, { bookingId, settled: false, skipped });
      if (invoiceId === null) return nothing('The event names no invoice.');
      const found = await one<{ id: string }>(db, "SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND payment->>'restInvoiceId' = $3", [place.subAccountId, place.accountId, invoiceId]);
      if (!found) return nothing('No booking waits on this invoice.');
      const version = (await lockRecords(db, place, [found.id])).get(found.id);
      const [row] = await loadBookings(db, place, [found.id]);
      if (!row || version === undefined) return nothing('The booking is gone.', found.id);
      const listed = await context.tools.call('payments.invoices.list', { contactId: row.contact_id, status: 'paid', limit: 200 });
      const invoice = listed.ok ? (listed.data as { invoices: { id: string; amountPaid: { amountMicros: number; currency: string } }[] }).invoices.find((i) => i.id === invoiceId) : undefined;
      if (!invoice) return nothing('The invoice is not paid.', row.id);
      const due = row.payment.due;
      if (due === null || due.amountMicros <= 0) return nothing('Nothing is left to pay.', row.id);
      const paid = (row.payment.paid?.amountMicros ?? 0) + invoice.amountPaid.amountMicros;
      const left = due.amountMicros - invoice.amountPaid.amountMicros;
      const saved = await updateBooking(
        db,
        place,
        { ...row, payment: { ...row.payment, status: left <= 0 ? 'paid' : 'part-paid', paid: { amountMicros: paid, currency: due.currency }, due: left <= 0 ? null : { amountMicros: left, currency: due.currency }, restInvoiceId: null } },
        options.now(),
      );
      logBooking(context, { row, version }, saved);
      return { bookingId: row.id, settled: true, skipped: null };
    },
  });

  const refunded = recordTool({
    name: 'calendars.bookings.payment.follow',
    title: "Show a refund on the appointment it paid for",
    description:
      "The platform's own job: when a payment that paid for an appointment is refunded in Payments, the appointment shows what is refunded, and reads refunded once all it paid is (a service menu visit's appointments alike); a partial refund leaves it paid. A refund of a payment no appointment holds changes nothing.",
    input: EventJobInput,
    output: z.object({ bookingIds: z.array(Id), skipped: z.string().nullable() }),
    tables: ['bookings', 'records'],
    actionClass: 'irreversible',
    undo: { none: 'A payment shown follows Payments; a refund there is not undone here.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    onEvents: [REFUND_MADE],
    platformCalls: ['payments.payments.get'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: REFUND_MADE, recordKind: 'refund', recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { bookingIds: [], skipped });
      if (input.recordKind !== 'refund' || input.recordId === null) return nothing('The event names no refund.');
      const read = await context.tools.call('payments.payments.get', { id: input.recordId });
      if (!read.ok) return nothing('The payment is not found.');
      const paymentId = (read.data as { id: string }).id;
      const found = await rows<{ id: string }>(
        db,
        `SELECT b.id FROM bookings b WHERE b.sub_account_id = $1 AND b.account_id = $2
           AND (b.payment->'paymentIds' ? $3 OR b.visit_id IN (SELECT p.visit_id FROM bookings p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.payment->'paymentIds' ? $3 AND p.visit_id IS NOT NULL))`,
        [place.subAccountId, place.accountId, paymentId],
      );
      if (found.length === 0) return nothing('No booking is paid by this payment.');
      const versions = await lockRecords(db, place, found.map((r) => r.id));
      const held = await loadBookings(db, place, found.map((r) => r.id));
      const next = new Map<string, BookingRow['payment']>();
      for (const row of held.filter((r) => r.payment.paymentIds.length > 0)) {
        let taken = 0;
        let back = 0;
        let currency = row.payment.paid?.currency ?? '';
        for (const id of row.payment.paymentIds) {
          const got = id === paymentId ? read : await context.tools.call('payments.payments.get', { id });
          if (!got.ok) continue;
          const p = got.data as { amount: { amountMicros: number; currency: string }; refunded: { amountMicros: number } };
          taken += p.amount.amountMicros;
          back += p.refunded.amountMicros;
          currency = p.amount.currency;
        }
        const all = back > 0 && back >= taken;
        next.set(row.id, { ...row.payment, refunded: back > 0 ? { amountMicros: back, currency } : row.payment.refunded, status: all ? 'refunded' : row.payment.status });
      }
      for (const row of held.filter((r) => r.payment.paymentIds.length === 0 && r.visit_id !== null)) {
        const payer = next.get(row.visit_id ?? '');
        if (payer !== undefined) next.set(row.id, { ...row.payment, status: payer.status });
      }
      const changed: string[] = [];
      for (const row of held) {
        const payment = next.get(row.id);
        if (payment === undefined || sameValue(payment, row.payment)) continue;
        const saved = await updateBooking(db, place, { ...row, payment }, options.now());
        logBooking(context, { row, version: versions.get(row.id) ?? 1 }, saved);
        changed.push(row.id);
      }
      if (changed.length === 0) return nothing('The bookings show this refund already.');
      return { bookingIds: changed, skipped: null };
    },
  });
  return [charge, settle, refunded];
}
