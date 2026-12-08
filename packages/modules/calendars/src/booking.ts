// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MOVED_SINCE, canSee, contactMergeText, fillMergeFields, findRecords, json, linkedRecords, lockRecords, notFound, one, rows, takeAgain, takeRecords, trashedAmong, unseenIds, type Place, type RecordMerge } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { occurrencesRead, type Occurrence, type OccurrenceRead, type SeriesException, type SeriesRule } from './availability.ts';
import type { CalendarData } from './calendar.ts';
import { BOOKING_SOURCES, BookingSource, type BookingLine, type BookingLocation, type KeptBookedAs, type Money, type PaymentState, type Reminder } from './schemas.ts';

export { BOOKING_SOURCES, BookingSource };
import { DAY, MINUTE, spokenFor } from './time.ts';
import { cancelEvents, scheduleEvent } from '@mados/engine';
import { shutUntil } from '@mados/shared/local-time';
import { escapeHtml, own, sameValue } from '@mados/shared';

export const BOOKING_KIND = 'booking';

export interface BookingNotice {
  id: string;
  kind: 'moved' | 'cancelled' | 'booked' | 'follow-up';
  items: { date: string | null; start: string | null; previousStart: string | null; service?: string }[];
  whole?: boolean;
  visit?: string;
  staffOnly?: boolean;
  at: string;
  dueAt?: string;
  status: 'queued' | 'dropped';
}

const NOTICES_KEPT = 10;

export const NOTICE_FRESH_MS = 6 * 3_600_000;

export function tellsChanges(cal: CalendarData, kind: 'moved' | 'cancelled'): boolean {
  return tellsContact(cal, kind) || (cal.notifyEmails ?? []).length > 0;
}

export function tellsContact(cal: CalendarData, kind: 'moved' | 'cancelled'): boolean {
  const own = kind === 'moved' ? cal.rescheduleMessages : cal.cancellationMessages;
  return cal.confirmations.length > 0 || (own !== null && own !== undefined && own.length > 0);
}

export function withNotices(row: Pick<BookingRow, 'notices'>, added: readonly Omit<BookingNotice, 'id' | 'status' | 'at'>[], now: number): BookingNotice[] {
  const at = new Date(now).toISOString();
  return [...(row.notices ?? []), ...added.map((n) => ({ ...n, id: uuidv7(), at, status: 'queued' as const }))].slice(-NOTICES_KEPT);
}

export interface BookingRow {
  id: string;
  made_by_agent?: string | null;
  calendar_id: string;
  contact_id: string;
  status: string;
  start_at: Date;
  end_at: Date;
  time_zone: string;
  seats: number;
  guests: { name: string; email: string }[];
  user_ids: string[];
  resource_ids: string[];
  buffer_before: number;
  buffer_after: number;
  recurrence: SeriesRule | null;
  exceptions: SeriesException[];
  series_end_at: Date | null;
  hold_expires_at: Date | null;
  payment: PaymentState;
  location: BookingLocation;
  lines: BookingLine[];
  total: Money | null;
  reminders: Reminder[];
  answers: Record<string, unknown>;
  imported: boolean;
  outside_event_id: string | null;
  visit_id: string | null;
  link_id: string | null;
  public_token: string | null;
  source?: string | null;
  reschedules?: number;
  title?: string | null;
  booked_as?: KeptBookedAs | null;
  opportunity_id?: string | null;
  occurrence_facts?: boolean;
  notices?: BookingNotice[] | null;
  erased_at?: Date | null;
  created_at: Date;
  cancelled_at: Date | null;
}

export const BOOKING_COLUMNS = `id, calendar_id, contact_id, status, start_at, end_at, time_zone, seats, guests, user_ids, resource_ids, buffer_before,
  buffer_after, recurrence, exceptions, series_end_at, hold_expires_at, payment, location, lines, total, reminders, answers, imported,
  outside_event_id, visit_id, link_id, public_token, created_at, cancelled_at, made_by_agent, source, reschedules, title, occurrence_facts, notices, erased_at, booked_as`;

export const FACTS_PER_OCCURRENCE = 'occurrence_facts = (recurrence IS NOT NULL)';

