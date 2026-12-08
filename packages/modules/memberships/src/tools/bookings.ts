// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, invalid, kept, notFound, placeOf, recordTool } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { memberHere } from '../access.ts';
import { MEMBERSHIPS, MEMBER_DATA } from '../store.ts';
import { Id, Instant, MEMBER } from './common.ts';
import { memberPart } from './portal.ts';
import { BoundedLocalDate } from '@mados/shared/local-time';

interface BookingIn {
  id: string;
  calendarId: string;
  contactId: string;
  status: string;
  start: string;
  end: string;
  timeZone: string;
  payment?: unknown;
  total?: unknown;
  checkout?: { id: string; url: string; expiresAt: string } | null;
}
interface SlotIn {
  start: string;
  label: string;
}

const PortalBooking = z.object({
  id: Id,
  calendarId: Id,
  startsAt: Instant,
  endsAt: Instant,
  status: z.string(),
  timeZone: z.string(),
  checkout: z.object({ id: Id, url: z.string(), expiresAt: Instant }).nullable(),
});
const bookingOut = (b: BookingIn) => ({ id: b.id, calendarId: b.calendarId, startsAt: b.start, endsAt: b.end, status: b.status, timeZone: b.timeZone, checkout: b.checkout ?? null });

function asMember(e: ConstructorParameters<typeof ToolError>[0]): ToolError {
  return new ToolError({ ...e, ...(e.fields ? { fields: e.fields.map((f) => ({ ...f, path: f.path === 'start' || f.path === 'local' ? 'startsAt' : f.path })) } : {}) });
}

async function nextFree(context: ToolContext, calendarId: string, from: string, timeZone: string | undefined): Promise<string[]> {
  const day = from.slice(0, 10);
  const until = new Date(Date.parse(`${day}T00:00:00Z`) + 13 * 86_400_000).toISOString().slice(0, 10);
  const read = await context.tools.call('calendars.slots.list', { calendarId, from: day, to: until, ...(timeZone === undefined ? {} : { timeZone }) });
  if (!read.ok) return [];
  const at = Date.parse(from);
  return (read.data as { slots: SlotIn[] }).slots
    .filter((s) => Date.parse(s.start) > at)
    .slice(0, 3)
    .map((s) => s.label);
}

async function ownBooking(context: ToolContext, id: string, contactId: string): Promise<BookingIn> {
  const read = await context.tools.call('calendars.bookings.get', { id });
  if (!read.ok) {
    if (read.error.code === 'not_found' || read.error.code === 'forbidden') throw notFound();
    throw new ToolError(read.error);
  }
  const booking = read.data as BookingIn;
  if (booking.contactId !== contactId) throw notFound();
  return booking;
}

