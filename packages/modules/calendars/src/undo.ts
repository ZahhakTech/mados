// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, isStateSnapshot, lockRecords, one, rows, trashedAmong, type Place, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { fits, occurrencesOf, occurrencesRead, type Occurrence, type SeriesException, type SeriesRule } from './availability.ts';
import { BOOKING_KIND, bookingSaved, dropPassed, erasedAmong, keepLink, keepOccurrenceFacts, keepReminderEvents, loadBookings, outsideChanged, seriesSpan, tellsChanges, tellsContact, withNotices, type BookingNotice, type BookingRow } from './booking.ts';
import type { CalendarData, CalendarObj } from './calendar.ts';
import type { Reminder } from './schemas.ts';
import { KINDS, getObject, lockKeys, sameValue } from './store.ts';
import { spoken } from './time.ts';
import { unparkWhen } from './sync.ts';
import { byHandFor, cancelledEvent, forService, movedEvent, refundDue, refuseDoubleBooking, refused, setting_ } from './tools/bookings.ts';
import { recheckClashesElsewhere } from './tools/elsewhere.ts';

interface Logged {
  status?: string;
  answers?: Record<string, unknown>;
  cancelledAt?: string | null;
  contactId?: string;
  title?: string | null;
  start?: string;
  end?: string;
  timeZone?: string;
  holdExpiresAt?: string | null;
  reminders?: Reminder[];
  reschedules?: number;
  rule?: SeriesRule | null;
  exceptions?: SeriesException[];
}

const PATH = 'entryId';
const ERASED_UNDO = "This booking's Contact was erased, so it changes no more. Nothing was undone.";

