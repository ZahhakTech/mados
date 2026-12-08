// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { contactZone } from '@mados/shared/phone';
import { dbOf, kept, lockRecords, placeLocale, placeOf, recordTool } from '@mados/record-core';
import { EventJobInput, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { BOOKING_KIND, REMINDER_DUE, bookingTrashed, emailHtml, keepReminderEvents, loadBookings, takeUnderContact, visibleBooking, logBooking, reminderRun, saveReminders, withBookingLinks, type BookingOrigin } from '../booking.ts';
import type { CalendarData } from '../calendar.ts';
import type { Reminder } from '../schemas.ts';
import { Id, LocalDate } from '../schemas.ts';
import { passOn } from './common.ts';
import { KINDS, getObject } from '../store.ts';
import { MINUTE, spokenFor } from '../time.ts';
import { occurrenceOf, occurrencesBetween } from '../availability.ts';
import { CALENDARS } from './calendars.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It sends messages, which are never copied.' } as const;

const PURPOSE = 'informational:bookings';

const DUE_TOOL = 'calendars.reminders.due';

const MISSED = 'Dropped: its Sub-account was in the trash or paused when it was due to go.';

const GRACE_MS = 1_000;

interface Recipient {
  firstName: string;
  zone: string | null;
}

async function recipientNow(context: ToolContext, contactId: string): Promise<Recipient> {
  const read = await context.tools.call('contacts.get', { id: contactId });
  if (!read.ok) return { firstName: '', zone: null };
  const contact = read.data as { firstName?: string | null; timeZone?: string | null; phone?: string | null };
  return { firstName: contact.firstName ?? '', zone: contactZone(contact, context.now()) };
}

interface Template {
  id: string;
  channelAccountId: string;
  name: string;
  category: string;
  status: string;
  variables: { name: string }[];
}

async function reminderTemplate(context: ToolContext, channelAccountId: string | undefined): Promise<Template | null> {
  const read = await context.tools.call('whatsapp-templates.list', { ...(channelAccountId === undefined ? {} : { channelAccountId }), status: ['approved'] });
  if (!read.ok) return null;
  const usable = (read.data as { templates: Template[] }).templates
    .filter((t) => t.status === 'approved' && t.category !== 'marketing')
    .sort((a, b) => a.name.localeCompare(b.name));
  const named = (word: string) => usable.find((t) => t.name.toLowerCase().includes(word));
  return named('remind') ?? named('booking') ?? named('appointment') ?? usable[0] ?? null;
}

function variablesOf(template: Template, values: { firstName: string; start: string; text: string }): Record<string, string> {
  const fill = [values.firstName, values.start];
  return Object.fromEntries(template.variables.map((v, i) => [v.name, fill[i] ?? values.text]));
}

const OUTCOMES: readonly string[] = ['showed', 'no-show'];

function occurrenceAt(row: Parameters<typeof occurrencesBetween>[0], start: number): { originalDate?: string } {
  const date = occurrencesBetween(row, start, start + 1).find((o) => !o.cancelled && o.start === start)?.originalDate ?? null;
  return date === null ? {} : { originalDate: date };
}