export function bookingTools(): AnyTool[] {
  const list = recordTool({
    name: 'memberships.portal.bookings.list',
    title: 'List my appointments',
    description:
      "A signed-in Member's own appointments (upcoming unless all), and the Calendars the business shows in the portal to book on. Not found while the portal's Appointments part is off.",
    input: z.object({ filter: z.enum(['upcoming', 'all']).optional() }),
    output: z.object({ bookings: z.array(PortalBooking), calendars: z.array(z.object({ id: Id, name: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['calendars.bookings.list', 'calendars.get'],
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      const portal = await memberPart(db, place, 'bookings');
      const bookings: BookingIn[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const read = await context.tools.call('calendars.bookings.list', { filter: input.filter ?? 'upcoming', contactId, limit: 200, ...(cursor === undefined ? {} : { cursor }) });
        if (!read.ok) throw new ToolError(read.error);
        const data = read.data as { bookings: BookingIn[]; cursor: string | null };
        for (const item of data.bookings.filter((b) => b.contactId === contactId)) bookings.push(item);
        if (data.cursor === null) break;
        cursor = data.cursor;
      }
      const calendars: { id: string; name: string }[] = [];
      for (const id of portal.settings.calendarIds) {
        const cal = await context.tools.call('calendars.get', { id });
        if (cal.ok) {
          const name = (cal.data as { name?: unknown }).name;
          calendars.push({ id, name: typeof name === 'string' ? name : '' });
        }
      }
      return { bookings: bookings.map(bookingOut), calendars };
    },
  });

  const slots = recordTool({
    name: 'memberships.portal.bookings.slots',
    title: 'Free times to book in the portal',
    description:
      "A signed-in Member reads the free times of a Calendar the business shows in the portal, between two local dates (at most two weeks), in their time zone, under the Calendar's own rules. A Calendar the portal does not show is not found.",
    input: z.object({ calendarId: Id, from: BoundedLocalDate, to: BoundedLocalDate, timeZone: z.string().max(64).optional() }),
    output: z.object({ timeZone: z.string(), slots: z.array(z.object({ startsAt: Instant, endsAt: Instant, label: z.string(), seatsLeft: z.number().int().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['calendars.slots.list'],
    examples: [{ calendarId: EXAMPLE_ID, from: '2027-06-15', to: '2027-06-21' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberHere(context, db, place);
      const portal = await memberPart(db, place, 'bookings');
      if (!portal.settings.calendarIds.includes(input.calendarId)) throw notFound();
      if (Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`) > 14 * 86_400_000) throw invalid('to', 'Ask for at most two weeks of free times at once.');
      const read = await context.tools.call('calendars.slots.list', { calendarId: input.calendarId, from: input.from, to: input.to, ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }) });
      if (!read.ok) throw asMember(read.error);
      const data = read.data as { timeZone: string; slots: (SlotIn & { end: string; seatsLeft: number | null })[] };
      return { timeZone: data.timeZone, slots: data.slots.map((x) => ({ startsAt: x.start, endsAt: x.end, label: x.label, seatsLeft: x.seatsLeft })) };
    },
  });

  const create = recordTool({
    name: 'memberships.portal.bookings.create',
    title: 'Book in the portal',
    description:
      "A signed-in Member books a Calendar the business shows in the portal, for their own Contact with their stored details, under the Calendar's own rules (its slots, and its payment through the Sub-account's Payment account). A time just taken is refused with the next free times. A Calendar the portal does not show is not found.",
    input: z.object({ calendarId: Id, startsAt: Instant, timeZone: z.string().max(64).optional() }),
    output: PortalBooking,
    tables: ['records', 'bookings', 'calendar_objects'],
    actionClass: 'irreversible',
    undo: { none: 'A booking is cancelled, not undone; the Member or staff cancel it under the Calendar\'s rules.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['calendars.bookings.create', 'calendars.slots.list'],
    examples: [{ calendarId: EXAMPLE_ID, startsAt: '2027-06-15T10:00:00Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      const portal = await memberPart(db, place, 'bookings');
      if (!portal.settings.calendarIds.includes(input.calendarId)) throw notFound();
      const made = await context.tools.call('calendars.bookings.create', { calendarId: input.calendarId, contactId, start: input.startsAt, ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }) });
      if (!made.ok) {
        const e = made.error;
        if (e.code === 'invalid_input' && (e.fields ?? []).some((f) => f.path === 'start' || f.path === 'local')) {
          const free = await nextFree(context, input.calendarId, input.startsAt, input.timeZone);
          const message = `${e.message}${free.length ? ` The next free times are ${free.join(', ')}.` : ' There are no free times in the next two weeks.'}`;
          throw new ToolError({ code: 'invalid_input', message, fields: [{ path: 'startsAt', message }] });
        }
        throw asMember(e);
      }
      return bookingOut(made.data as BookingIn);
    },
  });

  const update = recordTool({
    name: 'memberships.portal.bookings.update',
    title: 'Move or cancel my appointment',
    description:
      "A signed-in Member moves one of their own appointments to a new time (startsAt) or cancels it (cancel: true), under the Calendar's own rule on changes, which a refusal quotes. Another Contact's appointment is not found.",
    input: z.object({ id: Id, startsAt: Instant.optional(), cancel: z.boolean().optional(), reason: z.string().max(1000).optional() }),
    output: PortalBooking,
    tables: ['records', 'bookings'],
    actionClass: 'compensatable',
    undo: { none: 'A moved booking is moved again; a cancelled one is booked again.' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['calendars.bookings.get', 'calendars.bookings.reschedule', 'calendars.bookings.cancel'],
    examples: [{ id: EXAMPLE_ID, startsAt: '2027-06-16T10:00:00Z' }, { id: EXAMPLE_ID, cancel: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPart(db, place, 'bookings');
      const booking = await ownBooking(context, input.id, contactId);
      if (input.cancel === true) {
        const done = await context.tools.call('calendars.bookings.cancel', { id: booking.id, ...(input.reason === undefined ? {} : { reason: input.reason }) });
        if (!done.ok) throw asMember(done.error);
        return bookingOut(done.data as BookingIn);
      }
      if (input.startsAt === undefined) return kept(context, bookingOut(booking));
      const moved = await context.tools.call('calendars.bookings.reschedule', { id: booking.id, start: input.startsAt });
      if (!moved.ok) throw asMember(moved.error);
      return bookingOut(moved.data as BookingIn);
    },
  });

  return [list, slots, create, update];
}