async function restoreOne(db: ClientBase, place: Place, id: string, state: unknown): Promise<number> {
  const s = (state ?? {}) as Logged;
  const time = (at: string | null | undefined) => (typeof at === 'string' ? new Date(at) : null);
  const changed = outsideChanged({
    status: 'coalesce($4, status)',
    start: 'coalesce($12::timestamptz, start_at)',
    end: 'coalesce($13::timestamptz, end_at)',
    recurrence: 'CASE WHEN $15::boolean THEN $16::jsonb ELSE recurrence END',
    exceptions: 'CASE WHEN $10::boolean AND recurrence IS NOT NULL THEN $11::jsonb ELSE exceptions END',
  });
  const written = await db.query(
    `UPDATE bookings SET status = coalesce($4, status), answers = coalesce($5::jsonb, answers), cancelled_at = $6, contact_id = coalesce($7, contact_id),
       title = CASE WHEN $8::boolean THEN $9 ELSE title END,
       exceptions = CASE WHEN $10::boolean AND recurrence IS NOT NULL THEN $11::jsonb ELSE exceptions END,
       start_at = coalesce($12::timestamptz, start_at), end_at = coalesce($13::timestamptz, end_at), time_zone = coalesce($14, time_zone),
       recurrence = CASE WHEN $15::boolean THEN $16::jsonb ELSE recurrence END,
       hold_expires_at = CASE WHEN $17::boolean THEN $18::timestamptz ELSE hold_expires_at END,
       reminders = coalesce($19::jsonb, reminders), reschedules = coalesce($20, reschedules),
       synced_at = CASE WHEN ${changed} THEN NULL ELSE synced_at END,
       sync_attempts = CASE WHEN ${changed} THEN 0 ELSE sync_attempts END,
       -- Parked for a broken connection: taken again now it changed, and parked again if that still waits.
       ${unparkWhen(changed)}
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND erased_at IS NULL`,
    [
      place.subAccountId,
      place.accountId,
      id,
      s.status ?? null,
      s.answers === undefined ? null : JSON.stringify(s.answers),
      s.cancelledAt ?? null,
      s.contactId ?? null,
      'title' in s,
      s.title ?? null,
      Array.isArray(s.exceptions),
      JSON.stringify(Array.isArray(s.exceptions) ? s.exceptions : []),
      time(s.start),
      time(s.end),
      s.timeZone ?? null,
      s.rule !== undefined && s.rule !== null,
      s.rule ? JSON.stringify(s.rule) : null,
      'holdExpiresAt' in s,
      time(s.holdExpiresAt),
      Array.isArray(s.reminders) ? JSON.stringify(s.reminders) : null,
      typeof s.reschedules === 'number' ? s.reschedules : null,
    ],
  );
  if (written.rowCount === 0) throw invalid(PATH, ERASED_UNDO);
  const [row] = await loadBookings(db, place, [id]);
  if (row?.recurrence) {
    const span = seriesSpan(occurrencesOf(row), row);
    await db.query('UPDATE bookings SET start_at = $4, end_at = $5, series_end_at = $6 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      id,
      span.start_at,
      span.end_at,
      span.series_end_at,
    ]);
  }
  if (row && row.public_token !== null) await keepLink(db, id);
  const bumped = await one<{ version: string }>(db, 'UPDATE records SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version', [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return Number(bumped?.version ?? 0);
}

function heldBefore(row: BookingRow, s: Logged): BookingRow {
  return {
    ...row,
    status: typeof s.status === 'string' ? s.status : row.status,
    contact_id: typeof s.contactId === 'string' ? s.contactId : row.contact_id,
    start_at: typeof s.start === 'string' ? new Date(s.start) : row.start_at,
    end_at: typeof s.end === 'string' ? new Date(s.end) : row.end_at,
    time_zone: typeof s.timeZone === 'string' ? s.timeZone : row.time_zone,
    recurrence: s.rule !== undefined && s.rule !== null ? s.rule : row.recurrence,
    exceptions: Array.isArray(s.exceptions) ? s.exceptions : row.exceptions,
    reschedules: typeof s.reschedules === 'number' ? s.reschedules : (row.reschedules ?? 0),
  };
}

interface PutBack {
  row: BookingRow;
  before: BookingRow;
  moved: { date: string | null; start: number; end: number; previousStart: number }[];
  back: Occurrence[];
  gone: Occurrence[];
  taken: Occurrence[];
}

const keyOf = (o: Occurrence): string => o.originalDate ?? '';

const liveOf = (row: BookingRow): Occurrence[] => (row.status === 'cancelled' ? [] : occurrencesOf(row).filter((o) => o.state !== 'cancelled'));

function putBackOf(row: BookingRow, before: BookingRow, now: number): PutBack {
  const had = new Map(liveOf(before).map((o) => [keyOf(o), o]));
  const has = new Map(liveOf(row).map((o) => [keyOf(o), o]));
  const ahead = (o: Occurrence) => row.recurrence === null || o.end > now;
  const moved: PutBack['moved'] = [];
  const back: Occurrence[] = [];
  for (const [key, o] of has) {
    const w = had.get(key);
    if (w === undefined) back.push(o);
    else if (w.start !== o.start || w.end !== o.end) moved.push({ date: o.originalDate, start: o.start, end: o.end, previousStart: w.start });
  }
  const gone = [...had].filter(([key]) => !has.has(key)).map(([, o]) => o);
  const taken = [...back, ...moved.map((m) => has.get(m.date ?? '')).filter((o): o is Occurrence => o !== undefined)].filter((o) => o.end > now);
  return { row, before, moved: moved.filter((m) => ahead({ originalDate: m.date, state: 'booked', start: m.start, end: m.end })), back: back.filter(ahead), gone: gone.filter(ahead), taken };
}

function clash(o: Occurrence, zone: string, why: string): ToolError {
  return invalid(PATH, `It cannot go back to ${spoken(o.start, zone, true)}: ${why} Nothing was undone.`);
}

async function checkTaken(context: ToolContext, db: ClientBase, place: Place, p: PutBack, cal: CalendarObj, except: readonly string[], now: number): Promise<void> {
  const { row } = p;
  if (row.status === 'held' && row.hold_expires_at !== null && row.hold_expires_at.getTime() <= now) {
    throw invalid(PATH, 'Its hold until payment ran out since, so it cannot come back held: book it again. Nothing was undone.');
  }
  const from = p.taken.reduce((m, o) => Math.min(m, o.start), Infinity);
  const to = p.taken.reduce((m, o) => Math.max(m, o.end), -Infinity);
  const setting = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, from, to, now, except));
  const team = { userIds: row.user_ids, resourceIds: row.resource_ids };
  const live = liveOf(row);
  for (const o of p.taken) {
    const fit = fits(setting, team, o.start, o.end, row.seats);
    if (!fit.ok) throw clash(o, row.time_zone, refused(setting, fit, o.start, o.end, PATH).body.message);
    if (live.some((other) => keyOf(other) !== keyOf(o) && other.start < o.end && o.start < other.end)) throw clash(o, row.time_zone, 'Another occurrence of this series is then.');
  }
  try {
    await refuseDoubleBooking(context, db, place, cal.id, row.contact_id, p.taken, except, PATH);
  } catch (error) {
    const first = p.taken[0];
    throw error instanceof ToolError && first !== undefined ? clash(first, row.time_zone, error.body.message) : error;
  }
}