const placedBy = (exceptions: string) =>
  `(SELECT coalesce(jsonb_agg(jsonb_build_array(e->'originalDate', e->'state', e->'start', e->'end') ORDER BY e->>'originalDate'), '[]'::jsonb) FROM jsonb_array_elements(${exceptions}) e WHERE e->>'state' <> 'kept')`;

export function outsideChanged(next: { status: string; start: string; end: string; recurrence: string; exceptions: string }): string {
  return `(start_at IS DISTINCT FROM ${next.start} OR end_at IS DISTINCT FROM ${next.end} OR (status = 'cancelled') <> (${next.status} = 'cancelled')
    OR recurrence IS DISTINCT FROM ${next.recurrence} OR ${placedBy('exceptions')} IS DISTINCT FROM ${placedBy(next.exceptions)})`;
}

export async function loadBookings(db: ClientBase, place: Place, ids: readonly string[]): Promise<BookingRow[]> {
  if (ids.length === 0) return [];
  return rows<BookingRow>(db, `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])`, [
    place.subAccountId,
    place.accountId,
    [...ids],
  ]);
}

export async function bookingTrashed(db: ClientBase, place: Place, id: string): Promise<boolean> {
  return (await trashedAmong(db, place, [id])).has(id);
}

export async function refuseTrashed(db: ClientBase, place: Place, id: string): Promise<void> {
  if (await bookingTrashed(db, place, id)) throw notFound();
}

export async function erasedAmong(db: ClientBase, place: Place, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const found = await rows<{ id: string }>(db, 'SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND erased_at IS NOT NULL', [
    place.subAccountId,
    place.accountId,
    [...ids],
  ]);
  return new Set(found.map((r) => r.id));
}

export async function refuseErased(db: ClientBase, place: Place, id: string): Promise<void> {
  if ((await erasedAmong(db, place, [id])).has(id)) throw notFound();
}

export async function visibleOnly(context: ToolContext, db: ClientBase, place: Place, found: readonly BookingRow[]): Promise<BookingRow[]> {
  const contacts = await findRecords(db, place, [...new Set(found.map((b) => b.contact_id))]);
  return found.filter((b) => {
    const contact = contacts.get(b.contact_id);
    return contact !== undefined && canSee(context, contact);
  });
}

export async function bookingsTaken(db: ClientBase, place: Place, id: string, visit: boolean): Promise<{ id: string; contact_id: string }[]> {
  return rows<{ id: string; contact_id: string }>(
    db,
    `SELECT v.id, v.contact_id FROM bookings b JOIN bookings v ON v.sub_account_id = b.sub_account_id AND v.account_id = b.account_id AND (v.id = b.id OR ($4::boolean AND v.visit_id = b.visit_id))
      WHERE b.sub_account_id = $1 AND b.account_id = $2 AND b.id = $3 ORDER BY v.id`,
    [place.subAccountId, place.accountId, id, visit],
  );
}

export async function takeUnderContact(db: ClientBase, place: Place, id: string, options: { visit?: boolean } = {}): Promise<void> {
  const named = () => bookingsTaken(db, place, id, options.visit === true);
  await takeAgain(db, "This booking's Contact is being merged. Send this again.", async () => {
    const before = await named();
    const bookingIds = before.map((b) => b.id);
    await takeRecords(db, place, [...before.map((b) => b.contact_id), ...bookingIds], bookingIds);
    const after = await named();
    return after.length === before.length && after.every((b, i) => b.id === before[i]?.id && b.contact_id === before[i]?.contact_id) ? null : MOVED_SINCE;
  });
}

