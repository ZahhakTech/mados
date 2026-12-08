// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { rows, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import type { CalendarData } from './calendar.ts';
import { KINDS } from './store.ts';
import { DAY, MINUTE, addDays, covers, intersect, localOf, merge, openSpans, overlaps, resolveLocal, ruleOccurrences, type Hours, type Rule, type Span } from './time.ts';

export interface SeriesRule extends Rule {
  exceptDates: string[];
  durationMinutes: number;
  segments?: SeriesSegment[] | undefined;
}

export interface SeriesSegment {
  from: string;
  startsAt: string;
  dayOffset: number;
}

export function segmentAt(rule: SeriesRule, date: string): SeriesSegment | null {
  let found: SeriesSegment | null = null;
  for (const s of rule.segments ?? []) if (s.from <= date && (found === null || s.from >= found.from)) found = s;
  return found;
}

export function withSegment(rule: SeriesRule, segment: SeriesSegment): SeriesSegment[] | undefined {
  const kept = (rule.segments ?? []).filter((s) => s.from < segment.from);
  const before = kept.reduce<SeriesSegment | null>((found, s) => (found === null || s.from >= found.from ? s : found), null);
  const plain = segment.dayOffset === 0 && segment.startsAt === (rule.startsAt ?? '00:00');
  const next = plain && before === null ? kept : [...kept, segment];
  return next.length ? next : undefined;
}

export interface SeriesException {
  originalDate: string;
  state: 'moved' | 'cancelled' | 'kept';
  start: string | null;
  end: string | null;
  status?: string;
  reschedules?: number;
}

export interface Occurrence {
  originalDate: string | null;
  state: 'booked' | 'moved' | 'cancelled';
  start: number;
  end: number;
}

export interface BusyRow {
  id: string;
  calendar_id: string;
  status: string;
  start_at: Date;
  end_at: Date;
  seats: number;
  user_ids: string[];
  resource_ids: string[];
  buffer_before: number;
  buffer_after: number;
  recurrence: SeriesRule | null;
  exceptions: SeriesException[];
}

export function occurrencesOf(row: Pick<BusyRow, 'start_at' | 'end_at' | 'recurrence' | 'exceptions'>): Occurrence[] {
  if (!row.recurrence) return [{ originalDate: null, state: 'booked', start: row.start_at.getTime(), end: row.end_at.getTime() }];
  return seriesOccurrences(row.recurrence, row.exceptions);
}

export function seriesOccurrences(rule: SeriesRule, exceptions: readonly SeriesException[]): Occurrence[] {
  const startsAt = rule.startsAt ?? '00:00';
  const out: Occurrence[] = [];
  for (const { date, at } of ruleOccurrences({ ...rule, startsAt })) {
    if (rule.exceptDates.includes(date)) continue;
    const exception = exceptions.find((e) => e.originalDate === date);
    const segment = segmentAt(rule, date);
    const start = segment === null ? at : resolveLocal(addDays(date, segment.dayOffset), segment.startsAt, rule.timeZone).at;
    const end = start + rule.durationMinutes * MINUTE;
    if (exception?.state === 'moved' && exception.start && exception.end) {
      out.push({ originalDate: date, state: 'moved', start: Date.parse(exception.start), end: Date.parse(exception.end) });
    } else {
      out.push({ originalDate: date, state: exception?.state === 'cancelled' ? 'cancelled' : 'booked', start, end });
    }
  }
  return out;
}

export const SERIES_STATUSES: readonly string[] = ['booked', 'confirmed'];

export function seriesStatusAt(seriesStatus: string, index: number): string {
  return SERIES_STATUSES.includes(seriesStatus) || index === 1 ? seriesStatus : 'booked';
}

export type OccurrenceSource = Pick<BusyRow, 'start_at' | 'end_at' | 'recurrence' | 'exceptions' | 'status'> & { reschedules?: number | undefined };