type Draft = Omit<BookingNotice, 'id' | 'status' | 'at'>;
type Kind = 'moved' | 'booked' | 'cancelled';
const iso = (at: number) => new Date(at).toISOString();

function tells(cal: CalendarData, kind: Kind): { any: boolean; contact: boolean } {
  if (kind === 'booked') return { any: cal.confirmations.length > 0 || (cal.notifyEmails ?? []).length > 0, contact: cal.confirmations.length > 0 };
  return { any: tellsChanges(cal, kind), contact: tellsContact(cal, kind) };
}

function changeOf(p: PutBack): { kind: Kind; items: Draft['items']; whole: boolean } | null {
  const wholeBack = p.before.status === 'cancelled' && p.row.status !== 'cancelled';
  const wholeGone = p.before.status !== 'cancelled' && p.row.status === 'cancelled';
  const series = p.row.recurrence !== null;
  if (wholeGone || p.gone.length > 0) return { kind: 'cancelled', items: p.gone.map((o) => ({ date: o.originalDate, start: null, previousStart: iso(o.start) })), whole: series && wholeGone };
  if ((wholeBack || p.back.length > 0) && p.row.status === 'held') return null;
  if (wholeBack || p.back.length > 0) return { kind: 'booked', items: p.back.map((o) => ({ date: o.originalDate, start: iso(o.start), previousStart: null })), whole: series && wholeBack };
  if (p.moved.length > 0) return { kind: 'moved', items: p.moved.map((m) => ({ date: m.date, start: iso(m.start), previousStart: iso(m.previousStart) })), whole: false };
  return null;
}

function noticesOf(puts: readonly PutBack[], cals: ReadonlyMap<string, CalendarObj>): Map<string, Draft[]> {
  const out = new Map<string, Draft[]>();
  const changes = new Map(puts.map((p) => [p.row.id, changeOf(p)]));
  const visits = new Map<string, PutBack[]>();
  for (const p of puts) {
    if (p.row.visit_id !== null && p.row.recurrence === null && changes.get(p.row.id)) visits.set(p.row.visit_id, [...(visits.get(p.row.visit_id) ?? []), p]);
  }
  for (const p of puts) {
    const change = changes.get(p.row.id);
    const cal = cals.get(p.row.calendar_id);
    if (!change || !cal) continue;
    const group = p.row.visit_id === null ? undefined : visits.get(p.row.visit_id);
    const kinds = new Set((group ?? []).map((g) => changes.get(g.row.id)?.kind));
    if (group !== undefined && group.length > 1 && kinds.size === 1) {
      const items = group.flatMap((g) => (changes.get(g.row.id)?.items ?? []).map((i) => ({ ...i, service: cals.get(g.row.calendar_id)?.data.name ?? '' })));
      const teller = group.find((g) => {
        const c = cals.get(g.row.calendar_id);
        return c !== undefined && tells(c.data, change.kind).contact;
      });
      const own = change.items.map((i) => ({ ...i, service: cal.data.name }));
      out.set(p.row.id, p === teller ? [{ kind: change.kind, items, visit: p.row.visit_id ?? p.row.id }] : tells(cal.data, change.kind).any ? [{ kind: change.kind, items: own, staffOnly: true }] : []);
      continue;
    }
    if (!tells(cal.data, change.kind).any) continue;
    out.set(p.row.id, [{ kind: change.kind, items: change.items, ...(change.whole ? { whole: true } : {}) }]);
  }
  return out;
}

