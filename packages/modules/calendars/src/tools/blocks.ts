// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, RECORD_DATA, dbOf, invalid, placeOf, kept, recordTool, requireStaff, rows, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { LIVE, blockOccurrences, busyElsewhere, occurrencesOf, type BlockData, type BusyRow, type SeriesRule } from '../availability.ts';
import { BOOKING_COLUMNS, visibleOnly, type BookingRow } from '../booking.ts';
import { Id, Instant, LocalDate, LocalTime, Recurrence, TimeZone } from '../schemas.ts';
import { KINDS, getObject, insertObject, listObjects, lockKeys, logObject, saveObject, sameValue, type Obj } from '../store.ts';
import { DAY, MINUTE, addDays, daysBetween, localOf, resolveLocal, ruleProblem } from '../time.ts';
import { CALENDARS, liveCalendar } from './calendars.ts';
import { startOf } from './common.ts';
import { recheckElsewhere } from './elsewhere.ts';
import { tellRestoredClashes } from './trash.ts';

const MAX_LIST_DAYS = 62;

const Owner = {
  userId: Id.optional().describe("A User's time: no Calendar books them then."),
  calendarId: Id.optional().describe("A Calendar's time: it takes no bookings then, whoever it books."),
  resourceId: Id.optional().describe("A Resource's time: no Calendar books it then."),
};

const BlockRecurrence = Recurrence.extend({ count: z.number().int().positive().max(500).optional(), until: LocalDate.optional() });

const LocalAt = z.object({ date: LocalDate, time: LocalTime });

export const Block = z.object({
  id: Id,
  title: z.string(),
  userId: Id.nullable(),
  calendarId: Id.nullable(),
  resourceId: Id.nullable(),
  start: Instant,
  end: Instant,
  timeZone: z.string(),
  recurrence: z.object({ rule: z.string(), timeZone: z.string(), startsOn: LocalDate, startsAt: z.string().optional(), count: z.number().int().optional(), until: LocalDate.optional() }).nullable(),
  deletedAt: Instant.nullable(),
});

const Covers = z.object({
  bookings: z.array(z.object({ id: Id, calendarId: Id, contactId: Id, start: Instant, end: Instant })),
  hidden: z.number().int(),
  elsewhere: z.number().int().describe("For a User's block: how many of its times the User is also booked or busy in another Sub-account, which keeps that time."),
  warning: z.string().nullable(),
});

type BlockObj = Obj<BlockData>;

function blockOut(obj: BlockObj) {
  const d = obj.data;
  const r = d.recurrence;
  return {
    id: obj.id,
    title: d.title,
    userId: d.userId,
    calendarId: d.calendarId,
    resourceId: d.resourceId,
    start: d.start,
    end: d.end,
    timeZone: d.timeZone,
    recurrence: r === null ? null : { rule: r.rule, timeZone: r.timeZone, startsOn: r.startsOn, ...(r.startsAt === undefined ? {} : { startsAt: r.startsAt }), ...(r.count === undefined ? {} : { count: r.count }), ...(r.until === undefined ? {} : { until: r.until }) },
    deletedAt: obj.deletedAt === null ? null : obj.deletedAt.toISOString(),
  };
}

async function ownerOf(db: ClientBase, place: Place, input: { userId?: string | undefined; calendarId?: string | undefined; resourceId?: string | undefined }): Promise<Pick<BlockData, 'userId' | 'calendarId' | 'resourceId'>> {
  const named = [input.userId, input.calendarId, input.resourceId].filter((v) => v !== undefined);
  if (named.length !== 1) throw invalid('userId', 'Name whose time is blocked: one User, one Calendar or one Resource.');
  if (input.userId !== undefined) await requireStaff(db, place, input.userId, 'userId');
  if (input.calendarId !== undefined) await liveCalendar(db, place, input.calendarId);
  if (input.resourceId !== undefined) {
    const found = await db.query('SELECT 1 FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = $4 AND deleted_at IS NULL', [place.subAccountId, place.accountId, KINDS.resource, input.resourceId]);
    if (found.rowCount === 0) throw invalid('resourceId', 'No such Resource in this Sub-account.');
  }
  return { userId: input.userId ?? null, calendarId: input.calendarId ?? null, resourceId: input.resourceId ?? null };
}

const ownerKey = (d: Pick<BlockData, 'userId' | 'calendarId' | 'resourceId'>) => d.userId ?? d.calendarId ?? d.resourceId ?? '';

interface TimesInput {
  start?: string | undefined;
  end?: string | undefined;
  local?: { date: string; time: string } | undefined;
  endLocal?: { date: string; time: string } | undefined;
  timeZone: string;
  recurrence?: z.output<typeof BlockRecurrence> | null | undefined;
}