export interface OccurrenceRead extends Occurrence {
  index: number;
  count: number;
  status: string;
  cancelled: boolean;
  reschedules: number;
}

export function occurrencesRead(row: OccurrenceSource): OccurrenceRead[] {
  const found = occurrencesOf(row);
  if (!row.recurrence) {
    return found.map((o) => ({ ...o, index: 1, count: 1, status: row.status, cancelled: row.status === 'cancelled', reschedules: row.reschedules ?? 0 }));
  }
  const entries = new Map(row.exceptions.map((e) => [e.originalDate, e]));
  return found.map((o, n) => {
    const entry = o.originalDate === null ? undefined : entries.get(o.originalDate);
    const cancelled = row.status === 'cancelled' || o.state === 'cancelled';
    const status = cancelled ? 'cancelled' : row.status === 'held' ? 'held' : (entry?.status ?? seriesStatusAt(row.status, n + 1));
    return { ...o, index: n + 1, count: found.length, status, cancelled, reschedules: entry?.reschedules ?? (o.state === 'moved' ? 1 : 0) };
  });
}

export function occurrenceOf(row: OccurrenceSource, originalDate: string | null): OccurrenceRead | null {
  return occurrencesRead(row).find((o) => o.originalDate === originalDate) ?? null;
}

export function occurrencesBetween(row: OccurrenceSource, from: number, to: number): OccurrenceRead[] {
  return occurrencesRead(row)
    .filter((o) => o.start < to && from < o.end)
    .sort((a, b) => a.start - b.start);
}

export interface BlockData {
  title: string;
  userId: string | null;
  calendarId: string | null;
  resourceId: string | null;
  start: string;
  end: string;
  timeZone: string;
  recurrence: SeriesRule | null;
  lastEnd: string;
}

export function blockOccurrences(data: Pick<BlockData, 'start' | 'end' | 'recurrence'>): Occurrence[] {
  return occurrencesOf({ start_at: new Date(data.start), end_at: new Date(data.end), recurrence: data.recurrence, exceptions: [] });
}

export async function blockBusy(db: ClientBase, place: Place, who: { userIds: readonly string[]; resourceIds: readonly string[]; calendarIds: readonly string[] }, from: number, to: number): Promise<Busy[]> {
  if (who.userIds.length === 0 && who.resourceIds.length === 0 && who.calendarIds.length === 0) return [];
  const found = await rows<{ id: string; data: BlockData }>(
    db,
    `SELECT id, data FROM calendar_objects
     WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL
       AND (data->>'userId' = ANY ($4::text[]) OR data->>'resourceId' = ANY ($5::text[]) OR data->>'calendarId' = ANY ($6::text[]))
       AND (data->>'start')::timestamptz < $8 AND (data->>'lastEnd')::timestamptz > $7`,
    [place.subAccountId, place.accountId, KINDS.block, [...who.userIds], [...who.resourceIds], [...who.calendarIds], new Date(from - DAY), new Date(to + DAY)],
  );
  const out: Busy[] = [];
  for (const { id, data } of found) {
    for (const o of blockOccurrences(data)) {
      if (o.end < from - DAY || o.start > to + DAY) continue;
      out.push({
        bookingId: null,
        calendarId: data.calendarId,
        userIds: data.userId === null ? [] : [data.userId],
        resourceIds: data.resourceId === null ? [] : [data.resourceId],
        start: o.start,
        end: o.end,
        seats: 1,
        bufferBefore: 0,
        bufferAfter: 0,
        blockId: id,
      });
    }
  }
  return out;
}

export interface Busy {
  blockId?: string;
  bookingId: string | null;
  calendarId: string | null;
  userIds: string[];
  resourceIds: string[];
  start: number;
  end: number;
  seats: number;
  bufferBefore: number;
  bufferAfter: number;
}