function statusChanged(context: ToolContext, row: BookingRow, data: { from: string; to: string; occurrenceDate: string | null; start: number; attentionResolved?: string }): void {
  context.activity.event({
    type: 'calendars.booking.status-changed',
    schemaVersion: 1,
    recordKind: BOOKING_KIND,
    recordId: row.id,
    data: {
      bookingId: row.id,
      calendarId: row.calendar_id,
      contactId: row.contact_id,
      from: data.from,
      to: data.to,
      status: data.to,
      occurrenceDate: data.occurrenceDate,
      start: new Date(data.start).toISOString(),
      ...(data.attentionResolved === undefined ? {} : { attentionResolved: data.attentionResolved }),
    },
  });
}

function eventsOf(context: ToolContext, p: PutBack, cal: CalendarData): void {
  const { row, before } = p;
  if (before.status !== 'cancelled' && row.status === 'cancelled') {
    cancelledEvent(context, before, cal, { date: null, start: before.start_at.getTime() }, null, null, 1);
    const hours = cal.payment?.refundFullHoursBefore;
    const paid = row.payment.status === 'paid' || row.payment.status === 'part-paid';
    if (paid && row.payment.paymentIds.length > 0 && hours !== null && hours !== undefined && row.start_at.getTime() - context.now() >= hours * 3_600_000) refundDue(context, row, cal, { by: 'contact', hours });
    return;
  }
  p.gone.forEach((o, i) => cancelledEvent(context, before, cal, { date: o.originalDate, start: o.start }, null, null, i === 0 ? p.gone.length : 0));
  if (before.status === 'cancelled' && row.status !== 'cancelled') {
    const paid = row.payment.status === 'paid' || row.payment.status === 'part-paid';
    statusChanged(context, row, { from: 'cancelled', to: row.status, occurrenceDate: null, start: row.start_at.getTime(), ...(paid ? { attentionResolved: `booking-refund-due:${row.id}` } : {}) });
  } else {
    const statuses = new Map(occurrencesRead(row).map((o) => [keyOf(o), o.status]));
    for (const o of p.back) statusChanged(context, row, { from: 'cancelled', to: statuses.get(keyOf(o)) ?? 'booked', occurrenceDate: o.originalDate, start: o.start });
  }
  p.moved.forEach((m, i) => movedEvent(context, before, row, cal, m, null, i === 0 ? p.moved.length : 0));
}

async function refuseSplitVisit(db: ClientBase, place: Place, puts: readonly PutBack[], was: ReadonlyMap<string, unknown>, cals: ReadonlyMap<string, CalendarObj>): Promise<void> {
  const back = new Set(puts.map((p) => p.row.id));
  const visits = new Set<string>();
  for (const p of puts) {
    if (p.row.visit_id === null || visits.has(p.row.visit_id)) continue;
    visits.add(p.row.visit_id);
    const entry = await one<{ entry_id: string }>(
      db,
      `SELECT entry_id::text FROM activity_log_lines WHERE account_id = $1 AND sub_account_id = $2 AND record_kind = $3 AND record_id = $4 AND after = $5::jsonb
        ORDER BY version_after DESC, line DESC LIMIT 1`,
      [place.accountId, place.subAccountId, BOOKING_KIND, p.row.id, JSON.stringify(was.get(p.row.id) ?? null)],
    );
    if (!entry) continue;
    const changed = await rows<{ id: string; calendar_id: string }>(
      db,
      `SELECT DISTINCT b.id::text, b.calendar_id::text FROM activity_log_lines l
         JOIN bookings b ON b.sub_account_id = l.sub_account_id AND b.account_id = l.account_id AND b.id::text = l.record_id::text
        WHERE l.account_id = $1 AND l.sub_account_id = $2 AND l.entry_id = $3 AND l.record_kind = $4 AND b.visit_id = $5`,
      [place.accountId, place.subAccountId, entry.entry_id, BOOKING_KIND, p.row.visit_id],
    );
    const left = changed.find((b) => !back.has(b.id));
    if (left !== undefined) {
      const name = cals.get(left.calendar_id)?.data.name ?? (await getObject<CalendarData>(db, place, KINDS.calendar, left.calendar_id, { trash: true })).data.name;
      throw invalid(PATH, `Nothing could be undone: ${name} was edited since, and a visit goes back whole or not at all.`);
    }
  }
}