function timesOf(input: TimesInput): Pick<BlockData, 'start' | 'end' | 'timeZone' | 'recurrence' | 'lastEnd'> {
  const start = startOf({ start: input.start, local: input.local }, input.timeZone).at;
  let end: number;
  if (input.end !== undefined) end = Date.parse(input.end);
  else if (input.endLocal !== undefined) {
    const resolved = resolveLocal(input.endLocal.date, input.endLocal.time, input.timeZone);
    if (!resolved.exists) throw invalid('endLocal.time', `${input.endLocal.time} does not exist on ${input.endLocal.date} in ${input.timeZone}: the clocks change then. Pick another time.`);
    end = resolved.at;
  } else throw invalid('end', 'Give the end, as an instant or as a local date and time.');
  if (end <= start) throw invalid(input.end !== undefined ? 'end' : 'endLocal', 'The block ends before it starts.');
  if (end - start > 31 * DAY) throw invalid('end', 'Block at most 31 days at a time; a longer absence is several blocks, or a series.');
  let recurrence: SeriesRule | null = null;
  if (input.recurrence) {
    const r = input.recurrence;
    const rule = { rule: r.rule, timeZone: r.timeZone, startsOn: r.startsOn, startsAt: r.startsAt, count: r.count, until: r.until };
    const problem = ruleProblem({ ...rule, startsAt: r.startsAt ?? '00:00' });
    if (problem !== null) throw invalid('recurrence.rule', problem);
    recurrence = { ...rule, exceptDates: [], durationMinutes: Math.round((end - start) / MINUTE) };
    if (recurrence.startsAt === undefined) recurrence.startsAt = localOf(start, r.timeZone).time;
  }
  const data = { start: new Date(start).toISOString(), end: new Date(end).toISOString(), timeZone: input.timeZone, recurrence };
  const occurrences = blockOccurrences(data);
  if (occurrences.length === 0) throw invalid('recurrence', 'The rule gives no dates.');
  const first = occurrences[0] as { start: number; end: number };
  const lastEnd = occurrences.reduce((m, o) => Math.max(m, o.end), -Infinity);
  return { ...data, start: new Date(first.start).toISOString(), end: new Date(first.end).toISOString(), lastEnd: new Date(lastEnd).toISOString() };
}

async function covered(context: ToolContext, db: ClientBase, place: Place, data: BlockData): Promise<z.output<typeof Covers>> {
  const occurrences = blockOccurrences(data);
  const owner = data.userId !== null ? 'user_ids && ARRAY[$3]::uuid[]' : data.resourceId !== null ? 'resource_ids && ARRAY[$3]::uuid[]' : 'calendar_id = $3';
  const found = await rows<BookingRow & BusyRow>(
    db,
    `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND ${owner} AND ${LIVE}
       AND start_at < $5 AND coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END) > $4
     ORDER BY start_at, id LIMIT 2000`,
    [place.subAccountId, place.accountId, ownerKey(data), new Date(Date.parse(data.start)), new Date(Date.parse(data.lastEnd))],
  );
  const hits: { row: BookingRow; start: number; end: number }[] = [];
  for (const row of found) {
    for (const o of occurrencesOf(row)) {
      if (o.state === 'cancelled') continue;
      if (occurrences.some((b) => b.start < o.end && o.start < b.end)) {
        hits.push({ row, start: o.start, end: o.end });
        break;
      }
    }
  }
  const seen = new Set((await visibleOnly(context, db, place, hits.map((h) => h.row))).map((r) => r.id));
  const shown = hits.filter((h) => seen.has(h.row.id));
  const hidden = hits.length - shown.length;
  const count = hits.length;
  const elsewhere = await heldElsewhere(db, data, occurrences);
  const here = count === 0 ? null : `This time is blocked over ${count === 1 ? 'an appointment, which keeps its time' : `${count} appointments, which keep their times`}: move or cancel ${count === 1 ? 'it' : 'them'} if they should not go ahead.`;
  const there =
    elsewhere === 0
      ? null
      : `${elsewhere === 1 ? 'At one of these times' : `At ${elsewhere} of these times`} the User is also booked or busy in another Sub-account; nothing there is moved.`;
  return {
    bookings: shown.slice(0, 100).map((h) => ({ id: h.row.id, calendarId: h.row.calendar_id, contactId: h.row.contact_id, start: new Date(h.start).toISOString(), end: new Date(h.end).toISOString() })),
    hidden,
    elsewhere,
    warning: here === null && there === null ? null : [here, there].filter((w) => w !== null).join(' '),
  };
}

