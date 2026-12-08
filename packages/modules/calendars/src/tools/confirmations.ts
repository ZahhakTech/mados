// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { canSee, dbOf, findRecords, kept, placeLocale, placeOf, recordTool, rows, standardValues, usersByEmail, type Place } from '@mados/record-core';
import { scheduleEvent } from '@mados/engine';
import { EventJobInput, readerAs, type AnyTool, type ToolContext } from '@mados/tools';
import { hiddenAddresses } from '@mados/shared';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { occurrenceOf, occurrencesRead } from '../availability.ts';
import { BOOKING_KIND, NOTICE_FRESH_MS, bookingTrashed, emailHtml, manageLink, loadBookings, render, takeUnderContact, visibleBooking, visitManageLink, withBookingLinks, type BookingNotice, type BookingOrigin, type BookingRow } from '../booking.ts';
import { pageLink, type CalendarData, type CalendarObj, type Confirmation } from '../calendar.ts';
import { Id, LocalDate } from '../schemas.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';
import { KINDS, getObject } from '../store.ts';
import { passOn } from './common.ts';
import { CALENDARS } from './calendars.ts';
import { ruleEndless, spoken } from '../time.ts';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It sends messages, which are never copied.' } as const;

const PURPOSE = 'informational:bookings';

export const BOOKING_CREATED = 'calendars.booking.created';
export const PAYMENT_PAID = 'calendars.booking.payment-paid';
export const BOOKING_CANCELLED = 'calendars.booking.cancelled';
export const BOOKING_RESCHEDULED = 'calendars.booking.rescheduled';
export const BOOKING_STATUS_CHANGED = 'calendars.booking.status-changed';
export const FOLLOW_UP_DUE = 'calendars.follow-up.due';
export const CONFIRM_AGAIN = 'calendars.booking.confirm-again';
const PARKED_UNTIL = Date.UTC(9999, 0, 1);
const confirmWaitKey = (bookingId: string) => `calendars.confirm-waits:${bookingId}`;

const NOTICE_DUE = 'calendars.notices.due';

interface Told {
  bookingId: string;
  kind: 'booked' | 'moved' | 'cancelled';
  start?: string;
  originalDate?: string;
  dates?: string[];
  whole?: boolean;
  until?: string;
}

export async function planConfirmation(db: ClientBase, bookingId: string): Promise<void> {
  await scheduleEvent(db, { key: confirmWaitKey(bookingId), type: CONFIRM_AGAIN, recordKind: BOOKING_KIND, recordId: bookingId, data: {}, at: new Date(0), now: 0 });
}

export async function resumeConfirmations(db: ClientBase, place: Place, bookingIds: readonly string[]): Promise<void> {
  if (bookingIds.length === 0) return;
  const waiting = await rows<{ record_id: string }>(
    db,
    'SELECT record_id FROM engine.scheduled_event WHERE sub_account_id = $1 AND account_id = $2 AND key = ANY ($3::text[]) AND type = $4',
    [place.subAccountId, place.accountId, bookingIds.map(confirmWaitKey), CONFIRM_AGAIN],
  );
  for (const w of waiting) await planConfirmation(db, w.record_id);
}

async function firstNameOf(context: ToolContext, contactId: string): Promise<string> {
  const read = await context.tools.call('contacts.get', { id: contactId });
  return read.ok ? ((read.data as { firstName?: string | null }).firstName ?? '') : '';
}

async function readsEmail(context: ToolContext, userId: string, contactId: string): Promise<boolean> {
  const reader = await readerAs(context, { kind: 'user', id: userId }, 'calendars.bookings.get');
  if (reader === null || hiddenAddresses(reader.visibility.hiddenFields).email) return false;
  const contact = (await findRecords(dbOf(context), placeOf(context.tenant), [contactId])).get(contactId);
  return contact !== undefined && canSee(reader, contact);
}

async function emailOf(context: ToolContext, contactId: string): Promise<string | null> {
  const read = await context.tools.call('contacts.get', { id: contactId });
  return read.ok ? ((read.data as { email?: string | null }).email ?? null) : null;
}

function notNow(row: BookingRow | undefined): string | null {
  if (!row) return 'The booking is gone.';
  if (row.status === 'cancelled') return 'The booking is cancelled.';
  if (row.status === 'held') return 'The booking is held until it is paid; it is confirmed then.';
  return null;
}