export async function visibleBooking(context: ToolContext, db: ClientBase, place: Place, id: string, options: { lock?: boolean } = {}): Promise<{ row: BookingRow; version: number }> {
  const versions = options.lock ? await lockRecords(db, place, [id]) : null;
  const [row] = await loadBookings(db, place, [id]);
  if (!row) throw notFound();
  const [seen] = await visibleOnly(context, db, place, [row]);
  if (!seen) throw notFound();
  if (options.lock) {
    await refuseTrashed(db, place, id);
    await refuseErased(db, place, id);
  }
  const version = versions?.get(id) ?? Number((await one<{ version: string }>(db, 'SELECT version FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]))?.version ?? 1);
  return { row, version };
}

export const OPPORTUNITY_KIND = 'opportunity';
export const BOOKING_OPPORTUNITY_LABEL = { name: 'Appointment', otherName: 'Opportunity', fromKind: BOOKING_KIND, toKind: OPPORTUNITY_KIND } as const;

export async function withOpportunities<T extends BookingRow>(context: ToolContext, db: ClientBase, place: Place, found: readonly T[]): Promise<T[]> {
  const kind = context.tenant.principal.kind;
  if (found.length === 0 || kind === 'visitor' || kind === 'member') return found.map((row) => ({ ...row, opportunity_id: null }));
  const linked = await linkedRecords(db, place, found.map((r) => r.id));
  const ids = [...new Set([...linked.values()].flat().filter((o) => o.kind === OPPORTUNITY_KIND).map((o) => o.id))];
  const unseen = ids.length ? await unseenIds(context, place, ids) : new Set<string>();
  return found.map((row) => ({ ...row, opportunity_id: (linked.get(row.id) ?? []).filter((o) => o.kind === OPPORTUNITY_KIND && !unseen.has(o.id)).at(-1)?.id ?? null }));
}

export async function notesOf(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const found = await rows<{ record_id: string; note_id: string }>(
    db,
    `SELECT l.record_id, l.note_id FROM record_note_records l
     JOIN record_notes n ON n.sub_account_id = l.sub_account_id AND n.account_id = l.account_id AND n.id = l.note_id AND n.deleted_at IS NULL
     WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.record_id = ANY ($3::uuid[])
     ORDER BY n.created_at, n.id`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  for (const row of found) out.set(row.record_id, [...(out.get(row.record_id) ?? []), row.note_id]);
  return out;
}

export function sourceOf(row: Pick<BookingRow, 'source' | 'imported' | 'made_by_agent'>): BookingSource | null {
  const kept = BookingSource.safeParse(row.source);
  if (kept.success) return kept.data;
  if (row.imported) return 'import';
  if (row.made_by_agent) return 'ai-agent';
  return null;
}

const iso = (at: Date | number | null) => (at === null ? null : new Date(at).toISOString());

export function manageLink(row: Pick<BookingRow, 'id' | 'public_token'>): string {
  return row.public_token === null ? '' : `/book/manage/${row.id}/${row.public_token}`;
}

export async function visitManageLink(db: ClientBase, place: Place, row: Pick<BookingRow, 'id' | 'public_token' | 'visit_id'>): Promise<string> {
  if (row.visit_id === null || row.visit_id === row.id) return manageLink(row);
  const [first] = await rows<{ id: string; public_token: string | null }>(db, 'SELECT id, public_token FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.visit_id]);
  return manageLink(first ?? row);
}

export async function keepLink(db: ClientBase, bookingId: string): Promise<void> {
  await db.query('SELECT calendars_booking_link_lasts($1::uuid)', [bookingId]);
}

export type AppHost = (place: { accountId: string; subAccountId: string | null }) => Promise<string | null>;

export type BookingOrigin = (context: ToolContext) => Promise<string | null>;

export function bookingOrigin(appHost: AppHost | undefined): BookingOrigin {
  return async (context) => {
    const host = appHost ? await appHost({ accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId }) : null;
    return host === null || host === '' ? null : `https://${host}`;
  };
}

export function withBookingLinks(origin: string | null): (text: string) => string {
  if (origin === null) return (text) => text;
  return (text) => text.replace(/(^|[\s("'<>])(\/book\/[^\s)"'<>]+)/g, (_whole, before: string, path: string) => `${before}${origin}${path}`);
}

export function emailHtml(text: string, manageUrl?: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((block) => block.trim())
    .filter((block) => block !== '')
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
  if (!manageUrl) return paragraphs;
  const url = escapeHtml(manageUrl);
  return paragraphs.replaceAll(url, () => `<a href="${url}">${url}</a>`);
}

export function bookingOutAt(origin: string | null, row: BookingRow, noteIds: readonly string[] = []) {
  const out = bookingOut(row, noteIds);
  return origin === null || out.selfService === null ? out : { ...out, selfService: { ...out.selfService, link: `${origin}${out.selfService.link}` } };
}

const seriesOut = (id: string): { id: string; originalDate: string | null; index?: number; count?: number } => ({ id, originalDate: null });

export function bookingOut(row: BookingRow, noteIds: readonly string[] = []) {
  return {
    id: row.id,
    calendarId: row.calendar_id,
    contactId: row.contact_id,
    title: row.title ?? null,
    bookedAs: row.booked_as ? { firstName: row.booked_as.firstName, lastName: row.booked_as.lastName } : null,
    status: row.status,
    start: row.start_at.toISOString(),
    end: row.end_at.toISOString(),
    timeZone: row.time_zone,
    seats: row.seats,
    guests: row.guests,
    userIds: row.user_ids,
    resourceIds: row.resource_ids,
    series: row.recurrence ? seriesOut(row.id) : null,
    holdExpiresAt: iso(row.hold_expires_at),
    payment: row.payment,
    location: row.location,
    lines: row.lines,
    total: row.total,
    reminders: row.reminders,
    noteIds: [...noteIds],
    answers: row.answers,
    imported: row.imported,
    outsideEventId: row.outside_event_id,
    source: sourceOf(row),
    reschedules: row.reschedules ?? 0,
    opportunityId: row.opportunity_id ?? null,
    selfService: row.public_token === null ? null : { token: row.public_token, link: manageLink(row) },
    createdAt: row.created_at.toISOString(),
    cancelledAt: iso(row.cancelled_at),
  };
}

export function occurrencesOut(row: BookingRow) {
  if (!row.recurrence) return [];
  return occurrencesRead(row).map((o) => ({ originalDate: o.originalDate ?? '', state: o.state, start: iso(o.start), end: iso(o.end), status: o.status }));
}

export function occurrenceOut(out: ReturnType<typeof bookingOut>, occurrence: OccurrenceRead): ReturnType<typeof bookingOut> {
  return {
    ...out,
    status: occurrence.status,
    start: new Date(occurrence.start).toISOString(),
    end: new Date(occurrence.end).toISOString(),
    reschedules: occurrence.reschedules,
    series: { id: out.id, originalDate: occurrence.originalDate, index: occurrence.index, count: occurrence.count },
  };
}

export function bookingState(row: BookingRow): Record<string, unknown> {
  const state: Record<string, unknown> = {
    ...bookingOut(row),
    occurrences: occurrencesOut(row),
    ...(row.recurrence ? { rule: row.recurrence, exceptions: row.exceptions } : {}),
    ...(row.notices ? { notices: row.notices } : {}),
  };
  delete state['selfService'];
  delete state['opportunityId'];
  return json(state);
}

export function logBooking(context: ToolContext, before: { row: BookingRow; version: number } | null, after: { row: BookingRow; version: number }): void {
  context.activity.change({
    recordKind: BOOKING_KIND,
    recordId: after.row.id,
    before: before === null ? null : json(bookingState(before.row)),
    after: json(bookingState(after.row)),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
  bookingSaved(context, before?.row ?? null, after.row);
}

export const COUNTED_START = 'start_at';
export const countedStart = (row: Pick<BookingRow, typeof COUNTED_START>): Date => row[COUNTED_START];

export function bookingFacts(row: BookingRow): Map<string, Record<string, unknown>> {
  const shared = {
    bookedAt: row.created_at.toISOString(),
    contactId: row.contact_id,
    calendarId: row.calendar_id,
    userId: row.user_ids[0] ?? null,
    userIds: row.user_ids,
    source: sourceOf(row),
  };
  if (!row.recurrence || !row.occurrence_facts) {
    return new Map([[row.id, { bookingId: row.id, ...shared, startsAt: countedStart(row).toISOString(), status: row.status, reschedules: row.reschedules ?? 0 }]]);
  }
  return new Map(
    occurrencesRead(row).map((o) => {
      const id = `${row.id}:${o.originalDate ?? ''}`;
      return [id, { bookingId: id, seriesId: row.id, occurrenceDate: o.originalDate, ...shared, startsAt: new Date(o.start).toISOString(), status: o.status, reschedules: o.reschedules }];
    }),
  );
}

export function bookingWithdrawn(context: ToolContext, row: BookingRow): void {
  for (const data of bookingFacts(row).values()) context.activity.event({ type: 'calendars.booking.saved', schemaVersion: 1, recordKind: BOOKING_KIND, recordId: row.id, data: json({ ...data, status: null }) });
}

export function bookingSaved(context: ToolContext, before: BookingRow | null, row: BookingRow): void {
  const raise = (data: Record<string, unknown>) => context.activity.event({ type: 'calendars.booking.saved', schemaVersion: 1, recordKind: BOOKING_KIND, recordId: row.id, data: json(data) });
  const now = bookingFacts(row);
  if (!row.recurrence) {
    for (const data of now.values()) raise(data);
    return;
  }
  const was = before === null ? new Map<string, Record<string, unknown>>() : bookingFacts(before);
  for (const [id, data] of now) {
    const had = was.get(id);
    if (had === undefined || !sameValue(had, data)) raise(data);
  }
  for (const [id, data] of was) if (!now.has(id)) raise({ ...data, status: null });
}

export async function keepOccurrenceFacts(db: ClientBase, place: Place, row: BookingRow): Promise<BookingRow> {
  if (!row.recurrence || row.occurrence_facts) return row;
  await db.query(`UPDATE bookings SET ${FACTS_PER_OCCURRENCE} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, row.id]);
  return { ...row, occurrence_facts: true };
}

export async function followBookingMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = context.db as ClientBase;
  const found = await rows<{ id: string }>(db, 'SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  const ids = found.map((r) => r.id);
  if (!ids.length) return;
  const versions = await lockRecords(db, place, ids);
  const before = await loadBookings(db, place, ids);
  await db.query(`UPDATE bookings SET contact_id = $4, ${FACTS_PER_OCCURRENCE} WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])`, [place.subAccountId, place.accountId, ids, merge.keptId]);
  const bumped = await rows<{ id: string; version: string }>(db, 'UPDATE records SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) RETURNING id, version', [
    place.subAccountId,
    place.accountId,
    ids,
  ]);
  const after = new Map((await loadBookings(db, place, ids)).map((r) => [r.id, r]));
  const bumpedTo = new Map(bumped.map((b) => [b.id, Number(b.version)]));
  for (const row of before) {
    const moved = after.get(row.id);
    if (!moved) continue;
    const version = versions.get(row.id) ?? 1;
    logBooking(context, { row, version }, { row: moved, version: bumpedTo.get(row.id) ?? version + 1 });
  }
}

export function render(
  body: string,
  values: { firstName: string; at: number; timeZone: string; calendar: string; location: string; link: string; manageLink?: string; withYear: boolean; locale: string | null },
): string {
  const fields: Readonly<Record<string, string>> = {
    'booking.start': spokenFor(values.at, values.timeZone, values.withYear, values.locale),
    'booking.calendar': values.calendar,
    'booking.location': values.location,
    'booking.link': values.link,
    'booking.manageLink': values.manageLink ?? '',
  };
  const contact = { firstName: values.firstName };
  return fillMergeFields(body, (field) => own(fields, field) ?? contactMergeText(contact, field));
}

export function reminderRun(window: CalendarData['reminderWindow'], zone: string, at: number, start: number): { runs: number | null; detail: string | null } {
  const opens = window ? shutUntil(window, NO_QUIET_DATES, zone, at) : null;
  if (opens === null) return { runs: at, detail: null };
  if (opens >= start) return { runs: null, detail: `Dropped: the send window opens at ${window?.opens ?? ''} in ${zone}, after the start of the booking.` };
  return { runs: opens, detail: `Moved into the send window, which opens at ${window?.opens ?? ''} in ${zone}.` };
}

const NO_QUIET_DATES: ReadonlySet<string> = new Set();

export function remindersFor(
  cal: CalendarData,
  occurrences: readonly Occurrence[],
  zone: string,
  ctx: { firstName: string; location: string; link: string; manageLink?: string; recipientZone?: string | null; locale: string | null; now: number },
): Reminder[] {
  const out: Reminder[] = [];
  for (const o of occurrences) {
    if (o.state === 'cancelled') continue;
    for (const rule of cal.reminders) {
      const due = o.start - rule.minutesBefore * MINUTE;
      const { runs, detail } = reminderRun(cal.reminderWindow, ctx.recipientZone ?? zone, due, o.start);
      out.push({
        id: uuidv7(),
        offsetMinutes: rule.minutesBefore,
        channel: rule.channel,
        dueAt: new Date(due).toISOString(),
        runsAt: runs === null ? null : new Date(runs).toISOString(),
        status: runs === null ? 'dropped' : 'queued',
        detail,
        text: render(rule.body, { ...ctx, at: o.start, timeZone: zone, calendar: cal.name, withYear: false }),
      });
    }
  }
  return dropPassed(out, ctx.now, 'Dropped: its time had passed when the appointment was booked.');
}

export function dropPassed(reminders: readonly Reminder[], now: number, why: string): Reminder[] {
  return reminders.map((r) => (r.status === 'queued' && r.runsAt !== null && Date.parse(r.runsAt) <= now ? { ...r, status: 'dropped' as const, runsAt: null, detail: why } : r));
}

export const REMINDER_DUE = 'calendars.reminder.due';

const reminderKey = (bookingId: string, reminderId?: string) => `calendar-reminder:${bookingId}:${reminderId ?? '%'}`;

export async function keepReminderEvents(db: ClientBase, row: Pick<BookingRow, 'id' | 'status' | 'reminders'> & Partial<Pick<BookingRow, 'payment' | 'start_at'>>, now: number): Promise<void> {
  await cancelEvents(db, reminderKey(row.id));
  if (row.payment !== undefined && row.start_at !== undefined) await keepRestEvent(db, { ...row, payment: row.payment, start_at: row.start_at }, now);
  if (row.status === 'cancelled') return;
  for (const r of row.reminders) {
    if (r.status !== 'queued' || r.runsAt === null) continue;
    await scheduleEvent(db, { key: reminderKey(row.id, r.id), type: REMINDER_DUE, recordKind: BOOKING_KIND, recordId: row.id, data: {}, at: r.runsAt, now });
  }
}

export const REST_DUE = 'calendars.booking.rest-due';

async function keepRestEvent(db: ClientBase, row: Pick<BookingRow, 'id' | 'status' | 'payment' | 'start_at'>, now: number): Promise<void> {
  const key = `calendar-rest:${row.id}`;
  await cancelEvents(db, key);
  const hours = row.payment.restHoursBefore ?? null;
  if (hours === null || row.payment.restFailedAt || row.status === 'cancelled' || row.status === 'held' || (row.payment.due?.amountMicros ?? 0) <= 0 || row.payment.paid === null) return;
  await scheduleEvent(db, { key, type: REST_DUE, recordKind: BOOKING_KIND, recordId: row.id, data: {}, at: new Date(Math.max(now, row.start_at.getTime() - hours * 3_600_000)).toISOString(), now });
}

export async function saveReminders(db: ClientBase, place: Place, row: BookingRow, reminders: readonly Reminder[]): Promise<{ row: BookingRow; version: number }> {
  const written = await db.query(`UPDATE bookings SET reminders = $4::jsonb, ${FACTS_PER_OCCURRENCE} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND ($5::boolean OR erased_at IS NULL)`, [
    place.subAccountId,
    place.accountId,
    row.id,
    JSON.stringify(reminders),
    row.erased_at !== null && row.erased_at !== undefined,
  ]);
  if (written.rowCount === 0) throw notFound();
  const bumped = await one<{ version: string }>(db, 'UPDATE records SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version', [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  const [saved] = await loadBookings(db, place, [row.id]);
  if (!saved) throw notFound();
  return { row: saved, version: Number(bumped?.version ?? 1) };
}

export function removeReminders(reminders: readonly Reminder[], starts: readonly number[] | null, why: string): Reminder[] {
  return reminders.map((r) => {
    if (r.status !== 'queued' && r.status !== 'dropped') return r;
    const start = Date.parse(r.dueAt) + r.offsetMinutes * MINUTE;
    if (starts !== null && !starts.includes(start)) return r;
    return { ...r, status: 'removed' as const, runsAt: null, detail: why };
  });
}

export function seriesEnd(occurrences: readonly Occurrence[]): Date | null {
  if (occurrences.length === 0) return null;
  return new Date(occurrences.map((o) => o.end).reduce((m, v) => Math.max(m, v), -Infinity));
}

export function seriesSpan(occurrences: readonly Occurrence[], row: Pick<BookingRow, 'start_at' | 'end_at'>): Pick<BookingRow, 'start_at' | 'end_at' | 'series_end_at'> {
  const earliest = [...occurrences].sort((a, b) => a.start - b.start)[0];
  return {
    start_at: earliest ? new Date(earliest.start) : row.start_at,
    end_at: earliest ? new Date(earliest.end) : row.end_at,
    series_end_at: seriesEnd(occurrences),
  };
}

export { DAY };
