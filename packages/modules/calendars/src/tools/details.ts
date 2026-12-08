// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addPublicToken, removePublicToken } from '@mados/db';
import { PRINCIPALS, dbOf, kept, notFound, placeOf, recordTool } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { bookingTrashed, loadBookings, visibleBooking } from '../booking.ts';
import { getObject, KINDS } from '../store.ts';
import type { CalendarData } from '../calendar.ts';
import { EmailAddress, Id, Instant, TimeZone } from '../schemas.ts';
import { CALENDARS } from './calendars.ts';
import { pageNames } from './pages.ts';

export const DETAILS_TOKEN = 'calendars.booking-details';
const DETAILS_DAYS = 7;
const Token = z.string().min(1).max(200);

export function detailsLink(id: string, token: string): string {
  return `/book/details/${id}/${token}`;
}

async function bookingOf(context: ToolContext, id: string, token: string) {
  if (!token.startsWith(`${id}.`)) throw new ToolError({ code: 'unauthenticated', message: 'This link does not open that booking.' });
  const db = dbOf(context);
  const [row] = await loadBookings(db, placeOf(context.tenant), [id]);
  if (!row) throw notFound();
  return { db, row };
}

export function detailsTools(): AnyTool[] {
  const link = recordTool({
    name: 'calendars.bookings.details-link',
    title: "Make an appointment's details link",
    description:
      "A link to a short page showing the appointment, where the person enters their full name and email, saved on the appointment's Contact. It works once, for 7 days. An AI agent texts it after booking someone by phone.",
    input: z.object({ id: Id }),
    output: z.object({ link: z.string(), expiresAt: Instant }),
    tables: ['bookings'],
    bearer: { paths: ['link'], right: 'edit' },
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    principals: [...PRINCIPALS, 'live-ai-agent'],
    examples: [{ id: '01890a5d-ac96-7a7e-8000-000000000000' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { row } = await visibleBooking(context, db, placeOf(context.tenant), input.id);
      if (row.status === 'cancelled' || (await bookingTrashed(db, placeOf(context.tenant), row.id))) throw notFound();
      const expiresAt = new Date(context.now() + DETAILS_DAYS * 86_400_000);
      const token = await addPublicToken(db, { kind: DETAILS_TOKEN, value: `${input.id}.${randomBytes(18).toString('base64url')}`, expiresAt });
      return kept(context, { link: detailsLink(input.id, token), expiresAt: expiresAt.toISOString() });
    },
  });

  const read = recordTool({
    name: 'calendars.bookings.details-get',
    title: "Read an appointment from its details link",
    description: "For the appointment's details page: the business it is with (the Sub-account's name, else the Brand's), the Calendar, the time in the appointment's zone, and the first name already on the Contact.",
    input: z.object({ id: Id, token: Token }),
    output: z.object({ business: z.string(), country: z.string().nullable().describe("The business's country, whose clock the page shows; null when it names none."), calendar: z.string(), start: Instant, end: Instant, timeZone: TimeZone, cancelled: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: DETAILS_TOKEN, value: input.token }), ownObject: true },
    examples: [{ id: '01890a5d-ac96-7a7e-8000-000000000000', token: '01890a5d-ac96-7a7e-8000-000000000000.example' }],
    handler: async (input, context) => {
      const { db, row } = await bookingOf(context, input.id, input.token);
      const cal = await getObject<CalendarData>(db, placeOf(context.tenant), KINDS.calendar, row.calendar_id, { trash: true });
      const { business, country } = await pageNames(db, placeOf(context.tenant));
      return { business, country, calendar: cal.data.name, start: row.start_at.toISOString(), end: row.end_at.toISOString(), timeZone: row.time_zone, cancelled: row.status === 'cancelled' };
    },
  });

  const save = recordTool({
    name: 'calendars.bookings.details-save',
    title: "Save a person's details from their appointment's link",
    description: "For the appointment's details page: the person's full name and email, saved on the appointment's Contact (contacts.update). The link then stops working.",
    input: z.object({
      id: Id,
      token: Token,
      firstName: z.string().trim().min(1).max(200),
      lastName: z.string().trim().min(1).max(200),
      email: EmailAddress,
    }),
    output: z.object({ saved: z.boolean() }),
    tables: ['bookings'],
    actionClass: 'compensatable',
    permission: { module: CALENDARS, action: 'edit' },
    principals: ['visitor'],
    includes: ['contacts.update'],
    visitor: { token: (input) => ({ kind: DETAILS_TOKEN, value: input.token }), ownObject: true },
    examples: [{ id: '01890a5d-ac96-7a7e-8000-000000000000', token: '01890a5d-ac96-7a7e-8000-000000000000.example', firstName: 'Sam', lastName: 'Taylor', email: 'sam@example.com' }],
    handler: async (input, context) => {
      const { db, row } = await bookingOf(context, input.id, input.token);
      if (row.contact_id === null) throw notFound();
      const updated = await context.tools.call('contacts.update', { id: row.contact_id, firstName: input.firstName, lastName: input.lastName, email: input.email });
      if (!updated.ok) throw new ToolError({ code: 'invalid_input', message: updated.error.message, fields: [{ path: 'email', message: updated.error.message }] });
      await removePublicToken(db, { kind: DETAILS_TOKEN, value: input.token });
      return { saved: true };
    },
  });

  return [link, read, save];
}
