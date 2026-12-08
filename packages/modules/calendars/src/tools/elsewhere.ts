// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { dbOf, kept, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { fixPage, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { LIVE, busyElsewhere, occurrencesOf, type Busy, type BusyRow } from '../availability.ts';
import { BOOKING_KIND } from '../booking.ts';
import { Id } from '../schemas.ts';
import { KINDS } from '../store.ts';
import { spoken } from '../time.ts';
import { CALENDARS } from './calendars.ts';
import { tellRestoredClashes } from './trash.ts';

export const CLASHES_CHECK = 'calendars.bookings.clashes.check';
const CLASHES_FREED = 'calendars.bookings.clashes.recheck-elsewhere';

const ATTENTION_KEY = 'bookings-clash-elsewhere';
const CLASHES_FOUND = 'calendars.bookings.clashes-elsewhere';
const CLASHES_GONE = 'calendars.bookings.clashes-elsewhere.cleared';
const RECHECK_DUE = 'calendars.bookings.clashes.recheck-due';
const RECHECK_KEY = 'calendars.clashes-recheck';
const PARKED_UNTIL = Date.UTC(9999, 0, 1);
const RECHECK_TOOL = 'calendars.bookings.clashes.recheck';

const DAY = 86_400_000;
const HORIZON_DAYS = 366;
const MOST_BOOKINGS = 2_000;
const MOST_NAMED = 20;

export type Timed = Pick<BusyRow, 'id' | 'calendar_id' | 'start_at' | 'end_at' | 'user_ids' | 'recurrence' | 'exceptions'> & { time_zone: string };

export interface ClashElsewhere {
  bookingId: string;
  calendar: string;
  timeZone: string;
  start: number;
  end: number;
  userIds: string[];
  others: { userIds: string[]; start: number; end: number }[];
}

