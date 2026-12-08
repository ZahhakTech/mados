// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { dbOf, isStateSnapshot, kept, placeOf, recordTool, rows, trashedAmong, type Place, type TrashMove, type UndoLine } from '@mados/record-core';
import { cancelEvents, scheduleEvent } from '@mados/engine';
import { EventJobInput, fixPage, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { NOT_TRASHED, fits, occurrencesRead, settingFor } from '../availability.ts';
import { BOOKING_COLUMNS, BOOKING_KIND, bookingSaved, bookingWithdrawn, dropPassed, keepReminderEvents, loadBookings, type BookingRow } from '../booking.ts';
import type { CalendarData } from '../calendar.ts';
import { PARKED, unparkWhen, type OutsideProviders } from '../sync.ts';
import { Id } from '../schemas.ts';
import { KINDS, getObject, listObjects, sameValue } from '../store.ts';
import { spoken } from '../time.ts';
import { refused } from './bookings.ts';
import { CALENDARS } from './calendars.ts';
import { resumeConfirmations } from './confirmations.ts';
import { readElsewhereAfterRestore, recheckClashesElsewhere } from './elsewhere.ts';

const CONTACT = 'contact';
export const CONTACT_TRASH_MOVED = 'calendars.contact.trash-moved';

const DAY = 86_400_000;

const RESTORED_KEY = 'bookings-clash-restored';
const RESTORED_FOUND = 'calendars.bookings.clashes-restored';
const RESTORED_GONE = 'calendars.bookings.clashes-restored.cleared';
const RESTORED_STATE_KEY = 'calendars.restored-clashes';
const RESTORED_TIMER_KEY = 'calendars.restored-clashes-timer';
const RESTORED_RECHECK_DUE = 'calendars.bookings.clashes-restored.recheck-due';
const PARKED_UNTIL = Date.UTC(9999, 0, 1);
const MOST_NAMED = 20;

async function inOwnPlace(db: ClientBase, place: Place): Promise<boolean> {
  const [here] = await rows<{ here: boolean }>(db, 'SELECT tenancy.sub_account_id() IS NOT DISTINCT FROM $1::uuid AS here', [place.subAccountId]);
  return here?.here === true;
}

async function planFollow(db: ClientBase, place: Place, contactIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(contactIds)];
  if (ids.length === 0) return;
  if (!(await inOwnPlace(db, place))) return;
  for (const id of ids) {
    await scheduleEvent(db, { key: `calendars.contact-trash:${id}`, type: CONTACT_TRASH_MOVED, recordKind: CONTACT, recordId: id, data: {}, at: new Date(0), now: 0 });
  }
}

export async function bookingsFollowingContacts(db: ClientBase, place: Place, moved: readonly TrashMove[]): Promise<{ id: string; deletedAt: string | null }[]> {
  const contacts = moved.filter((m) => m.kind === CONTACT);
  if (contacts.length === 0) return [];
  const out: { id: string; deletedAt: string | null }[] = [];
  const touched: string[] = [];
  const trashed = contacts.filter((m) => m.was === null && m.deletedAt !== null);
  if (trashed.length) {
    const found = await rows<{ id: string; contact_id: string; at: string } & Pick<BookingRow, 'status' | 'location' | 'user_ids'>>(
      db,
      `SELECT b.id, b.contact_id, x.at, b.status, b.location, b.user_ids FROM bookings b
         JOIN records r ON r.sub_account_id = b.sub_account_id AND r.account_id = b.account_id AND r.id = b.id
         JOIN jsonb_to_recordset($3::jsonb) AS x(id uuid, at text) ON b.contact_id = x.id
        WHERE b.sub_account_id = $1 AND b.account_id = $2 AND r.deleted_at IS NULL
        ORDER BY b.id`,
      [place.subAccountId, place.accountId, JSON.stringify(trashed.map((m) => ({ id: m.id, at: m.deletedAt })))],
    );
    for (const f of found) {
      out.push({ id: f.id, deletedAt: f.at });
      touched.push(f.contact_id);
    }
    if (await inOwnPlace(db, place)) await keepMeetingsForPurge(db, found.filter((f) => f.status !== 'cancelled'), []);
  }
  const back = contacts.filter((m) => m.was !== null && m.deletedAt === null);
  if (back.length) {
    const found = await rows<{ id: string; contact_id: string }>(
      db,
      `SELECT b.id, b.contact_id FROM bookings b
         JOIN records r ON r.sub_account_id = b.sub_account_id AND r.account_id = b.account_id AND r.id = b.id
         JOIN jsonb_to_recordset($3::jsonb) AS x(id uuid, was timestamptz) ON b.contact_id = x.id
        WHERE b.sub_account_id = $1 AND b.account_id = $2 AND r.deleted_at = x.was
        ORDER BY b.id`,
      [place.subAccountId, place.accountId, JSON.stringify(back.map((m) => ({ id: m.id, was: m.was })))],
    );
    for (const f of found) {
      out.push({ id: f.id, deletedAt: null });
      touched.push(f.contact_id);
    }
  }
  await planFollow(db, place, touched);
  return out;
}

