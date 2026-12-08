// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { dbOf, findRecords, invalid, kept, lockRecords, notFound, one, placeOf, recordTool, rows } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { logBooking, loadBookings, bookingOutAt, type BookingOrigin, type BookingRow } from '../booking.ts';
import type { CalendarData } from '../calendar.ts';
import { Booking, Id } from '../schemas.ts';
import { KINDS, getObject } from '../store.ts';
import { CALENDARS } from './calendars.ts';
import { NO_PAYMENT, insertBooking, updateBooking } from './bookings.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const REMOVED_BY = ['imports.remove'] as const;
const PAST_STATUSES = ['booked', 'confirmed', 'showed', 'no-show', 'cancelled'] as const;
const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Contact's booking, not setup." } as const;

export function historyTools(deps: { now: () => number; origin: BookingOrigin }): AnyTool[] {
  const add = recordTool({
    name: 'calendars.history.add',
    title: 'Import a past appointment',
    description:
      "For an Import: an appointment a Contact had before, as history, on one of the Sub-account's Calendars, marked imported. No availability is checked and no confirmation, reminder, Notification or payment follows. A row imported again (the same externalId) adds nothing, unless the import that brought it in was removed.",
    input: z.object({
      calendarId: Id,
      contactId: Id,
      startsAt: BoundedOffsetInstant,
      endsAt: BoundedOffsetInstant.optional(),
      title: z.string().trim().min(1).max(200).optional(),
      status: z.enum(PAST_STATUSES).optional(),
      externalId: z.string().trim().min(1).max(200),
    }),
    output: Booking,
    notShownOnce: ['selfService'] ,
    tables: ['bookings', 'records'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'create' },
    principals: ['import'],
    history: true,
    copy: NOT_COPIED,
    examples: [{ calendarId: EXAMPLE, contactId: EXAMPLE, startsAt: '2026-01-15T10:00:00Z', externalId: 'appt-1001' }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const done = await one<{ id: string }>(
        db,
        "SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND import_key = $3 AND status <> 'cancelled' FOR UPDATE",
        [place.subAccountId, place.accountId, input.externalId],
      );
      if (done) {
        const [row] = await loadBookings(db, place, [done.id]);
        if (row) return kept(context, bookingOutAt(origin, row));
      }
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, input.calendarId);
      const contact = (await findRecords(db, place, [input.contactId])).get(input.contactId);
      if (!contact || contact.kind !== 'contact') throw notFound();
      const start = Date.parse(input.startsAt);
      const end = input.endsAt === undefined ? start + cal.data.durationMinutes * 60_000 : Date.parse(input.endsAt);
      if (end <= start) throw invalid('endsAt', 'A booking ends after it starts.');
      const id = uuidv7();
      const row = await insertBooking(
        db,
        place,
        {
          id,
          calendarId: cal.id,
          contactId: input.contactId,
          status: input.status ?? 'booked',
          start,
          end,
          zone: cal.data.timeZone,
          seats: 1,
          guests: [],
          team: { userIds: [], resourceIds: [] },
          cal: cal.data,
          rule: null,
          seriesEnd: null,
          holdExpiresAt: null,
          payment: NO_PAYMENT,
          location: { kind: 'none', videoUrl: null, phone: null, address: null },
          lines: [],
          total: null,
          reminders: [],
          answers: input.title === undefined ? {} : { title: input.title },
          linkId: null,
          visitId: null,
          token: { value: randomBytes(24).toString('base64url'), expiresAt: null },
          importKey: input.externalId,
        },
        deps.now(),
      );
      logBooking(context, null, { row, version: 1 });
      return bookingOutAt(origin, row);
    },
  });

  const remove = recordTool({
    name: 'calendars.history.remove',
    title: 'Remove imported appointments',
    description: 'For removing an Import: cancels the imported appointments named, sending no cancellation notice and raising no event. An appointment that was not imported is not found.',
    input: z.object({ ids: z.array(Id).min(1).max(500) }),
    output: z.object({ removed: z.array(Id) }),
    tables: ['bookings'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'delete' },
    nestedIn: REMOVED_BY,
    copy: NOT_COPIED,
    examples: [{ ids: [EXAMPLE] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ids = [...new Set(input.ids)];
      const found = await rows<{ id: string }>(
        db,
        'SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND imported ORDER BY id FOR UPDATE',
        [place.subAccountId, place.accountId, ids],
      );
      if (found.length !== ids.length) throw notFound();
      const versions = await lockRecords(db, place, ids);
      const loaded: BookingRow[] = await loadBookings(db, place, ids);
      for (const row of loaded) {
        if (row.status === 'cancelled') continue;
        const saved = await updateBooking(db, place, { ...row, status: 'cancelled', cancelled_at: new Date(deps.now()) }, deps.now());
        logBooking(context, { row, version: versions.get(row.id) ?? 1 }, saved);
      }
      return { removed: found.map((b) => b.id) };
    },
  });

  return [add, remove];
}