interface Notice {
  channel: string;
  channelAccountId?: string | undefined;
  from?: string | undefined;
  subject: string;
  body: string;
  key: string;
}

type Values = Parameters<typeof render>[1];

function confirmationsOf(cal: CalendarData, values: Values): Notice[] {
  return cal.confirmations.map((c, i) => ({
    channel: c.channel,
    channelAccountId: c.channelAccountId,
    from: c.from,
    subject: render(c.subject ?? `Your appointment: ${cal.name}`, values),
    body: render(c.body, values),
    key: `confirmation-${i}`,
  }));
}

function onEachChannel(cal: CalendarData, subject: string, body: string, key: string): Notice[] {
  const out: Notice[] = [];
  const channels = new Set<string>();
  for (const c of cal.confirmations) {
    const at = `${c.channel}:${c.channelAccountId ?? ''}`;
    if (channels.has(at)) continue;
    channels.add(at);
    out.push({ channel: c.channel, channelAccountId: c.channelAccountId, from: c.from, subject, body, key: `${key}-${at}` });
  }
  return out;
}

function ownMessages(messages: readonly Confirmation[], values: Values, key: string): Notice[] {
  return messages.map((c, i) => ({ channel: c.channel, channelAccountId: c.channelAccountId, from: c.from, subject: render(c.subject ?? `Your appointment: ${values.calendar}`, values), body: render(c.body, values), key: `${key}-${i}` }));
}

const yourBooking = (firstName: string) => (firstName ? `Hi ${firstName}, your` : 'Your');

function movedNotice(cal: CalendarData, values: Values, eventId: string): Notice[] {
  if (cal.rescheduleMessages) return ownMessages(cal.rescheduleMessages, values, `moved-${eventId}`);
  const manage = values.manageLink ? ` To change the time again or cancel, use this link: ${values.manageLink}` : '';
  const body = `${yourBooking(values.firstName)} appointment for ${cal.name} has moved. It is now on ${spoken(values.at, values.timeZone, values.withYear)}.${manage}`;
  return onEachChannel(cal, `Your appointment moved: ${cal.name}`, body, `moved-${eventId}`);
}

function cancelledNotice(cal: CalendarData, row: BookingRow, firstName: string, values: Values): Notice[] {
  if (cal.cancellationMessages) return ownMessages(cal.cancellationMessages, values, 'cancellation-own');
  const body = `${yourBooking(firstName)} appointment for ${cal.name} on ${spoken(row.start_at.getTime(), row.time_zone, true)} is cancelled.`;
  return onEachChannel(cal, `Cancelled: ${cal.name}`, body, 'cancellation');
}

const LISTED = 8;

function appointmentsList(dates: readonly string[], endless: boolean): string | null {
  if (dates.length < 2) return null;
  const shown = dates.slice(0, LISTED);
  const more = dates.length - shown.length;
  const tail = endless ? '; and so on, with no end date' : more > 0 ? `; and ${more} more` : '';
  return `Your appointments: ${shown.join('; ')}${tail}.`;
}

function withSeries(notices: Notice[], row: BookingRow): Notice[] {
  if (!row.recurrence) return notices;
  const dates = occurrencesRead(row).flatMap((o) => (o.cancelled ? [] : [spoken(o.start, row.time_zone, true)]));
  const list = appointmentsList(dates, ruleEndless(row.recurrence));
  return list === null ? notices : notices.map((n) => ({ ...n, body: `${n.body}\n\n${list}` }));
}