async function heldElsewhere(db: ClientBase, data: BlockData, occurrences: readonly { start: number; end: number }[]): Promise<number> {
  if (data.userId === null || occurrences.length === 0) return 0;
  const from = occurrences.reduce((least, o) => Math.min(least, o.start), Number.POSITIVE_INFINITY);
  const to = occurrences.reduce((most, o) => Math.max(most, o.end), Number.NEGATIVE_INFINITY);
  const held = await busyElsewhere(db, [data.userId], from, to);
  return occurrences.filter((o) => held.some((h) => h.start < o.end && o.start < h.end)).length;
}

async function blockChangedElsewhere(context: ToolContext, db: ClientBase, blocks: readonly Pick<BlockData, 'userId' | 'start' | 'lastEnd'>[], now: number): Promise<void> {
  await tellRestoredClashes(context, db, placeOf(context.tenant), now);
  const users = blocks.flatMap((b) => (b.userId === null ? [] : [{ userId: b.userId, start: Date.parse(b.start), lastEnd: Date.parse(b.lastEnd) }]));
  if (users.length === 0) return;
  const from = Math.max(now, users.reduce((least, b) => Math.min(least, b.start), Number.POSITIVE_INFINITY));
  const to = users.reduce((most, b) => Math.max(most, b.lastEnd), Number.NEGATIVE_INFINITY);
  await recheckElsewhere(db, [...new Set(users.map((b) => b.userId))], from, to);
}

function blockEvent(context: ToolContext, type: 'created' | 'updated' | 'deleted', obj: BlockObj): void {
  context.activity.event({
    type: `calendars.block.${type}`,
    schemaVersion: 1,
    data: { blockId: obj.id, userId: obj.data.userId, calendarId: obj.data.calendarId, resourceId: obj.data.resourceId, start: obj.data.start, end: obj.data.end, lastEnd: obj.data.lastEnd, series: obj.data.recurrence !== null },
  });
}