function trashTimeOf(snapshot: unknown): string | null | undefined {
  return isStateSnapshot(snapshot) ? snapshot.deletedAt : undefined;
}

export async function planFollowForUndo(db: ClientBase, place: Place, lines: readonly UndoLine[]): Promise<void> {
  const moving = lines.filter((l) => (l.recordKind === CONTACT || l.recordKind === BOOKING_KIND) && trashTimeOf(l.before) !== undefined && trashTimeOf(l.after) !== undefined && trashTimeOf(l.before) !== trashTimeOf(l.after));
  if (moving.length === 0) return;
  const contactIds = moving.filter((l) => l.recordKind === CONTACT).map((l) => l.recordId);
  const bookingIds = moving.filter((l) => l.recordKind === BOOKING_KIND).map((l) => l.recordId);
  if (bookingIds.length) {
    const found = await rows<{ contact_id: string }>(db, 'SELECT DISTINCT contact_id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, bookingIds]);
    for (const f of found) contactIds.push(f.contact_id);
  }
  await planFollow(db, place, contactIds);
}

interface RestoredClash {
  bookingId: string;
  calendar: string;
  timeZone: string;
  start: number;
  end: number;
  why: string;
}

async function restoredClashes(db: ClientBase, place: Place, ids: readonly string[], now: number): Promise<RestoredClash[]> {
  if (ids.length === 0) return [];
  const trashed = await trashedAmong(db, place, ids);
  const found = (await loadBookings(db, place, ids)).filter((b) => !trashed.has(b.id) && b.status !== 'cancelled' && !(b.status === 'held' && (b.hold_expires_at?.getTime() ?? 0) <= now));
  const out: RestoredClash[] = [];
  for (const row of found) {
    const coming = occurrencesRead(row).filter((o) => !o.cancelled && o.end > now);
    if (coming.length === 0) continue;
    const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
    const from = coming.reduce((m, o) => Math.min(m, o.start), Infinity);
    const to = coming.reduce((m, o) => Math.max(m, o.end), -Infinity);
    const base = await settingFor(db, place, cal.id, cal.data, from, to, now, ids);
    const setting = { ...base, window: false, byHand: true, busy: base.busy.filter((b) => b.bookingId !== null || b.blockId !== undefined) };
    const team = { userIds: row.user_ids, resourceIds: row.resource_ids };
    for (const o of coming) {
      const fit = fits(setting, team, o.start, o.end, row.seats);
      if (fit.ok) continue;
      out.push({ bookingId: row.id, calendar: cal.data.name, timeZone: row.time_zone, start: o.start, end: o.end, why: refused(setting, fit, o.start, o.end, 'id').body.message });
      break;
    }
  }
  return out.sort((a, b) => a.start - b.start || (a.bookingId < b.bookingId ? -1 : 1));
}

export async function tellRestoredClashes(context: ToolContext, db: ClientBase, place: Place, now: number, add: readonly string[] = []): Promise<void> {
  const [state] = await rows<{ ids: string[]; said: string | null }>(
    db,
    `SELECT ARRAY(SELECT jsonb_array_elements_text(coalesce(s.data->'bookingIds', '[]'::jsonb))) AS ids, s.data->>'said' AS said
       FROM engine.scheduled_event s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.key = $3`,
    [place.subAccountId, place.accountId, RESTORED_STATE_KEY],
  );
  if (state === undefined && add.length === 0) return;
  const ids = [...new Set([...(state?.ids ?? []), ...add])];
  const clashes = await restoredClashes(db, place, ids, now);
  const first = clashes[0];
  if (first === undefined) {
    await cancelEvents(db, RESTORED_STATE_KEY);
    await cancelEvents(db, RESTORED_TIMER_KEY);
    if (state !== undefined) context.activity.event({ type: RESTORED_GONE, schemaVersion: 1, data: { attentionResolved: RESTORED_KEY } });
    return;
  }
  const lines = clashes.slice(0, MOST_NAMED).map((c) => `${c.calendar} on ${spoken(c.start, c.timeZone)}: ${c.why}`);
  const more = clashes.length - lines.length;
  const one = clashes.length === 1;
  const data = {
    bookingIds: clashes.map((c) => c.bookingId),
    attention: {
      key: RESTORED_KEY,
      kind: 'booking-clash',
      title: one ? 'An appointment brought back from the trash clashes with one booked since' : `${clashes.length} appointments brought back from the trash clash with ones booked since`,
      detail: [
        `${one ? 'This appointment' : 'These appointments'} came back when ${one ? 'its' : 'their'} Contact was restored from the trash. While ${one ? 'it was' : 'they were'} there ${one ? 'it' : 'they'} held no time, and the same time was taken since. Nothing was changed; for each, move or cancel this appointment, or the other one.`,
        ...lines,
        ...(more > 0 ? [`And ${more} more.`] : []),
      ].join('\n'),
      about: { kind: BOOKING_KIND, id: first.bookingId },
      fix: { label: one ? 'Open the appointment to move or cancel it' : 'Open the first appointment to move or cancel it', tool: null, input: null, url: fixPage(context.tenant.subAccountId, 'calendars') },
      deadline: null,
      right: { module: CALENDARS, action: 'edit' },
    },
  };
  const says = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  await scheduleEvent(db, { key: RESTORED_STATE_KEY, type: RESTORED_RECHECK_DUE, data: { bookingIds: data.bookingIds, said: says }, at: new Date(PARKED_UNTIL) });
  const soonestEnd = clashes.reduce((least, c) => Math.min(least, c.end), Number.POSITIVE_INFINITY);
  await scheduleEvent(db, { key: RESTORED_TIMER_KEY, type: RESTORED_RECHECK_DUE, data: {}, at: new Date(soonestEnd + 1_000), now });
  if (says !== state?.said) context.activity.event({ type: RESTORED_FOUND, schemaVersion: 1, recordKind: BOOKING_KIND, recordId: first.bookingId, data });
}

const MEETING_ON_PURGE = 'calendars.booking.meeting-on-purge';
const meetingKey = (bookingId: string) => `calendars.meeting-on-purge:${bookingId}`;
const PURGED = 'records.trash.purged';
const MEETINGS_ENDED = 'calendars.bookings.purge.meetings-ended';

interface ParkedMeeting {
  url: string;
  userId: string | null;
  provider: string | null;
}

async function keepMeetingsForPurge(db: ClientBase, trashed: readonly Pick<BookingRow, 'id' | 'location' | 'user_ids'>[], back: readonly Pick<BookingRow, 'id'>[]): Promise<void> {
  for (const b of trashed) {
    const url = b.location.videoUrl ?? null;
    if (url === null) continue;
    const data: ParkedMeeting = { url, userId: b.user_ids[0] ?? null, provider: b.location.provider ?? null };
    await scheduleEvent(db, { key: meetingKey(b.id), type: MEETING_ON_PURGE, recordKind: BOOKING_KIND, recordId: b.id, data: { ...data }, at: new Date(PARKED_UNTIL) });
  }
  for (const b of back) await cancelEvents(db, meetingKey(b.id));
}

type Moved = BookingRow & { trashed: boolean };

const holds = (b: BookingRow, now: number) => b.status !== 'cancelled' && !(b.status === 'held' && (b.hold_expires_at?.getTime() ?? 0) <= now);

export function trashTools(options: { now: () => number; providers: OutsideProviders }): AnyTool[] {
  const follow = recordTool({
    name: 'calendars.bookings.trash.follow',
    title: "Follow a Contact's appointments into or out of the trash",
    description:
      "The platform's own job, once a Contact's appointments went to the trash with it or came back with it (or an undo put either back): has their copies in outside calendars taken out or written back; puts the reminders and rest charge of those back on their timers and sends a confirmation that waited in the trash, once; reads clashes again, keeping a Needs attention item naming each appointment brought back whose time was taken here since (a warning: nothing is moved or cancelled) and having other Sub-accounts read theirs. Nobody is told. Once a clash it names is over, reads that item again.",
    input: EventJobInput,
    output: z.object({ contactId: Id.nullable(), trashed: z.number().int().nonnegative(), back: z.number().int().nonnegative() }),
    tables: ['bookings'],
    actionClass: 'irreversible',
    undo: { none: 'It only brings what follows from the trash in line with the bookings as they stand; there is nothing to take back.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    onEvents: [CONTACT_TRASH_MOVED, RESTORED_RECHECK_DUE],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: CONTACT_TRASH_MOVED, recordKind: CONTACT, recordId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = options.now();
      if (input.type === RESTORED_RECHECK_DUE) {
        await tellRestoredClashes(context, db, place, now);
        const out = { contactId: null, trashed: 0, back: 0 };
        return context.activity.recorded ? out : kept(context, out);
      }
      const contactId = input.recordKind === CONTACT ? input.recordId : null;
      if (contactId === null) return kept(context, { contactId, trashed: 0, back: 0 });
      const found = await rows<Moved>(
        db,
        `SELECT ${BOOKING_COLUMNS}, NOT ${NOT_TRASHED} AS trashed FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id`,
        [place.subAccountId, place.accountId, contactId],
      );
      const coming = found.filter((b) => holds(b, now) && (b.series_end_at === null ? b.recurrence !== null || b.end_at.getTime() > now - DAY : b.series_end_at.getTime() > now - DAY));
      if (coming.length) {
        await db.query(`UPDATE bookings SET synced_at = NULL, sync_attempts = 0, ${unparkWhen('true')} WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND (synced_at IS NOT NULL OR sync_claimed_until = '${PARKED}'::timestamptz)`, [
          place.subAccountId,
          place.accountId,
          coming.map((b) => b.id),
        ]);
      }
      const back = coming.filter((b) => !b.trashed);
      const trashed = coming.filter((b) => b.trashed);
      for (const b of found) {
        const { trashed: inTrash, ...row } = b;
        if (inTrash) bookingWithdrawn(context, row);
        else bookingSaved(context, null, row);
      }
      await keepMeetingsForPurge(db, found.filter((b) => b.trashed && b.status !== 'cancelled'), found.filter((b) => !b.trashed));
      for (const b of found.filter((row) => !row.trashed)) {
        const reminders = dropPassed(b.reminders, now, 'Dropped: its time had passed when the appointment came back from the trash.');
        if (!sameValue(reminders, b.reminders)) {
          await db.query('UPDATE bookings SET reminders = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, b.id, JSON.stringify(reminders)]);
        }
        await keepReminderEvents(db, { ...b, reminders }, now);
      }
      for (const b of trashed) await recheckClashesElsewhere(context, db, place, b, now);
      if (back.length) {
        await resumeConfirmations(db, place, back.map((b) => b.id));
        await readElsewhereAfterRestore(context, db, place, now);
        await tellRestoredClashes(context, db, place, now, back.map((b) => b.id));
      }
      const out = { contactId, trashed: trashed.length, back: back.length };
      return context.activity.recorded ? out : kept(context, out);
    },
  });
  const purged = recordTool({
    name: 'calendars.bookings.purge.meetings',
    title: 'End the video meetings of appointments purged from the trash',
    description:
      "The platform's own job on each purge of the trash: an appointment that went to the trash with its Contact keeps its video meeting while it may come back; once it is purged for good, its meeting is ended at the provider, as a cancel ends it. It reads which appointments are gone from the database, never from the event; a meeting the provider could not end now is tried again at the next purge. Each run that ended or let go of a meeting says so in one event, calendars.bookings.purge.meetings-ended, naming the appointments.",
    input: EventJobInput,
    output: z.object({ ended: z.number().int().nonnegative(), waiting: z.number().int().nonnegative() }),
    tables: ['bookings'],
    actionClass: 'irreversible',
    undo: { none: 'A purged booking never comes back, and an ended meeting cannot be opened again.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'edit' },
    onEvents: [PURGED],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: PURGED, recordKind: null, recordId: null }],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const gone = await rows<{ key: string; record_id: string; data: ParkedMeeting }>(
        db,
        `SELECT s.key, s.record_id, s.data FROM engine.scheduled_event s
          WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.key LIKE 'calendars.meeting-on-purge:%' AND s.type = $3
            AND NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = s.sub_account_id AND r.account_id = s.account_id AND r.id = s.record_id)
          ORDER BY s.key`,
        [place.subAccountId, place.accountId, MEETING_ON_PURGE],
      );
      if (gone.length === 0) return kept(context, { ended: 0, waiting: 0 });
      const connections = (await listObjects<{ userId: string; provider: string; kind: string; account: string; status: string }>(db, place, KINDS.connection, { trash: false })).filter(
        (c) => c.data.kind === 'video' && c.data.status !== 'disconnected',
      );
      const asks = gone.map((m) => ({
        key: m.key,
        bookingId: m.record_id,
        on: connections
          .filter((c) => c.data.userId === m.data.userId && (m.data.provider === null || c.data.provider === m.data.provider))
          .map((conn) => {
            const known = options.providers[conn.data.provider];
            return { provider: known?.forSubAccount?.(place.subAccountId) ?? known, account: conn.data.account, meeting: { bookingId: m.record_id, url: m.data.url } };
          }),
      }));
      const done = await context.outside(
        async () => {
          const out: { key: string; bookingId: string; asked: boolean }[] = [];
          for (const ask of asks) {
            let ok = true;
            let asked = false;
            for (const { provider, account, meeting } of ask.on) {
              if (!provider?.endMeeting) continue;
              try {
                await provider.endMeeting(account, meeting);
                asked = true;
              } catch {
                ok = false;
              }
            }
            if (ok) out.push({ key: ask.key, bookingId: ask.bookingId, asked });
          }
          return out;
        },
        { again: 'checks-first' },
      );
      const after = dbOf(context);
      for (const { key } of done) await cancelEvents(after, key);
      const out = { ended: done.length, waiting: asks.length - done.length };
      if (done.length === 0) return kept(context, out);
      context.activity.event({
        type: MEETINGS_ENDED,
        schemaVersion: 1,
        data: { bookingIds: done.filter((d) => d.asked).map((d) => d.bookingId), noConnection: done.filter((d) => !d.asked).map((d) => d.bookingId) },
      });
      return out;
    },
  });
  return [follow, purged];
}