export const NOT_TRASHED = `NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = bookings.sub_account_id AND r.account_id = bookings.account_id AND r.kind = 'booking' AND r.id = bookings.id AND r.deleted_at IS NOT NULL)`;

export const LIVE = `status <> 'cancelled' AND (status <> 'held' OR hold_expires_at > now()) AND ${NOT_TRASHED}`;

export async function busyTimes(db: ClientBase, place: Place, who: { userIds: readonly string[]; resourceIds: readonly string[] }, from: number, to: number, exceptIds: readonly string[] = []): Promise<Busy[]> {
  if (who.userIds.length === 0 && who.resourceIds.length === 0) return [];
  const found = await rows<BusyRow>(
    db,
    `SELECT id, calendar_id, status, start_at, end_at, seats, user_ids, resource_ids, buffer_before, buffer_after, recurrence, exceptions
     FROM bookings
     WHERE sub_account_id = $1 AND account_id = $2 AND ${LIVE}
       AND (user_ids && $3::uuid[] OR resource_ids && $4::uuid[])
       AND start_at < $6 AND coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END) > $5
       AND NOT (id = ANY ($7::uuid[]))`,
    [place.subAccountId, place.accountId, [...who.userIds], [...who.resourceIds], new Date(from - DAY), new Date(to + DAY), [...exceptIds]],
  );
  const out: Busy[] = [
    ...(await outsideBusy(db, place, who.userIds, from - DAY, to + DAY, exceptIds)),
    ...(await busyElsewhere(db, who.userIds, from, to)),
    ...(await blockBusy(db, place, { userIds: who.userIds, resourceIds: who.resourceIds, calendarIds: [] }, from, to)),
  ];
  for (const row of found) {
    for (const o of occurrencesOf(row)) {
      if (o.state === 'cancelled' || o.end < from - DAY || o.start > to + DAY) continue;
      out.push({
        bookingId: row.id,
        calendarId: row.calendar_id,
        userIds: row.user_ids,
        resourceIds: row.resource_ids,
        start: o.start,
        end: o.end,
        seats: row.seats,
        bufferBefore: row.buffer_before,
        bufferAfter: row.buffer_after,
      });
    }
  }
  return out;
}

export async function busyElsewhere(db: ClientBase, userIds: readonly string[], from: number, to: number): Promise<Busy[]> {
  if (userIds.length === 0) return [];
  const found = await rows<Pick<BusyRow, 'user_ids' | 'start_at' | 'end_at' | 'buffer_before' | 'buffer_after' | 'recurrence' | 'exceptions'>>(
    db,
    'SELECT user_ids, start_at, end_at, buffer_before, buffer_after, recurrence, exceptions FROM calendars_users_busy_elsewhere($1::uuid[], $2, $3)',
    [[...userIds], new Date(from - DAY), new Date(to + DAY)],
  );
  const out: Busy[] = [];
  for (const row of found) {
    for (const o of occurrencesOf(row)) {
      if (o.state === 'cancelled' || o.end < from - DAY || o.start > to + DAY) continue;
      out.push({ bookingId: null, calendarId: null, userIds: row.user_ids, resourceIds: [], start: o.start, end: o.end, seats: 1, bufferBefore: row.buffer_before, bufferAfter: row.buffer_after });
    }
  }
  return out;
}

