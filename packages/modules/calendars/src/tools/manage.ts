// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, notFound, placeOf, recordTool, rows } from '@mados/record-core';
import { ToolError, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { occurrencesRead } from '../availability.ts';
import { bookingTrashed, erasedAmong, loadBookings } from '../booking.ts';
import type { CalendarData } from '../calendar.ts';
import { Id, Instant, LocalDate, TimeZone } from '../schemas.ts';
import { getObject, KINDS } from '../store.ts';
import { BOOKING_TOKEN, visitAnchor, visitRows } from './bookings.ts';
import { CALENDARS } from './calendars.ts';
import { pageNames } from './pages.ts';

export function manageTools(): AnyTool[] {
  const read = recordTool({
    name: 'calendars.bookings.manage-get',
    title: "Read an appointment from its change-or-cancel link",
    description:
      "For the page an appointment's self-service link opens: the business it is with (the Sub-account's name, else the Brand's), its Calendar (id and name), its time in the appointment's zone, whether it is cancelled, and until when it may still be moved or cancelled there (null: until it starts). For a series, its occurrences still to come, each with its own time and cut-off, to pick one to move or cancel (with occurrenceDate); the time is the next one's. For a service menu visit, each of its services still on and its time, which move and cancel together, though this appointment itself was cancelled or attended (then its Calendar and time are the first service's still on); it may be changed there until the earliest service's cut-off. Where it meets, as it stands now: its address, or its video meeting's link once that is made.",
    input: z.object({ id: Id, token: z.string().min(1).max(200) }),
    output: z.object({
      business: z.string(),
      country: z.string().nullable(),
      calendarId: Id,
      calendar: z.string(),
      start: Instant,
      end: Instant,
      timeZone: TimeZone,
      cancelled: z.boolean(),
      changeUntil: Instant.nullable(),
      occurrences: z
        .array(z.object({ originalDate: LocalDate, start: Instant, end: Instant, changeUntil: Instant.nullable() }))
        .describe("A series' occurrences still to come and not cancelled, in time order; none for a single booking."),
      visit: z
        .array(z.object({ calendarId: Id, calendar: z.string(), start: Instant, end: Instant }))
        .describe("A service menu visit's services still on, in time order, each with its time: a move or cancel acts on them all, keeping them back to back. None for a booking booked alone, or one its visit has nothing else still on beside."),
      where: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: BOOKING_TOKEN, value: input.token }), ownObject: true },
    examples: [{ id: '01890a5d-ac96-7a7e-8000-000000000000', token: 'example-token' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<{ public_token: string | null }>(db, 'SELECT public_token FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, input.id]);
      if (found[0]?.public_token !== input.token || (await bookingTrashed(db, place, input.id)) || (await erasedAmong(db, place, [input.id])).has(input.id)) throw new ToolError({ code: 'unauthenticated', message: 'This link does not open that booking.' });
      const [row] = await loadBookings(db, place, [input.id]);
      if (!row) throw notFound();
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      const hours = cal.data.selfServiceUntilHours;
      const { business, country } = await pageNames(db, place);
      const until = (start: number) => (hours === null ? null : new Date(start - hours * 3_600_000).toISOString());
      const now = context.now();
      const upcoming =
        row.recurrence && row.status !== 'cancelled'
          ? occurrencesRead(row)
              .filter((o) => !o.cancelled && o.end > now)
              .sort((a, b) => a.start - b.start)
              .map((o) => ({ originalDate: o.originalDate ?? '', start: new Date(o.start).toISOString(), end: new Date(o.end).toISOString(), changeUntil: until(o.start) }))
          : [];
      const next = upcoming[0];
      const visit = await visitRows(db, place, row);
      const cals = new Map([[cal.id, cal]]);
      const services: { calendarId: string; calendar: string; start: string; end: string }[] = [];
      const cutOffs: string[] = [];
      for (const r of visit ?? []) {
        const own = cals.get(r.calendar_id) ?? (await getObject<CalendarData>(db, place, KINDS.calendar, r.calendar_id, { trash: true }));
        cals.set(own.id, own);
        const ownHours = own.data.selfServiceUntilHours;
        services.push({ calendarId: r.calendar_id, calendar: own.data.name, start: r.start_at.toISOString(), end: r.end_at.toISOString() });
        if (ownHours !== null) cutOffs.push(new Date(r.start_at.getTime() - ownHours * 3_600_000).toISOString());
      }
      cutOffs.sort();
      const shown = visit === null ? row : visitAnchor(row, visit);
      return {
        business,
        country,
        calendarId: shown.calendar_id,
        calendar: cals.get(shown.calendar_id)?.data.name ?? cal.data.name,
        start: next?.start ?? shown.start_at.toISOString(),
        end: next?.end ?? shown.end_at.toISOString(),
        timeZone: shown.time_zone,
        cancelled: shown.status === 'cancelled',
        changeUntil: services.length > 0 ? (cutOffs[0] ?? null) : next ? next.changeUntil : until(row.start_at.getTime()),
        occurrences: upcoming,
        visit: services,
        where: shown.location.kind === 'address' ? shown.location.address : shown.location.kind === 'video' ? shown.location.videoUrl : null,
      };
    },
  });
  return [read];
}
