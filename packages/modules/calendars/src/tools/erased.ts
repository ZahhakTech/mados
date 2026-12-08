// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, lockRecords, placeOf, recordTool, rows, takeRecords } from '@mados/record-core';
import { EventJobInput, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { occurrencesRead } from '../availability.ts';
import { BOOKING_COLUMNS, logBooking, removeReminders, type BookingRow } from '../booking.ts';
import type { CalendarData } from '../calendar.ts';
import { Id } from '../schemas.ts';
import { KINDS, getObject } from '../store.ts';
import { ruleProblem } from '../time.ts';
import { closeCheckout, refundDue, seriesCutBefore, seriesCutRule, updateBooking, withEntry } from './bookings.ts';
import { CALENDARS } from './calendars.ts';
import { recheckClashesElsewhere } from './elsewhere.ts';

const CONTACT = 'contact';
const ERASED = 'contacts.erased';
const WHY = 'Its Contact was erased.';

const CLOSE_FOUND = 'payments.checkouts.close-found';

const holds = (b: BookingRow) => b.status !== 'cancelled';

function cancelledFor(row: BookingRow, now: number): { next: BookingRow; whole: boolean } | null {
  if (!holds(row)) return null;
  const whole = { next: { ...row, status: 'cancelled', cancelled_at: new Date(now), hold_expires_at: null, reminders: removeReminders(row.reminders, null, WHY) }, whole: true };
  if (row.status === 'held') return whole;
  const all = occurrencesRead(row);
  const coming = all.filter((o) => !o.cancelled && o.start > now);
  if (coming.length === 0) return null;
  const rule = row.recurrence;
  if (rule === null || !all.some((o) => !o.cancelled && o.start <= now)) return whole;
  const lastBegun = all.filter((o) => o.start <= now).reduce((last, o) => ((o.originalDate ?? '') > last ? (o.originalDate ?? '') : last), '');
  let from = coming.map((o) => o.originalDate ?? '').filter((d) => d > lastBegun).sort()[0];
  if (from !== undefined && ruleProblem({ ...seriesCutRule(rule, from), startsAt: rule.startsAt ?? '00:00' }) !== null) from = undefined;
  let next: BookingRow = row;
  for (const o of coming) {
    const date = o.originalDate ?? '';
    if (from === undefined || date < from) next = { ...next, exceptions: withEntry(next, date, { state: 'cancelled', start: null, end: null, status: null }) };
  }
  if (from !== undefined) next = seriesCutBefore(next, rule, from);
  return { next: { ...next, reminders: removeReminders(row.reminders, coming.map((o) => o.start), WHY) }, whole: false };
}

export function erasedTools(options: { now: () => number }): AnyTool[] {
  const follow = recordTool({
    name: 'calendars.bookings.erased.follow',
    title: "Cancel an erased Contact's appointments still to come",
    description:
      "The platform's own job, once a Contact is erased (the erasure has already blanked their appointments): cancels for good each appointment of theirs still to come (a series that has begun ends before its next occurrence), so its reminders stop, its outside copies and meeting go and the times it held are read again for clashes. Nobody is told and no money moves: an appointment paid for puts a refund-due item in Needs attention. Bookings past stay as they are.",
    input: EventJobInput,
    output: z.object({ contactId: Id.nullable(), cancelled: z.number().int().nonnegative() }),
    tables: ['bookings'],
    actionClass: 'irreversible',
    undo: { none: 'An erasure is for good, and so is what follows from it.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'edit' },
    onEvents: [ERASED],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: ERASED, recordKind: CONTACT, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = options.now();
      const contactId = input.recordKind === CONTACT ? input.recordId : null;
      if (contactId === null) return kept(context, { contactId, cancelled: 0 });
      const ids = (
        await rows<{ id: string }>(db, 'SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND erased_at IS NOT NULL ORDER BY id', [
          place.subAccountId,
          place.accountId,
          contactId,
        ])
      ).map((r) => r.id);
      if (ids.length === 0) return kept(context, { contactId, cancelled: 0 });
      await takeRecords(db, place, [contactId, ...ids], ids);
      const versions = await lockRecords(db, place, ids);
      const found = await rows<BookingRow>(db, `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id`, [
        place.subAccountId,
        place.accountId,
        ids,
      ]);
      let cancelled = 0;
      const unpaid = new Set<string>();
      for (const row of found) {
        const made = cancelledFor(row, now);
        if (made === null) continue;
        const saved = await updateBooking(db, place, made.next, now);
        logBooking(context, { row, version: versions.get(row.id) ?? 1 }, saved);
        await recheckClashesElsewhere(context, db, place, row, now);
        if (made.whole && row.payment.paid !== null && (row.payment.status === 'paid' || row.payment.status === 'part-paid') && row.payment.paymentIds.length > 0) {
          const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
          refundDue(context, row, cal.data, { by: 'erased' });
        }
        if (made.whole && row.status === 'held') unpaid.add(row.visit_id ?? row.id);
        cancelled += 1;
      }
      for (const id of [...unpaid].sort()) await closeCheckout(context, id, CLOSE_FOUND);
      const out = { contactId, cancelled };
      return context.activity.recorded ? out : kept(context, out);
    },
  });
  return [follow];
}