export async function outsideBusy(db: ClientBase, place: Place, userIds: readonly string[], from: number, to: number, exceptIds: readonly string[] = []): Promise<Busy[]> {
  if (userIds.length === 0) return [];
  const found = await rows<{ user_id: string; start: string; end: string }>(
    db,
    `SELECT o.data->>'userId' AS user_id, e->>'start' AS start, e->>'end' AS end
     FROM calendar_objects o, jsonb_array_elements(coalesce(o.data->'busy', '[]'::jsonb)) AS e
     WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.kind = $3 AND o.deleted_at IS NULL
       AND o.data->>'kind' = 'calendar' AND o.data->>'status' <> 'disconnected' AND o.data->>'userId' = ANY ($4::text[])
       AND (e ? 'bookingId' OR EXISTS (SELECT 1 FROM jsonb_array_elements(o.data->'calendars') AS c WHERE c->>'id' = e->>'calendarId' AND (c->>'blocks')::boolean))
       AND NOT coalesce(e->>'bookingId' = ANY ($7::text[]), false)
       AND (e->>'start')::timestamptz < $6 AND (e->>'end')::timestamptz > $5`,
    [place.subAccountId, place.accountId, KINDS.connection, [...userIds], new Date(from), new Date(to), [...exceptIds]],
  );
  return found.map((e) => ({ bookingId: null, calendarId: null, userIds: [e.user_id], resourceIds: [], start: Date.parse(e.start), end: Date.parse(e.end), seats: 1, bufferBefore: 0, bufferAfter: 0 }));
}

export interface Team {
  userIds: string[];
  resourceIds: string[];
}

export interface Setting {
  calendarId: string;
  cal: CalendarData;
  userHours: Map<string, Hours>;
  resourceHours: Map<string, Hours>;
  busy: Busy[];
  now: number;
  window: boolean;
  byHand?: boolean;
}

const DEFAULT_WEEK = (timeZone: string): Hours => ({
  timeZone,
  weekly: (['mon', 'tue', 'wed', 'thu', 'fri'] as const).map((day) => ({ day, windows: [{ opens: '09:00', closes: '17:00' }] })),
  exceptions: [],
});

export async function hoursOf(db: ClientBase, place: Place, userIds: readonly string[], resourceIds: readonly string[], calendarZone: string): Promise<{ users: Map<string, Hours>; resources: Map<string, Hours> }> {
  const users = new Map<string, Hours>();
  const resources = new Map<string, Hours>();
  if (userIds.length) {
    const found = await rows<{ owner: string; hours: Hours }>(
      db,
      `SELECT data->>'ownerId' AS owner, data->'hours' AS hours FROM calendar_objects
       WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL AND data->>'ownerId' = ANY ($4::text[])`,
      [place.subAccountId, place.accountId, KINDS.schedule, [...userIds]],
    );
    for (const row of found) users.set(row.owner, row.hours);
  }
  if (resourceIds.length) {
    const found = await rows<{ id: string; hours: Hours }>(
      db,
      `SELECT id, data->'hours' AS hours FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = ANY ($4::uuid[]) AND deleted_at IS NULL`,
      [place.subAccountId, place.accountId, KINDS.resource, [...resourceIds]],
    );
    for (const row of found) resources.set(row.id, row.hours);
  }
  for (const id of userIds) if (!users.has(id)) users.set(id, DEFAULT_WEEK(calendarZone));
  return { users, resources };
}

export function teamsOf(cal: CalendarData, pickedUser: string | null, roundRobinOrder: readonly string[] | null = null): Team[] {
  const pool = cal.assignment.userIds;
  let users: string[][];
  if (pool.length === 0) users = [[]];
  else if (cal.assignment.mode === 'collective') users = [[...pool]];
  else if (cal.assignment.mode === 'one') users = [[pool[0] as string]];
  else if (pickedUser !== null) users = [[pickedUser]];
  else users = (roundRobinOrder ?? pool).map((id) => [id]);
  const need = cal.resources;
  const resources = need === null ? [[]] : need.pick === 'all' ? [[...need.resourceIds]] : need.resourceIds.map((id) => [id]);
  const out: Team[] = [];
  for (const u of users) for (const r of resources) out.push({ userIds: u, resourceIds: r });
  return out;
}

export type Refusal = 'hours' | 'notice' | 'window' | 'busy' | 'full' | 'seats' | 'day';

export interface Fit {
  ok: boolean;
  why: Refusal | null;
  seatsLeft: number | null;
}