function datesOf(n: BookingNotice, say: (item: BookingNotice['items'][number]) => string): string {
  const shown = n.items.slice(0, LISTED).map(say);
  const more = n.items.length - shown.length;
  return `${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

function changeNotice(cal: CalendarData, n: BookingNotice, values: Values, endless: boolean): Notice[] {
  const when = (at: string | null) => (at === null ? '' : spoken(Date.parse(at), values.timeZone, true));
  const manage = values.manageLink ? ` To change the time again or cancel, use this link: ${values.manageLink}` : '';
  const hello = values.firstName ? `Hi ${values.firstName}, your` : 'Your';
  if (n.kind === 'booked') {
    const listed =
      n.visit !== undefined
        ? `Your visit: ${n.items.map((i) => `${i.service ?? cal.name} at ${when(i.start)}`).join('; ')}.`
        : (appointmentsList(n.items.map((i) => when(i.start)), endless && n.whole === true) ?? '');
    return confirmationsOf(cal, values).map((m) => ({ ...m, body: listed ? `${m.body}\n\n${listed}` : m.body, key: `${m.key}-${n.id}` }));
  }
  if (n.visit !== undefined) {
    const services = n.items.map((i) => `${i.service ?? cal.name} at ${when(n.kind === 'cancelled' ? i.previousStart : i.start)}`).join('; ');
    const key = `${n.kind === 'cancelled' ? 'cancellation' : 'moved'}-${n.id}`;
    const own = n.kind === 'cancelled' ? cal.cancellationMessages : cal.rescheduleMessages;
    if (own) return ownMessages(own, values, key).map((m) => ({ ...m, body: `${m.body}\n\nYour visit: ${services}.` }));
    return n.kind === 'cancelled'
      ? onEachChannel(cal, 'Cancelled: your visit', `${hello} visit is cancelled: ${services}.`, key)
      : onEachChannel(cal, 'Your visit moved', `${hello} visit has moved. It is now: ${services}.${manage}`, key);
  }
  if (n.kind === 'cancelled') {
    if (cal.cancellationMessages) return ownMessages(cal.cancellationMessages, values, `cancellation-${n.id}`);
    const body =
      n.items.length === 0 || (endless && n.whole === true)
        ? `${hello} repeating appointment for ${cal.name} is cancelled.`
        : n.items.length === 1
          ? `${hello} appointment for ${cal.name} on ${when(n.items[0]?.previousStart ?? null)} is cancelled.`
          : `${hello} appointments for ${cal.name} on ${datesOf(n, (i) => when(i.previousStart))} are cancelled.`;
    return onEachChannel(cal, `Cancelled: ${cal.name}`, body, `cancellation-${n.id}`);
  }
  if (cal.rescheduleMessages) return ownMessages(cal.rescheduleMessages, values, `moved-${n.id}`);
  const first = n.items[0];
  const body =
    n.items.length === 1 && first
      ? `${hello} appointment for ${cal.name} has moved from ${when(first.previousStart)}. It is now on ${when(first.start)}.${manage}`
      : `${hello} appointments for ${cal.name} have moved: ${datesOf(n, (i) => `${when(i.previousStart)} is now ${when(i.start)}`)}.${manage}`;
  return onEachChannel(cal, n.items.length === 1 ? `Your appointment moved: ${cal.name}` : `Your appointments moved: ${cal.name}`, body, `moved-${n.id}`);
}

interface VisitService {
  cal: CalendarObj;
  name: string;
  at: number;
  timeZone: string;
  location: string;
}

async function visitOf(db: ClientBase, place: Place, visitId: string): Promise<VisitService[]> {
  const { rows: found } = await db.query<{ calendar_id: string; start_at: Date; time_zone: string; location: BookingRow['location'] }>(
    `SELECT calendar_id, start_at, time_zone, location FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND visit_id = $3 AND status <> 'cancelled' ORDER BY start_at, id`,
    [place.subAccountId, place.accountId, visitId],
  );
  const out: VisitService[] = [];
  for (const b of found) {
    const cal = await getObject<CalendarData>(db, place, KINDS.calendar, b.calendar_id, { trash: true });
    out.push({ cal, name: cal.data.name, at: b.start_at.getTime(), timeZone: b.time_zone, location: b.location.kind });
  }
  return out;
}

function withVisit(notices: Notice[], visit: readonly VisitService[]): Notice[] {
  if (visit.length < 2) return notices;
  const list = `Your visit: ${visit.map((v) => `${v.name} at ${spoken(v.at, v.timeZone, true)}`).join('; ')}.`;
  return notices.map((n) => ({ ...n, body: `${n.body}\n\n${list}` }));
}

const toldAlready = (refusal: string) => refusal.includes('Sent already');

function addAll(into: string[], more: readonly string[]): void {
  for (const item of more) if (!toldAlready(item)) into.push(item);
}

async function tellChanges(context: ToolContext, origin: string | null, db: ClientBase, place: Place, row: BookingRow) {
  const bookingId = row.id;
  const now = context.now();
  const fresh = (row.notices ?? []).filter((n) => n.kind !== 'follow-up' && n.status === 'queued' && Date.parse(n.at) > now - NOTICE_FRESH_MS);
  if (fresh.length === 0) return kept(context, { bookingId, sent: 0, skipped: 'Its changes were told already.' });
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
  const extra = cal.data.notifyEmails ?? [];
  const firstName = await firstNameOf(context, row.contact_id);
  let sent = 0;
  const refused: string[] = [];
  for (const n of fresh) {
    const cancelled = n.kind === 'cancelled';
    const own = cancelled ? cal.data.cancellationMessages : n.kind === 'booked' ? null : cal.data.rescheduleMessages;
    const first = n.items[0];
    const at = (cancelled ? first?.previousStart : first?.start) ?? null;
    const values: Values = {
      firstName,
      at: at === null ? row.start_at.getTime() : Date.parse(at),
      timeZone: row.time_zone,
      calendar: cal.data.name,
      location: row.location.kind,
      link: pageLink(cal.slug ?? ''),
      manageLink: await visitManageLink(db, place, row),
      withYear: true,
      locale: await placeLocale(db, place),
    };
    const what = cancelled ? 'cancelled' : n.kind === 'booked' ? 'booked' : 'moved';
    const confirms = n.staffOnly !== true && (cal.data.confirmations.length > 0 || (own !== null && own !== undefined));
    const times = n.items.flatMap((i) => {
      const t = cancelled ? i.previousStart : i.start;
      return t === null ? [] : [t];
    });
    const until = times.reduce<string | null>((m, t) => (m === null || Date.parse(t) > Date.parse(m) ? t : m), null);
    const dates = n.visit === undefined ? n.items.flatMap((i) => (i.date ? [i.date] : [])) : [];
    const says =
      n.visit === undefined && n.items.length === 1 && at !== null
        ? { start: at, ...(first?.date ? { originalDate: first.date } : {}) }
        : { ...(until === null ? {} : { until }), ...(dates.length > 0 ? { dates } : {}), ...(n.whole === true ? { whole: true } : {}) };
    const truth: Told = { bookingId, kind: cancelled ? 'cancelled' : n.kind === 'booked' ? 'booked' : 'moved', ...says };
    const told = confirms ? await sendNotices(context, origin, row.contact_id, changeNotice(cal.data, n, values, row.recurrence !== null && ruleEndless(row.recurrence)), cancelled ? undefined : values.manageLink, truth) : { sent: 0, refused: [] as string[] };
    const staff = await emailStaff(context, origin, extra, what, cal.data, values, n.id, row.location.address, row.contact_id, row.booked_as?.email ?? null);
    const guests = confirms ? await emailGuests(context, row, what, cal.data, values, n.id) : { sent: 0, refused: [] as string[] };
    sent += told.sent + staff.sent + guests.sent;
    addAll(refused, told.refused);
    addAll(refused, staff.refused);
    addAll(refused, guests.refused);
  }
  if (sent === 0) return kept(context, { bookingId, sent, skipped: refused.join(' ') || 'Its changes were told already.' });
  return { bookingId, sent, skipped: refused.length ? refused.join(' ') : null };
}

async function emailStaff(context: ToolContext, origin: string | null, to: readonly string[], what: 'booked' | 'moved' | 'cancelled', cal: CalendarData, values: Values, key: string, place: string | null, contactId: string, booked: string | null): Promise<{ sent: number; refused: string[] }> {
  if (to.length === 0) return { sent: 0, refused: [] };
  const booker = booked ?? (await emailOf(context, contactId));
  const users = booker === null ? new Map<string, string>() : await usersByEmail(dbOf(context), placeOf(context.tenant), to);
  const linked = withBookingLinks(origin);
  const who = values.firstName ? `${values.firstName}'s` : 'A';
  const words = { booked: 'New booking', moved: 'Booking moved', cancelled: 'Booking cancelled' } as const;
  const body = linked(`${who} booking for ${cal.name} ${what === 'booked' ? 'is on' : what === 'moved' ? 'is now on' : 'on'} ${spoken(values.at, values.timeZone, true)}${place ? `, at ${place}` : ''}${what === 'cancelled' ? ' is cancelled' : ''}.`);
  let sent = 0;
  const refused: string[] = [];
  for (const address of to) {
    const userId = users.get(address.trim().toLowerCase());
    const notice = booker === null || (userId !== undefined && !(await readsEmail(context, userId, contactId))) ? {} : { replyTo: booker };
    const result = await context.tools.call('email.send', { to: address, subject: `${words[what]}: ${cal.name}`, html: emailHtml(body), text: body, purpose: PURPOSE, system: {}, notice }, { key: `staff-${key}-${address}` });
    if (result.ok) sent += 1;
    else refused.push(`${address}: ${result.error.message}`);
  }
  return { sent, refused };
}