export function reminderTools(options: { now: () => number; origin: BookingOrigin }): AnyTool[] {
  const send = recordTool({
    name: 'calendars.reminders.send',
    title: "Send an appointment's due reminders",
    description:
      "The platform's own job: when an appointment's reminder comes due, reads the appointment and its Contact again and sends each queued reminder whose time has come, as the Sub-account, through conversations.send and its checks (consent for appointment messages, the Wallet), once per reminder. The send window is checked again in the Contact's zone: a reminder that may not go yet moves to the window's next opening, or drops when that is after the start. One whose time passed while the Sub-account was in the trash or paused is dropped with why, never sent late.",
    input: EventJobInput,
    output: z.object({ bookingId: Id.nullable(), sent: z.number().int(), moved: z.number().int(), dropped: z.number().int(), skipped: z.string().nullable() }),
    tables: ['bookings', 'messages', 'message_dispatches'],
    actionClass: 'irreversible',
    undo: { none: 'A reminder sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    onEvents: [REMINDER_DUE],
    platformCalls: ['conversations.send', 'contacts.get', 'whatsapp-templates.list'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: REMINDER_DUE, recordKind: BOOKING_KIND, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const bookingId = input.recordKind === BOOKING_KIND ? input.recordId : null;
      const nothing = (skipped: string) => kept(context, { bookingId, sent: 0, moved: 0, dropped: 0, skipped });
      if (bookingId === null) return nothing('The event names no booking.');
      if ((await loadBookings(db, place, [bookingId])).length > 0) await takeUnderContact(db, place, bookingId);
      const version = (await lockRecords(db, place, [bookingId])).get(bookingId);
      const [row] = await loadBookings(db, place, [bookingId]);
      if (!row || version === undefined) return nothing('The booking is gone.');
      if (await bookingTrashed(db, place, bookingId)) return nothing('The booking is in the trash with its Contact; its reminders wait for it to come back.');
      if (row.erased_at !== null && row.erased_at !== undefined) return nothing("The booking's Contact was erased.");
      const now = options.now();
      const due = row.reminders.filter((r) => r.status === 'queued' && r.runsAt !== null && Date.parse(r.runsAt) <= now + GRACE_MS);
      const why = row.status === 'cancelled' ? 'The booking is cancelled.' : row.status === 'held' ? 'The booking is held until it is paid.' : due.length === 0 ? 'No reminder is due.' : null;
      if (why !== null) {
        await keepReminderEvents(db, row, now);
        return nothing(why);
      }
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      const who = await recipientNow(context, row.contact_id);
      const zone = who.zone ?? row.time_zone;
      let sent = 0;
      let moved = 0;
      let dropped = 0;
      const notes: string[] = [];
      const after: Reminder[] = [];
      let linked: ((text: string) => string) | undefined;
      for (const r of row.reminders) {
        if (!due.includes(r)) {
          after.push(r);
          continue;
        }
        if (input.missed === true) {
          dropped += 1;
          after.push({ ...r, status: 'dropped', runsAt: null, detail: MISSED });
          continue;
        }
        const start = Date.parse(r.dueAt) + r.offsetMinutes * MINUTE;
        if (start <= now) {
          dropped += 1;
          after.push({ ...r, status: 'dropped', runsAt: null, detail: 'Dropped: the booking had started before it could go.' });
          continue;
        }
        const run = reminderRun(cal.data.reminderWindow, zone, now, start);
        if (run.runs === null) {
          dropped += 1;
          after.push({ ...r, status: 'dropped', runsAt: null, detail: run.detail });
          continue;
        }
        if (run.runs > now + GRACE_MS) {
          moved += 1;
          after.push({ ...r, runsAt: new Date(run.runs).toISOString(), detail: run.detail });
          continue;
        }
        const text = (linked ??= withBookingLinks(await options.origin(context)))(r.text);
        const rule = cal.data.reminders.find((x) => x.minutesBefore === r.offsetMinutes && x.channel === r.channel);
        const email = r.channel === 'email';
        const template = r.channel === 'whatsapp' ? await reminderTemplate(context, rule?.channelAccountId) : null;
        const startWords = template === null ? '' : spokenFor(start, row.time_zone, false, await placeLocale(db, place));
        const accountId = template?.channelAccountId ?? rule?.channelAccountId;
        const result = await context.tools.call(
          'conversations.send',
          {
            contactId: row.contact_id,
            channel: r.channel,
            ...(accountId === undefined ? {} : { channelAccountId: accountId }),
            ...(email ? { subject: `Reminder: ${cal.data.name}`, html: emailHtml(text), system: {} } : {}),
            ...(template === null ? {} : { templateId: template.id, variables: variablesOf(template, { firstName: who.firstName, start: startWords, text }) }),
            body: text,
            purpose: PURPOSE,
            stillDue: { tool: DUE_TOOL, input: { bookingId: row.id, ...occurrenceAt(row, start), start: new Date(start).toISOString() } },
          },
          { key: `reminder-${r.id}` },
        );
        if (result.ok) {
          const message = result.data as { status?: string; statusDetail?: string | null };
          const blocked = message.status === 'blocked' || message.status === 'failed';
          if (blocked) notes.push(`${r.channel}: ${message.statusDetail ?? 'blocked'}`);
          else sent += 1;
          after.push({ ...r, status: blocked ? 'blocked' : 'sent', detail: blocked ? (message.statusDetail ?? null) : null });
        } else if (result.error.code === 'forbidden' && result.error.message.startsWith('Sent already')) {
          after.push({ ...r, status: 'sent', detail: null });
        } else if (result.error.code === 'operation_in_progress') {
          throw passOn(result.error);
        } else {
          notes.push(`${r.channel}: ${result.error.message}`);
          after.push({ ...r, status: 'blocked', detail: result.error.message });
        }
      }
      const saved = await saveReminders(db, place, row, after);
      await keepReminderEvents(db, saved.row, now);
      logBooking(context, { row, version }, saved);
      return { bookingId, sent, moved, dropped, skipped: notes.length ? notes.join(' ') : null };
    },
  });
  const due = recordTool({
    name: DUE_TOOL,
    title: 'Say whether a reminder is still due',
    description:
      "Whether a booking's reminder for the occurrence starting at `start` (a series' named by its originalDate too), sent and waiting to go (or stopped and sent again), is still due as it leaves: not when the booking was cancelled or moved, that occurrence was cancelled or moved, or it was marked showed or no-show, meanwhile, nor once it has started.",
    input: z.object({ bookingId: Id, originalDate: LocalDate.optional(), start: BoundedOffsetInstant }),
    output: z.object({ due: z.boolean(), reason: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ bookingId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c', start: '2026-01-06T10:00:00Z' }],
    handler: async (input, context) => {
      const { row } = await visibleBooking(context, dbOf(context), placeOf(context.tenant), input.bookingId);
      if (row.status === 'cancelled') return { due: false, reason: 'the booking was cancelled before it went' };
      if (await bookingTrashed(dbOf(context), placeOf(context.tenant), input.bookingId)) return { due: false, reason: 'the booking went to the trash with its Contact before it went' };
      const start = Date.parse(input.start);
      const found = input.originalDate === undefined ? occurrencesBetween(row, start, start + 1).find((o) => !o.cancelled && o.start === start) : occurrenceOf(row, input.originalDate);
      if (!found || found.cancelled || found.start !== start) return { due: false, reason: found?.cancelled === true ? 'the appointment was cancelled before it went' : 'the booking was moved before it went' };
      if (OUTCOMES.includes(found.status)) return { due: false, reason: `the appointment was marked ${found.status} before it went` };
      if (start <= context.now()) return { due: false, reason: 'the appointment had started before it went' };
      return { due: true, reason: null };
    },
  });
  return [send, due];
}