function openFor(s: Setting, team: Team, from: number, to: number): Span[] {
  const sets: Span[][] = [];
  if (s.cal.hours) sets.push(merge(openSpans(s.cal.hours, from, to)));
  for (const id of team.userIds) sets.push(merge(openSpans(s.userHours.get(id) ?? DEFAULT_WEEK(s.cal.timeZone), from, to)));
  for (const id of team.resourceIds) {
    const hours = s.resourceHours.get(id);
    sets.push(hours ? merge(openSpans(hours, from, to)) : []);
  }
  if (sets.length === 0) sets.push(merge(openSpans(DEFAULT_WEEK(s.cal.timeZone), from, to)));
  let open = sets[0] ?? [];
  for (const next of sets.slice(1)) open = intersect(open, next);
  return open;
}

export function fits(s: Setting, team: Team, start: number, end: number, seats: number, options: { open?: Span[]; skipRules?: boolean } = {}): Fit {
  const open = options.open ?? openFor(s, team, start - DAY, end + DAY);
  if (team.resourceIds.some((id) => !s.resourceHours.has(id))) return { ok: false, why: 'hours', seatsLeft: null };
  if (s.byHand !== true && !covers(open, start, end)) return { ok: false, why: 'hours', seatsLeft: null };
  if (!options.skipRules) {
    if (s.byHand !== true && start < s.now + s.cal.noticeMinutes * MINUTE) return { ok: false, why: 'notice', seatsLeft: null };
    if (s.window && start > s.now + s.cal.windowDays * DAY) return { ok: false, why: 'window', seatsLeft: null };
    if (s.window && s.byHand !== true && dayIsFull(s, team, start)) return { ok: false, why: 'day', seatsLeft: null };
  }
  const before = s.cal.bufferBeforeMinutes * MINUTE;
  const after = s.cal.bufferAfterMinutes * MINUTE;
  const mine: Span = { start, end };
  const padded: Span = { start: start - before, end: end + after };
  const members = new Set([...team.userIds, ...team.resourceIds]);
  const holdsTheTeam = (b: Busy) => (members.size === 0 ? b.calendarId === s.calendarId : [...b.userIds, ...b.resourceIds].some((id) => members.has(id)));
  let taken = 0;
  for (const b of s.busy) {
    if (b.blockId !== undefined) {
      const blocks = b.calendarId !== null ? b.calendarId === s.calendarId : [...b.userIds, ...b.resourceIds].some((id) => members.has(id));
      if (blocks && overlaps(padded, { start: b.start, end: b.end })) return { ok: false, why: 'busy', seatsLeft: null };
      continue;
    }
    if (s.cal.seats > 1 && b.calendarId === s.calendarId && b.start === start && b.end === end) {
      taken += b.seats;
      continue;
    }
    if (!holdsTheTeam(b)) continue;
    const theirs: Span = { start: b.start - b.bufferBefore * MINUTE, end: b.end + b.bufferAfter * MINUTE };
    if (overlaps(padded, { start: b.start, end: b.end }) || overlaps(mine, theirs)) return { ok: false, why: 'busy', seatsLeft: null };
  }
  const left = Math.max(1, s.cal.seats) - taken;
  if (left <= 0) return { ok: false, why: 'full', seatsLeft: 0 };
  if (left < seats) return { ok: false, why: 'seats', seatsLeft: left };
  return { ok: true, why: null, seatsLeft: s.cal.seats > 1 ? left : null };
}

export function working(s: Setting, team: Team, start: number, end: number): boolean {
  return team.userIds.every((id) => covers(merge(openSpans(s.userHours.get(id) ?? DEFAULT_WEEK(s.cal.timeZone), start - DAY, end + DAY)), start, end));
}