async function refuseRefunded(context: ToolContext, p: PutBack): Promise<void> {
  const { row } = p;
  if (!(p.before.status === 'cancelled' && row.status !== 'cancelled')) return;
  let refunded = row.payment.status === 'refunded' || (row.payment.refunded?.amountMicros ?? 0) > 0;
  for (const id of row.payment.paymentIds) {
    if (refunded) break;
    const read = await context.tools.call('payments.payments.get', { id });
    if (!read.ok) continue;
    const payment = read.data as { refunded?: { amountMicros?: number }; refunding?: { amountMicros?: number } };
    refunded = (payment.refunded?.amountMicros ?? 0) > 0 || (payment.refunding?.amountMicros ?? 0) > 0;
  }
  if (refunded) throw invalid(PATH, 'It cannot come back: its payment was refunded. Book it again.');
}

export const bookingUndoTarget: RecordUndoTarget = {
  includes: ['payments.payments.get'],
  async lockVersion(db, place, id) {
    return (await lockRecords(db, place, [id])).get(id) ?? null;
  },
  async lockVersions(db, place, ids) {
    return lockRecords(db, place, ids);
  },
  async restore(db, place, id, state) {
    return { version: await restoreOne(db, place, id, state) };
  },
  async restoreMany(db, place, items) {
    const out = new Map<string, number>();
    for (const item of items) out.set(item.recordId, await restoreOne(db, place, item.recordId, item.state));
    return out;
  },
  async afterUndo(context, place, items) {
    const db = context.db as ClientBase;
    const now = context.now();
    const was = new Map(items.map((i) => [i.recordId, (i.was ?? {}) as Logged]));
    const found = (await loadBookings(db, place, [...was.keys()])).sort((a, b) => a.start_at.getTime() - b.start_at.getTime() || a.id.localeCompare(b.id));
    const own = items.filter((i) => !isStateSnapshot(i.was)).map((i) => i.recordId);
    if ((await trashedAmong(db, place, own)).size > 0) throw invalid(PATH, 'This booking is in the trash with its Contact: restore the Contact first, then undo this. Nothing was undone.');
    if ((await erasedAmong(db, place, own)).size > 0) throw invalid(PATH, ERASED_UNDO);
    const puts = found.map((row) => putBackOf(row, heldBefore(row, was.get(row.id) ?? {}), now));
    const cals = new Map<string, CalendarObj>();
    for (const p of puts) if (!cals.has(p.row.calendar_id)) cals.set(p.row.calendar_id, await getObject<CalendarData>(db, place, KINDS.calendar, p.row.calendar_id, { trash: true }));
    await refuseSplitVisit(db, place, puts, new Map(items.map((i) => [i.recordId, i.was])), cals);
    for (const p of puts) await refuseRefunded(context, p);
    const taking = puts.filter((p) => p.taken.length > 0);
    if (taking.length > 0) {
      await lockKeys(db, taking.flatMap((p) => [p.row.calendar_id, ...p.row.user_ids, ...p.row.resource_ids]));
      const except = puts.map((p) => p.row.id);
      const visit = (p: PutBack) => p.row.visit_id !== null && puts.filter((q) => q.row.visit_id === p.row.visit_id).length > 1;
      for (const p of taking) {
        const cal = cals.get(p.row.calendar_id);
        if (!cal) continue;
        try {
          await checkTaken(context, db, place, p, cal, except, now);
        } catch (error) {
          throw error instanceof ToolError && visit(p) ? forService(cal.data.name, error) : error;
        }
      }
    }
    const notices = noticesOf(puts, cals);
    for (const p of puts) {
      const cal = cals.get(p.row.calendar_id);
      const drafts = notices.get(p.row.id) ?? [];
      if (drafts.length > 0) {
        await db.query('UPDATE bookings SET notices = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, p.row.id, JSON.stringify(withNotices(p.row, drafts, now))]);
      }
      const reminders = dropPassed(p.row.reminders, now, 'Dropped: its time had passed when the appointment was put back.');
      if (!sameValue(reminders, p.row.reminders)) {
        await db.query('UPDATE bookings SET reminders = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, p.row.id, JSON.stringify(reminders)]);
      }
      await keepReminderEvents(db, { ...p.row, reminders }, now);
      if (cal) eventsOf(context, p, cal.data);
      if (p.moved.length > 0 || p.gone.length > 0 || (p.before.status !== 'cancelled' && p.row.status === 'cancelled')) await recheckClashesElsewhere(context, db, place, p.before, now);
      bookingSaved(context, p.before, await keepOccurrenceFacts(db, place, p.row));
    }
  },
};