function overlapsOf(userIds: readonly string[], start: number, end: number, elsewhere: readonly Busy[]): ClashElsewhere['others'] {
  const held = new Map<string, ClashElsewhere['others'][number]>();
  for (const e of elsewhere) {
    if (!(e.start < end && start < e.end)) continue;
    if (!e.userIds.some((id) => userIds.includes(id))) continue;
    const key = `${e.start}:${e.end}`;
    const had = held.get(key) ?? { userIds: [], start: e.start, end: e.end };
    had.userIds = userIds.filter((id) => had.userIds.includes(id) || e.userIds.includes(id));
    held.set(key, had);
  }
  return [...held.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

export async function clashesElsewhere(db: ClientBase, place: Place, now: number): Promise<ClashElsewhere[]> {
  const until = now + HORIZON_DAYS * DAY;
  const coming = await rows<Timed>(
    db,
    `SELECT id, calendar_id, start_at, end_at, time_zone, user_ids, recurrence, exceptions FROM bookings
      WHERE sub_account_id = $1 AND account_id = $2 AND ${LIVE} AND cardinality(user_ids) > 0
        AND start_at < $4 AND coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END) > $3
      ORDER BY start_at, id LIMIT ${MOST_BOOKINGS}`,
    [place.subAccountId, place.accountId, new Date(now), new Date(until)],
  );
  if (coming.length === 0) return [];
  const elsewhere = await busyElsewhere(db, [...new Set(coming.flatMap((b) => b.user_ids))], now, until);
  if (elsewhere.length === 0) return [];
  const found: (Omit<ClashElsewhere, 'calendar'> & { calendarId: string })[] = [];
  for (const b of coming) {
    for (const o of occurrencesOf(b)) {
      if (o.state === 'cancelled' || o.end <= now || o.start >= until) continue;
      const others = overlapsOf(b.user_ids, o.start, o.end, elsewhere);
      if (others.length === 0) continue;
      found.push({ bookingId: b.id, calendarId: b.calendar_id, timeZone: b.time_zone, start: o.start, end: o.end, userIds: b.user_ids.filter((id) => others.some((other) => other.userIds.includes(id))), others });
      break;
    }
  }
  if (found.length === 0) return [];
  const names = await rows<{ id: string; name: string | null }>(
    db,
    `SELECT id, data->>'name' AS name FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = ANY ($4::uuid[])`,
    [place.subAccountId, place.accountId, KINDS.calendar, [...new Set(found.map((c) => c.calendarId))]],
  );
  const nameOf = new Map(names.map((c) => [c.id, c.name ?? 'An appointment']));
  return found
    .map(({ calendarId, ...clash }) => ({ ...clash, calendar: nameOf.get(calendarId) ?? 'An appointment' }))
    .sort((a, b) => a.start - b.start || (a.bookingId < b.bookingId ? -1 : 1));
}

const listed = (names: readonly string[]): string => (names.length <= 1 ? (names[0] ?? 'Its User') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`);

export async function tellClashesElsewhere(context: ToolContext, db: ClientBase, place: Place, now: number, said: string | null = null, given?: readonly string[]): Promise<string[]> {
  const clashes = await clashesElsewhere(db, place, now);
  const first = clashes[0];
  const toldOf =
    given ??
    (
      await rows<{ told: string[] }>(
        db,
        `SELECT ARRAY(SELECT jsonb_array_elements_text(coalesce(s.data->'toldOf', '[]'::jsonb))) AS told
           FROM engine.scheduled_event s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.key = $3`,
        [place.subAccountId, place.accountId, RECHECK_KEY],
      )
    )[0]?.told ??
    [];
  const marked = toldOf.length > 0 ? { toldOf: [...toldOf] } : {};
  if (first === undefined) {
    if (toldOf.length > 0) await scheduleEvent(db, { key: RECHECK_KEY, type: RECHECK_DUE, data: { said: '', ...marked }, at: new Date(PARKED_UNTIL), tool: RECHECK_TOOL });
    else await cancelEvents(db, RECHECK_KEY);
    if (said !== '') context.activity.event({ type: CLASHES_GONE, schemaVersion: 1, data: { attentionResolved: ATTENTION_KEY } });
    return [];
  }
  const users = await rows<{ id: string; name: string }>(db, 'SELECT id, name FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[])', [place.accountId, [...new Set(clashes.flatMap((c) => c.userIds))]]);
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const lines = clashes.slice(0, MOST_NAMED).map((c) => {
    const held = c.others.map((other) => {
      const who = listed(other.userIds.map((id) => userName.get(id) ?? 'a User'));
      return `${who} ${other.userIds.length > 1 ? 'are also held' : 'is also held'} in another Sub-account from ${spoken(other.start, c.timeZone)} to ${spoken(other.end, c.timeZone)}`;
    });
    return `${c.calendar} on ${spoken(c.start, c.timeZone)}: ${held.join('; ')}.`;
  });
  const more = clashes.length - lines.length;
  const one = clashes.length === 1;
  const data = {
    bookingIds: clashes.map((c) => c.bookingId),
    attention: {
      key: ATTENTION_KEY,
      kind: 'booking-clash',
      title: one ? 'An appointment clashes with one in another Sub-account' : `${clashes.length} appointments clash with ones in another Sub-account`,
      detail: [
        `${one ? 'This appointment is' : 'These appointments are'} at a time when the same User is booked, busy or has time blocked off in another Sub-account of the Account. It happens when a Sub-account comes back from the trash (while it was there its appointments held nobody's time), or when the User's time is blocked off over an appointment. Nothing was changed; for each, move or cancel this appointment here, or change the other time in its own Sub-account.`,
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
  const soonestEnd = clashes.reduce((least, c) => Math.min(least, c.end), Number.POSITIVE_INFINITY);
  await scheduleEvent(db, { key: RECHECK_KEY, type: RECHECK_DUE, data: { said: says, ...marked }, at: new Date(soonestEnd + 1_000), now, tool: RECHECK_TOOL });
  if (says !== said) context.activity.event({ type: CLASHES_FOUND, schemaVersion: 1, recordKind: BOOKING_KIND, recordId: first.bookingId, data });
  return clashes.map((c) => c.bookingId);
}

export async function recheckElsewhere(db: ClientBase, userIds: readonly string[], from: number, to: number, trashing = false): Promise<void> {
  if (userIds.length === 0 || !(from < to)) return;
  const fn = trashing ? 'calendars_recheck_clashes_trashing' : 'calendars_recheck_clashes_elsewhere';
  await db.query(`SELECT ${fn}($1::uuid[], $2::timestamptz, $3::timestamptz)`, [[...userIds], new Date(from), new Date(to)]);
}

export async function recheckClashesElsewhere(context: ToolContext, db: ClientBase, place: Place, before: Pick<Timed, 'start_at' | 'end_at' | 'user_ids' | 'recurrence' | 'exceptions'>, now: number): Promise<void> {
  await tellRestoredClashes(context, db, place, now);
  if (before.user_ids.length === 0) return;
  const until = now + HORIZON_DAYS * DAY;
  const was = occurrencesOf(before).filter((o) => o.state !== 'cancelled' && o.end > now && o.start < until);
  if (was.length === 0) return;
  const from = was.reduce((least, o) => Math.min(least, o.start), Number.POSITIVE_INFINITY);
  const to = was.reduce((most, o) => Math.max(most, o.end), Number.NEGATIVE_INFINITY);
  const elsewhere = await busyElsewhere(db, before.user_ids, from, to);
  if (!was.some((o) => overlapsOf(before.user_ids, o.start, o.end, elsewhere).length > 0)) return;
  await recheckElsewhere(db, before.user_ids, from, to);
  await tellClashesElsewhere(context, db, place, now);
}

export async function readElsewhereAfterRestore(context: ToolContext, db: ClientBase, place: Place, now: number): Promise<void> {
  const planned = await rows<{ key: string }>(db, 'SELECT key FROM engine.scheduled_event WHERE sub_account_id = $1 AND account_id = $2 AND key = $3', [place.subAccountId, place.accountId, RECHECK_KEY]);
  if (planned.length === 0 && (await clashesElsewhere(db, place, now)).length === 0) return;
  await tellClashesElsewhere(context, db, place, now);
}

export function elsewhereTools(options: { now: () => number }): AnyTool[] {
  const check = recordTool({
    name: CLASHES_CHECK,
    title: 'Check bookings against other Sub-accounts',
    description:
      "Reads this Sub-account's coming bookings (the next year) and finds each whose User is also booked or busy at an overlapping time in another Sub-account of the Account. With any, the Sub-account keeps one Needs attention item naming each: its Calendar, its time, the User and the time they are held elsewhere, never the other Sub-account or its booking; with none, the item goes. Nothing is moved or cancelled: a person moves or cancels one of the two. clients.restore runs it for the Sub-account it restores, since a Sub-account's bookings hold nobody's time while it is in the trash; the item is read again when one of the bookings it names is moved or cancelled here.",
    input: z.object({
      restored: z.boolean().optional().describe('Set by a restore: the Sub-account was just brought back from the trash, so each other Sub-account told of a clash with it before it went reads its bookings again and is told again.'),
    }),
    output: z.object({ clashing: z.number().int().nonnegative(), bookingIds: z.array(Id) }),
    tables: ['bookings'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const bookingIds = await tellClashesElsewhere(context, db, placeOf(context.tenant), options.now());
      if (input.restored === true) await db.query('SELECT calendars_retell_clashes_elsewhere()');
      return { clashing: bookingIds.length, bookingIds };
    },
  });
  const recheck = recordTool({
    name: RECHECK_TOOL,
    title: "Read a Sub-account's booking clashes again",
    description:
      "For the platform's timers only: when the time of a Sub-account's soonest clash with another Sub-account has passed, or a time it clashed with changed there (a booking moved or cancelled, an outside event removed, a calendar disconnected, a User's blocked off time placed, moved or removed, the Sub-account put in the trash), reads its bookings against the other Sub-accounts again and keeps its Needs attention item as it now stands: updated, or taken away once nothing clashes. An item that still says what it said is left as it is, with no Activity log entry.",
    input: DueEvent,
    output: z.object({ clashing: z.number().int().nonnegative() }),
    tables: ['bookings'],
    actionClass: 'irreversible',
    undo: { none: 'It only reads the bookings again and keeps the item as it stands; there is nothing to take back.' },
    principals: ['system'],
    settles: true,
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: RECHECK_DUE, recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2026-11-11T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await takeDue(db, input.eventId))) return kept(context, { clashing: 0 });
      const live = await rows<{ live: boolean }>(db, 'SELECT tenancy.sub_account_live($2::uuid, $1::uuid) AS live', [place.subAccountId, place.accountId]);
      if (live[0]?.live !== true) return kept(context, { clashing: 0 });
      const said = input.data['said'];
      const told = input.data['toldOf'];
      const toldOf = Array.isArray(told) ? told.filter((id): id is string => typeof id === 'string') : [];
      const clashing = (await tellClashesElsewhere(context, db, place, options.now(), typeof said === 'string' ? said : null, toldOf)).length;
      return context.activity.recorded ? { clashing } : kept(context, { clashing });
    },
  });
  const freed = recordTool({
    name: CLASHES_FREED,
    title: "Have other Sub-accounts' booking clashes read again",
    description:
      "For a Sub-account about to go to its Account's trash, where its bookings, outside events and blocked off time hold nobody's time: has each other Sub-account of the Account whose Needs attention item may name a clash with one of them read its item again, so a clash that is over leaves no item there. It changes nothing here and answers nothing of the other Sub-accounts. clients.delete runs it for the Sub-account it deletes, and so does an undo that may put one back in the trash.",
    input: z.object({}),
    output: z.object({}),
    tables: ['bookings', 'calendar_objects'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = options.now();
      const held = await rows<{ user_id: string }>(
        db,
        `SELECT u AS user_id FROM bookings, unnest(user_ids) AS u
          WHERE sub_account_id = $1 AND account_id = $2 AND ${LIVE}
            AND coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END) > $3
         UNION
         SELECT (data->>'userId')::uuid FROM calendar_objects
          WHERE sub_account_id = $1 AND account_id = $2 AND kind = $4 AND deleted_at IS NULL
            AND data->>'kind' = 'calendar' AND data->>'status' <> 'disconnected' AND jsonb_array_length(coalesce(data->'busy', '[]'::jsonb)) > 0
         UNION
         SELECT (data->>'userId')::uuid FROM calendar_objects
          WHERE sub_account_id = $1 AND account_id = $2 AND kind = $5 AND deleted_at IS NULL
            AND data->>'userId' IS NOT NULL AND (data->>'lastEnd')::timestamptz > $3`,
        [place.subAccountId, place.accountId, new Date(now), KINDS.connection, KINDS.block],
      );
      await recheckElsewhere(db, held.map((h) => h.user_id), now, now + HORIZON_DAYS * DAY, true);
      return kept(context, {});
    },
  });
  return [check, recheck, freed];
}