export function byHandTeam(setting: Setting, loose: Setting, teams: readonly Team[], occurrences: readonly { start: number; end: number }[], seats: number, roundRobin: boolean): Team | undefined {
  const free = (t: Team) => occurrences.every((o) => fits(loose, t, o.start, o.end, seats).ok);
  if (!roundRobin) return teams.find(free);
  const works = (t: Team) => occurrences.every((o) => working(setting, t, o.start, o.end));
  const someoneWorks = teams.some(works);
  return teams.find((t) => free(t) && (!someoneWorks || works(t)));
}

export function calendarOpen(s: Setting, start: number, end: number): boolean {
  return s.cal.hours !== null && covers(merge(openSpans(s.cal.hours, start - DAY, end + DAY)), start, end);
}

function lengthIn(spans: readonly Span[], from: number, to: number): number {
  return spans.reduce((n, span) => n + Math.max(0, Math.min(span.end, to) - Math.max(span.start, from)), 0);
}

export function narrowedBy(s: Setting, teams: readonly Team[], from: number, to: number): Team {
  if (!s.cal.hours) return { userIds: [], resourceIds: [] };
  const open = merge(openSpans(s.cal.hours, from, to));
  const want = lengthIn(open, from, to);
  const offered = merge(teams.flatMap((team) => openFor(s, team, from, to)));
  if (lengthIn(intersect(open, offered), from, to) >= want) return { userIds: [], resourceIds: [] };
  const lacks = (hours: Hours | undefined) => lengthIn(intersect(open, hours ? merge(openSpans(hours, from, to)) : []), from, to) < want;
  const users = new Set<string>();
  const resources = new Set<string>();
  for (const team of teams) {
    for (const id of team.userIds) if (lacks(s.userHours.get(id) ?? DEFAULT_WEEK(s.cal.timeZone))) users.add(id);
    for (const id of team.resourceIds) if (lacks(s.resourceHours.get(id))) resources.add(id);
  }
  return { userIds: [...users], resourceIds: [...resources] };
}

function anchorsOf(s: Setting, team: Team, from: number, to: number): Span[] {
  if (s.cal.hours) return openSpans(s.cal.hours, from, to);
  const anchors: Span[] = [];
  for (const id of team.userIds) for (const item of openSpans(s.userHours.get(id) ?? DEFAULT_WEEK(s.cal.timeZone), from, to)) anchors.push(item);
  for (const id of team.resourceIds) {
    const hours = s.resourceHours.get(id);
    if (hours) for (const item of openSpans(hours, from, to)) anchors.push(item);
  }
  if (team.userIds.length === 0 && team.resourceIds.length === 0) for (const item of openSpans(DEFAULT_WEEK(s.cal.timeZone), from, to)) anchors.push(item);
  return anchors;
}

function dayIsFull(s: Setting, team: Team, start: number): boolean {
  const max = s.cal.maxPerDay ?? null;
  if (max === null) return false;
  const day = localOf(start, s.cal.timeZone).date;
  const from = resolveLocal(day, '00:00', s.cal.timeZone).at;
  const to = resolveLocal(addDays(day, 1), '00:00', s.cal.timeZone).at;
  const ofDay = s.busy.filter((b) => b.bookingId !== null && b.blockId === undefined && b.calendarId === s.calendarId && b.start >= from && b.start < to);
  const count = (pick: (b: Busy) => boolean) => new Set(ofDay.filter(pick).map((b) => `${b.bookingId}:${b.start}`)).size;
  if (team.userIds.length === 0) return count(() => true) >= max;
  return team.userIds.some((id) => count((b) => b.userIds.includes(id)) >= max);
}

export function onGrid(s: Setting, team: Team, start: number): boolean {
  const step = Math.max(1, s.cal.slotIntervalMinutes) * MINUTE;
  return anchorsOf(s, team, start - DAY, start + 1).some((a) => a.start <= start && start < a.end && (start - a.start) % step === 0);
}

export interface SlotFound {
  start: number;
  end: number;
  team: Team;
  seatsLeft: number | null;
}