export function blockTools(): AnyTool[] {
  const times = {
    start: Instant.optional(),
    end: Instant.optional(),
    local: LocalAt.optional().describe('The start as a local date and time in timeZone.'),
    endLocal: LocalAt.optional().describe('The end as a local date and time in timeZone.'),
  };

  const create = recordTool({
    name: 'calendars.blocks.create',
    title: 'Block off time',
    description:
      "Use this to block off time for one User, Calendar or Resource (a lunch, a day off, a room being cleaned), once or as a series: no slot is offered then and nobody books it, staff included. Appointments already in that time keep it; the answer names them so they can be moved.",
    input: z.object({ title: z.string().trim().min(1).max(200).default('Blocked'), ...Owner, ...times, timeZone: TimeZone, recurrence: BlockRecurrence.optional() }),
    output: Block.extend({ covers: Covers }),
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    copy: RECORD_DATA,
    examples: [{ title: 'Lunch', userId: EXAMPLE_ID, start: '2027-06-15T12:00:00Z', end: '2027-06-15T13:00:00Z', timeZone: 'Europe/London' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const owner = await ownerOf(db, place, input);
      const data: BlockData = { title: input.title, ...owner, ...timesOf(input) };
      await lockKeys(db, [ownerKey(owner)]);
      const made = await insertObject<BlockData>(db, place, KINDS.block, uuidv7(), data);
      await blockChangedElsewhere(context, db, [made.data], context.now());
      logObject(context, null, made);
      blockEvent(context, 'created', made);
      return { ...blockOut(made), covers: await covered(context, db, place, made.data) };
    },
  });

  const update = recordTool({
    name: 'calendars.blocks.update',
    title: 'Change blocked off time',
    description: 'Changes blocked off time: its title, whose time it blocks, its times or its series (null for none). Appointments in the new time keep it; the answer names them.',
    input: z.object({
      id: Id,
      title: z.string().trim().min(1).max(200).optional(),
      ...Owner,
      ...times,
      timeZone: TimeZone.optional(),
      recurrence: BlockRecurrence.nullable().optional(),
    }),
    output: Block.extend({ covers: Covers }),
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    copy: RECORD_DATA,
    examples: [{ id: EXAMPLE_ID, title: 'Long lunch' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<BlockData>(db, place, KINDS.block, input.id, { lock: true });
      const d = current.data;
      const ownerAsked = input.userId !== undefined || input.calendarId !== undefined || input.resourceId !== undefined;
      const owner = ownerAsked ? await ownerOf(db, place, input) : { userId: d.userId, calendarId: d.calendarId, resourceId: d.resourceId };
      const timesAsked = input.start !== undefined || input.end !== undefined || input.local !== undefined || input.endLocal !== undefined || input.timeZone !== undefined || input.recurrence !== undefined;
      const zone = input.timeZone ?? d.timeZone;
      const keptRule = d.recurrence === null ? null : { rule: d.recurrence.rule, timeZone: d.recurrence.timeZone, startsOn: d.recurrence.startsOn, startsAt: d.recurrence.startsAt, count: d.recurrence.count, until: d.recurrence.until };
      const nextTimes = timesAsked
        ? timesOf({
            start: input.start ?? (input.local === undefined ? d.start : undefined),
            local: input.local,
            end: input.end ?? (input.endLocal === undefined ? (input.start === undefined && input.local === undefined ? d.end : new Date(startOf({ start: input.start, local: input.local }, zone).at + (Date.parse(d.end) - Date.parse(d.start))).toISOString()) : undefined),
            endLocal: input.endLocal,
            timeZone: zone,
            recurrence: input.recurrence === undefined ? keptRule : input.recurrence,
          })
        : { start: d.start, end: d.end, timeZone: d.timeZone, recurrence: d.recurrence, lastEnd: d.lastEnd };
      const next: BlockData = { title: input.title ?? d.title, ...owner, ...nextTimes };
      if (sameValue(next, d)) return kept(context, { ...blockOut(current), covers: await covered(context, db, place, d) });
      await lockKeys(db, [ownerKey(d), ownerKey(next)]);
      const saved = await saveObject(db, place, current, next);
      if (ownerKey(next) !== ownerKey(d) || !sameValue({ s: next.start, e: next.end, l: next.lastEnd, r: next.recurrence }, { s: d.start, e: d.end, l: d.lastEnd, r: d.recurrence })) {
        await blockChangedElsewhere(context, db, [d, next], context.now());
      }
      logObject(context, current, saved);
      blockEvent(context, 'updated', saved);
      return { ...blockOut(saved), covers: await covered(context, db, place, saved.data) };
    },
  });

  const remove = recordTool({
    name: 'calendars.blocks.delete',
    title: 'Remove blocked off time',
    description: 'Removes blocked off time (the whole series, for one): its time is open to appointments again. Undo puts it back.',
    input: z.object({ id: Id }),
    output: Block,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    copy: RECORD_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<BlockData>(db, place, KINDS.block, input.id, { lock: true });
      const saved = await saveObject(db, place, current, current.data, new Date(context.now()));
      await blockChangedElsewhere(context, db, [current.data], context.now());
      logObject(context, current, saved);
      blockEvent(context, 'deleted', saved);
      return blockOut(saved);
    },
  });

  const list = recordTool({
    name: 'calendars.blocks.list',
    title: 'List blocked off time',
    description: "Blocked off time between two dates (at most 62 days), for the calendar grid: each block with its occurrences in the range, filtered by Users, Calendars or Resources (all when none is given).",
    input: z.object({
      from: LocalDate,
      to: LocalDate,
      timeZone: TimeZone.optional().describe('The zone the dates are days in; UTC when absent.'),
      userIds: z.array(Id).max(200).optional(),
      calendarIds: z.array(Id).max(200).optional(),
      resourceIds: z.array(Id).max(200).optional(),
    }),
    output: z.object({ blocks: z.array(Block.extend({ occurrences: z.array(z.object({ start: Instant, end: Instant })) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ from: '2027-06-14', to: '2027-06-20' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.to < input.from) throw invalid('to', 'The range ends before it starts.');
      if (daysBetween(input.from, input.to) > MAX_LIST_DAYS) throw invalid('to', `List at most ${MAX_LIST_DAYS} days at a time.`);
      const zone = input.timeZone ?? 'UTC';
      const from = resolveLocal(input.from, '00:00', zone).at;
      const to = resolveLocal(addDays(input.to, 1), '00:00', zone).at;
      const filtered = input.userIds !== undefined || input.calendarIds !== undefined || input.resourceIds !== undefined;
      const wants = (d: BlockData) =>
        !filtered ||
        (d.userId !== null && (input.userIds ?? []).includes(d.userId)) ||
        (d.calendarId !== null && (input.calendarIds ?? []).includes(d.calendarId)) ||
        (d.resourceId !== null && (input.resourceIds ?? []).includes(d.resourceId));
      const found = (await listObjects<BlockData>(db, place, KINDS.block, { trash: false })).filter((b) => wants(b.data) && Date.parse(b.data.start) < to && Date.parse(b.data.lastEnd) > from);
      return {
        blocks: found
          .map((b) => ({
            ...blockOut(b),
            occurrences: blockOccurrences(b.data)
              .filter((o) => o.start < to && o.end > from)
              .map((o) => ({ start: new Date(o.start).toISOString(), end: new Date(o.end).toISOString() })),
          }))
          .filter((b) => b.occurrences.length > 0),
      };
    },
  });

  return [create, update, remove, list];
}