function guestHost(row: Pick<BookingRow, 'booked_as' | 'source' | 'link_id'>, stored: string): string {
  if (row.booked_as) return row.booked_as.firstName;
  const fromPage = row.source === 'booking-page' || row.source === 'embed';
  return fromPage && row.link_id === null ? '' : stored;
}

async function emailGuests(
  context: ToolContext,
  row: Pick<BookingRow, 'contact_id' | 'guests' | 'booked_as' | 'source' | 'link_id'>,
  what: 'booked' | 'moved' | 'cancelled',
  cal: CalendarData,
  values: Values,
  key: string,
): Promise<{ sent: number; refused: string[] }> {
  const contactId = row.contact_id;
  const guests = row.guests;
  if (guests.length === 0) return { sent: 0, refused: [] };
  const named = guestHost(row, values.firstName);
  const host = named ? `${named}'s` : 'an';
  const when = spoken(values.at, values.timeZone, true);
  const words = { booked: 'You are invited', moved: 'Appointment moved', cancelled: 'Cancelled' } as const;
  let sent = 0;
  const refused: string[] = [];
  const own = (await standardValues(dbOf(context), placeOf(context.tenant), 'contact', [contactId], ['email'])).get(contactId)?.['email'];
  const seen = new Set<string>(typeof own === 'string' && own.trim() !== '' ? [own.trim().toLowerCase()] : []);
  for (const guest of guests) {
    const address = guest.email.trim().toLowerCase();
    if (address === '' || seen.has(address)) continue;
    seen.add(address);
    const hello = guest.name.trim() ? `Hi ${guest.name.trim()}, you` : 'You';
    const body =
      what === 'booked'
        ? `${hello} are a guest at ${host} appointment for ${cal.name} on ${when}.`
        : what === 'moved'
          ? `${hello} are a guest at ${host} appointment for ${cal.name}, which has moved. It is now on ${when}.`
          : `${hello} were a guest at ${host} appointment for ${cal.name} on ${when}. It is cancelled.`;
    const result = await context.tools.call('email.send', { to: address, subject: `${words[what]}: ${cal.name}`, html: emailHtml(body), text: body, purpose: PURPOSE, system: {} }, { key: `guest-${key}-${address}` });
    if (result.ok) sent += 1;
    else refused.push(`${address}: ${result.error.message}`);
  }
  return { sent, refused };
}