export function slots(s: Setting, teams: readonly Team[], from: number, to: number, minutes: number, seats: number): SlotFound[] {
  const found = new Map<number, SlotFound>();
  const step = Math.max(1, s.cal.slotIntervalMinutes) * MINUTE;
  const length = minutes * MINUTE;
  for (const team of teams) {
    const open = openFor(s, team, from - DAY, to + DAY);
    for (const anchor of anchorsOf(s, team, from - DAY, to)) {
      for (let t = anchor.start; t < anchor.end; t += step) {
        if (t < from || t >= to || found.has(t)) continue;
        const fit = fits(s, team, t, t + length, seats, { open });
        if (fit.ok) found.set(t, { start: t, end: t + length, team, seatsLeft: fit.seatsLeft });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.start - b.start);
}

export const ROUND_ROBIN_DAYS = 30;

export async function roundRobinOrder(db: ClientBase, place: Place, calendarId: string, pool: readonly string[]): Promise<string[]> {
  const found = await rows<{ user_id: string; n: string; last: Date }>(
    db,
    `SELECT u AS user_id, count(*) FILTER (WHERE created_at > now() - make_interval(days => $4)) AS n, max(created_at) AS last
     FROM bookings, unnest(user_ids) AS u
     WHERE sub_account_id = $1 AND account_id = $2 AND calendar_id = $3 AND ${LIVE}
     GROUP BY u`,
    [place.subAccountId, place.accountId, calendarId, ROUND_ROBIN_DAYS],
  );
  const stats = new Map(found.map((r) => [r.user_id, { n: Number(r.n), last: r.last.getTime() }]));
  return [...pool].sort((a, b) => {
    const x = stats.get(a) ?? { n: 0, last: 0 };
    const y = stats.get(b) ?? { n: 0, last: 0 };
    return x.n - y.n || x.last - y.last || (a < b ? -1 : a > b ? 1 : 0);
  });
}

export function poolOf(cal: CalendarData): Team {
  return { userIds: [...cal.assignment.userIds], resourceIds: [...(cal.resources?.resourceIds ?? [])] };
}

export async function settingFor(db: ClientBase, place: Place, calendarId: string, cal: CalendarData, from: number, to: number, now: number, exceptIds: readonly string[] = []): Promise<Setting> {
  const pool = poolOf(cal);
  const { users, resources } = await hoursOf(db, place, pool.userIds, pool.resourceIds, cal.timeZone);
  const busy = await busyTimes(db, place, pool, from, to, exceptIds);
  if (pool.userIds.length === 0 && pool.resourceIds.length === 0) for (const item of (await calendarBusy(db, place, calendarId, from, to, exceptIds))) busy.push(item);
  for (const item of await blockBusy(db, place, { userIds: [], resourceIds: [], calendarIds: [calendarId] }, from, to)) busy.push(item);
  return { calendarId, cal, userHours: users, resourceHours: resources, busy, now, window: true };
}

async function calendarBusy(db: ClientBase, place: Place, calendarId: string, from: number, to: number, exceptIds: readonly string[]): Promise<Busy[]> {
  const found = await rows<BusyRow>(
    db,
    `SELECT id, calendar_id, status, start_at, end_at, seats, user_ids, resource_ids, buffer_before, buffer_after, recurrence, exceptions
     FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND calendar_id = $3 AND ${LIVE}
       AND start_at < $5 AND coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END) > $4
       AND NOT (id = ANY ($6::uuid[]))`,
    [place.subAccountId, place.accountId, calendarId, new Date(from - DAY), new Date(to + DAY), [...exceptIds]],
  );
  return found.flatMap((row) =>
    occurrencesOf(row)
      .filter((o) => o.state !== 'cancelled')
      .map((o) => ({ bookingId: row.id, calendarId: row.calendar_id, userIds: [], resourceIds: [], start: o.start, end: o.end, seats: row.seats, bufferBefore: row.buffer_before, bufferAfter: row.buffer_after })),
  );
}