async function sendNotices(context: ToolContext, origin: string | null, contactId: string, notices: readonly Notice[], managePath?: string, told?: Told): Promise<{ sent: number; refused: string[] }> {
  const linked = withBookingLinks(origin);
  const manageUrl = origin && managePath ? linked(managePath) : undefined;
  let sent = 0;
  const refused: string[] = [];
  for (const m of notices) {
    const body = linked(m.body);
    const email = m.channel === 'email';
    const result = await context.tools.call(
      'conversations.send',
      {
        contactId,
        channel: m.channel,
        ...(m.channelAccountId ? { channelAccountId: m.channelAccountId } : {}),
        ...(email && m.from ? { from: m.from } : {}),
        ...(email ? { subject: m.subject, html: emailHtml(body, manageUrl), system: {} } : {}),
        body,
        purpose: PURPOSE,
        ...(told === undefined ? {} : { stillDue: { tool: NOTICE_DUE, input: told } }),
      },
      { key: m.key },
    );
    if (result.ok) sent += 1;
    else if (result.error.code === 'operation_in_progress') throw passOn(result.error);
    else refused.push(`${m.channel}: ${result.error.message}`);
  }
  return { sent, refused };
}

const GRACE_MS = 1_000;

async function occurrenceFollowUps(context: ToolContext, origin: string | null, db: ClientBase, place: Place, row: BookingRow) {
  const bookingId = row.id;
  const nothing = (skipped: string) => kept(context, { bookingId, sent: 0, skipped });
  const now = context.now();
  const queued = (row.notices ?? []).filter((n) => n.kind === 'follow-up' && n.status === 'queued' && Date.parse(n.dueAt ?? '') <= now + GRACE_MS);
  const latest = queued.reduce((m, n) => Math.max(m, Date.parse(n.dueAt ?? '')), -Infinity);
  const due = queued.filter((n) => Date.parse(n.dueAt ?? '') === latest);
  const showed = due.flatMap((n) => {
    const occurrence = occurrenceOf(row, n.items[0]?.date ?? null);
    return occurrence?.status === 'showed' ? [{ n, occurrence }] : [];
  });
  if (showed.length === 0) return nothing(due.length === 0 ? 'No follow-up is due.' : 'The appointment is no longer marked showed.');
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
  const messages = cal.data.followUp?.messages ?? [];
  if (messages.length === 0) return nothing('The Calendar sends no follow-up.');
  const firstName = await firstNameOf(context, row.contact_id);
  let sent = 0;
  const refused: string[] = [];
  for (const { n, occurrence } of showed) {
    const values: Values = {
      firstName,
      at: occurrence.start,
      timeZone: row.time_zone,
      calendar: cal.data.name,
      location: row.location.kind,
      link: pageLink(cal.slug ?? ''),
      manageLink: manageLink(row),
      withYear: true,
      locale: await placeLocale(db, place),
    };
    const told = await sendNotices(context, origin, row.contact_id, ownMessages(messages, values, `follow-up-${n.id}`));
    sent += told.sent;
    addAll(refused, told.refused);
  }
  if (sent === 0) return nothing(refused.join(' ') || 'It was sent already.');
  return { bookingId, sent, skipped: refused.length ? refused.join(' ') : null };
}

export function confirmationTools(deps: { origin: BookingOrigin }): AnyTool[] {
  const send = recordTool({
    name: 'calendars.confirmations.send',
    title: "Send an appointment's confirmations",
    description:
      "The platform's own job: once an appointment is made (or a held one is paid), sends each confirmation its Calendar sets to the Contact, as the Sub-account, through conversations.send and its checks (consent for appointment messages, the Wallet), with the appointment's fields filled in its zone; emails the appointment's guests the time too, with no link to change it; each time it is moved, tells the Contact it moved and its new time, and once it is cancelled, that it is cancelled, on each of those Channels; once an undo of its cancel books it again, sends its confirmations again.",
    input: EventJobInput,
    output: z.object({ bookingId: Id.nullable(), sent: z.number().int(), skipped: z.string().nullable() }),
    tables: ['messages', 'message_dispatches'],
    actionClass: 'irreversible',
    undo: { none: 'A confirmation sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    onEvents: [BOOKING_CREATED, PAYMENT_PAID, BOOKING_CANCELLED, BOOKING_RESCHEDULED, BOOKING_STATUS_CHANGED, CONFIRM_AGAIN],
    platformCalls: ['conversations.send', 'contacts.get', 'email.send'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: BOOKING_CREATED, recordKind: BOOKING_KIND, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const bookingId = input.recordKind === BOOKING_KIND ? input.recordId : null;
      const nothing = (skipped: string) => kept(context, { bookingId, sent: 0, skipped });
      if (bookingId === null) return nothing('The event names no booking.');
      await takeUnderContact(db, place, bookingId);
      if (await bookingTrashed(db, place, bookingId)) {
        if (input.type === BOOKING_CREATED || input.type === PAYMENT_PAID || input.type === CONFIRM_AGAIN) {
          await scheduleEvent(db, { key: confirmWaitKey(bookingId), type: CONFIRM_AGAIN, recordKind: BOOKING_KIND, recordId: bookingId, data: {}, at: new Date(PARKED_UNTIL) });
        }
        return nothing('The booking is in the trash with its Contact; its confirmation waits for it to come back.');
      }
      const [row] = await loadBookings(db, place, [bookingId]);
      if ((input.type === BOOKING_CANCELLED || input.type === BOOKING_RESCHEDULED || input.type === BOOKING_STATUS_CHANGED) && row?.notices) return tellChanges(context, await deps.origin(context), db, place, row);
      if (input.type === BOOKING_STATUS_CHANGED) return nothing('A status change sends nothing.');
      const cancelled = input.type === BOOKING_CANCELLED;
      const why = cancelled ? (!row ? 'The booking is gone.' : row.status !== 'cancelled' ? 'The booking is not cancelled.' : null) : notNow(row);
      if (why !== null || !row) return nothing(why ?? 'The booking is gone.');
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      const own = cancelled ? cal.data.cancellationMessages : input.type === BOOKING_RESCHEDULED ? cal.data.rescheduleMessages : null;
      const extra = cal.data.notifyEmails ?? [];
      const booking = !cancelled && input.type !== BOOKING_RESCHEDULED;
      const sibling = booking && row.visit_id !== null && row.visit_id !== row.id;
      const visit = booking && row.visit_id === row.id ? await visitOf(db, place, row.id) : [];
      const confirmer = cal.data.confirmations.length > 0 ? undefined : visit.find((v) => v.cal.data.confirmations.length > 0);
      const words = confirmer?.cal.data ?? cal.data;
      if (words.confirmations.length === 0 && !own && extra.length === 0) return nothing(cancelled ? 'The Calendar sends no confirmation, so no cancellation notice.' : 'The Calendar sends no confirmation.');
      const firstName = await firstNameOf(context, row.contact_id);
      const values = {
        firstName,
        at: row.start_at.getTime(),
        timeZone: row.time_zone,
        calendar: cal.data.name,
        location: row.location.kind,
        link: pageLink(cal.slug ?? ''),
        manageLink: manageLink(row),
        withYear: true,
        locale: await placeLocale(db, place),
      };
      const confirmed = confirmer === undefined ? values : { ...values, at: confirmer.at, timeZone: confirmer.timeZone, calendar: confirmer.name, location: confirmer.location, link: pageLink(confirmer.cal.slug ?? '') };
      const notices = cancelled
        ? cancelledNotice(cal.data, row, firstName, values)
        : input.type === BOOKING_RESCHEDULED
          ? movedNotice(cal.data, values, input.eventId)
          : row.visit_id === row.id
            ? withVisit(confirmationsOf(words, confirmed), visit)
            : withSeries(confirmationsOf(cal.data, values), row);
      const origin = await deps.origin(context);
      const truth: Told = { bookingId, kind: cancelled ? 'cancelled' : input.type === BOOKING_RESCHEDULED ? 'moved' : 'booked', ...(row.recurrence === null && row.visit_id === null ? { start: row.start_at.toISOString() } : {}) };
      const told = sibling || (words.confirmations.length === 0 && !own) ? { sent: 0, refused: [] as string[] } : await sendNotices(context, origin, row.contact_id, notices, cancelled ? undefined : values.manageLink, truth);
      const staff = await emailStaff(context, origin, extra, cancelled ? 'cancelled' : input.type === BOOKING_RESCHEDULED ? 'moved' : 'booked', cal.data, values, `${input.type === BOOKING_RESCHEDULED ? input.eventId : input.type === PAYMENT_PAID || input.type === CONFIRM_AGAIN ? BOOKING_CREATED : input.type}`, row.location.address, row.contact_id, row.booked_as?.email ?? null);
      const what = cancelled ? 'cancelled' : input.type === BOOKING_RESCHEDULED ? 'moved' : 'booked';
      const guests = sibling || (words.confirmations.length === 0 && !own) ? { sent: 0, refused: [] as string[] } : await emailGuests(context, row, what, cal.data, values, input.type === BOOKING_RESCHEDULED ? input.eventId : what);
      const sent = told.sent + staff.sent + guests.sent;
      const refused = [...told.refused, ...staff.refused, ...guests.refused];
      if (sent === 0) return nothing(refused.join(' ') || 'Nothing was sent.');
      return { bookingId, sent, skipped: refused.length ? refused.join(' ') : null };
    },
  });

  const followUp = recordTool({
    name: 'calendars.follow-ups.send',
    title: "Send an appointment's follow-up",
    description:
      "The platform's own job: some minutes after staff mark an appointment showed (its Calendar's followUp), sends each follow-up message to the Contact, as the Sub-account, through conversations.send and its checks, once per appointment; nothing goes for an appointment that is no longer marked showed (moved back, cancelled, a no-show).",
    input: EventJobInput,
    output: z.object({ bookingId: Id.nullable(), sent: z.number().int(), skipped: z.string().nullable() }),
    tables: ['messages', 'message_dispatches'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    onEvents: [FOLLOW_UP_DUE],
    platformCalls: ['conversations.send', 'contacts.get'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: FOLLOW_UP_DUE, recordKind: BOOKING_KIND, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const bookingId = input.recordKind === BOOKING_KIND ? input.recordId : null;
      const nothing = (skipped: string) => kept(context, { bookingId, sent: 0, skipped });
      if (bookingId === null) return nothing('The event names no booking.');
      if (input.missed === true) return nothing('The follow-up came due while the Sub-account was paused, so it was not sent late.');
      if (await bookingTrashed(db, place, bookingId)) return nothing('The booking is in the trash with its Contact.');
      if ((await loadBookings(db, place, [bookingId])).length > 0) await takeUnderContact(db, place, bookingId);
      const [row] = await loadBookings(db, place, [bookingId]);
      if (!row) return nothing('The booking is gone.');
      if (row.recurrence) return occurrenceFollowUps(context, await deps.origin(context), db, place, row);
      if (row.status !== 'showed') return nothing('The booking is no longer marked showed.');
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      const messages = cal.data.followUp?.messages ?? [];
      if (messages.length === 0) return nothing('The Calendar sends no follow-up.');
      const values = {
        firstName: await firstNameOf(context, row.contact_id),
        at: row.start_at.getTime(),
        timeZone: row.time_zone,
        calendar: cal.data.name,
        location: row.location.kind,
        link: pageLink(cal.slug ?? ''),
        manageLink: await visitManageLink(db, place, row),
        withYear: true,
        locale: await placeLocale(db, place),
      };
      const { sent, refused } = await sendNotices(context, await deps.origin(context), row.contact_id, ownMessages(messages, values, 'follow-up'));
      if (sent === 0) return nothing(refused.join(' ') || 'Nothing was sent.');
      return { bookingId, sent, skipped: refused.length ? refused.join(' ') : null };
    },
  });
  const noticeDue = recordTool({
    name: NOTICE_DUE,
    title: "Say whether an appointment's notice is still true",
    description:
      "Whether a booking's confirmation, move or cancel notice to its Contact, waiting to go or stopped and sent again, still tells the truth as it leaves: not once the appointment was cancelled, moved again or booked again since (a notice of several dates of a series, once none of them is still cancelled; of a whole series, once it is booked again), went to the trash with its Contact, or its time (the last it names) has passed.",
    input: z.object({
      bookingId: Id,
      kind: z.enum(['booked', 'moved', 'cancelled']),
      start: BoundedOffsetInstant.optional(),
      originalDate: LocalDate.optional(),
      dates: z.array(LocalDate).max(500).optional(),
      whole: z.boolean().optional(),
      until: BoundedOffsetInstant.optional(),
    }),
    output: z.object({ due: z.boolean(), reason: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ bookingId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c', kind: 'moved', start: '2026-01-06T10:00:00Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row } = await visibleBooking(context, db, place, input.bookingId);
      if (await bookingTrashed(db, place, input.bookingId)) return { due: false, reason: 'the appointment went to the trash with its Contact since it was written' };
      const gone = (date: string) => {
        const o = occurrenceOf(row, date);
        return o === null || o.cancelled;
      };
      const occurrence = input.originalDate === undefined ? undefined : occurrenceOf(row, input.originalDate);
      const cancelled = row.status === 'cancelled' || (input.originalDate !== undefined && gone(input.originalDate));
      const named = input.start === undefined ? null : Date.parse(input.start);
      const at = named ?? (input.until !== undefined ? Date.parse(input.until) : row.recurrence === null ? row.start_at.getTime() : (row.series_end_at?.getTime() ?? null));
      if (input.kind === 'cancelled') {
        const still =
          row.status === 'cancelled' ||
          (input.whole !== true && (input.originalDate !== undefined ? cancelled : input.dates !== undefined && input.dates.length > 0 ? input.dates.some(gone) : row.recurrence !== null));
        if (!still) return { due: false, reason: 'the appointment was booked again since it was written' };
      } else {
        if (cancelled) return { due: false, reason: 'the appointment was cancelled since it was written' };
        const now = occurrence !== undefined && occurrence !== null ? occurrence.start : row.recurrence === null ? row.start_at.getTime() : null;
        if (named !== null && now !== null && now !== named) return { due: false, reason: 'the appointment was moved again since it was written' };
      }
      if (at !== null && at <= context.now()) return { due: false, reason: "the appointment's time has passed" };
      return { due: true, reason: null };
    },
  });
  return [send, followUp, noticeDue];
}
