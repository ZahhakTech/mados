// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { RelayRefusal, RelayUncertain, refusalPasses, refusalStands } from '@mados/relay';
import { uuidv7 } from '@mados/tools';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { KINDS } from './store.ts';
import { occurrencesBetween, occurrencesRead, type SeriesException, type SeriesRule } from './availability.ts';
import { dayWords, localOf } from './time.ts';

export interface OutsideProvider {
  includesGoogleMeet?: boolean;
  connectMailbox?(mailboxId: string, userId: string, place: { accountId: string; subAccountId: string }): Promise<{ account: string; calendars: { id: string; name: string }[] }>;
  kind: 'calendar' | 'video';
  connect(
    code: string,
    userId: string,
    sign?: { state: string; redirectUri: string; place: { accountId: string; subAccountId: string } },
  ): Promise<{
    meetAccount?: string;
    account: string;
    calendars: { id: string; name: string }[];
    direction?: { version: number; givenAt: string };
  }>;
  approvalUrl?(state: string, redirectUri: string, userId: string, place?: { accountId: string; subAccountId: string }): string | Promise<string>;
  busy?(account: string, calendarIds: readonly string[], from: string, to: string): Promise<OutsideEvent[]>;
  push?(account: string, calendarId: string, event: { ourId: string; title: string; start: string; end: string; videoUrl?: string; private?: boolean }, options?: { again?: boolean }): Promise<{ eventId: string }>;
  remove?(account: string, calendarId: string, ourId: string): Promise<void>;
  meeting?(account: string, booking: { bookingId: string; title: string; start: string; end: string }, options?: { again?: boolean }): Promise<{ id: string; url: string }>;
  moveMeeting?(account: string, meeting: { bookingId: string; url: string; title: string; start: string; end: string }): Promise<void>;
  endMeeting?(account: string, meeting: { bookingId: string; url: string }): Promise<void>;
  onNotice?(listener: (notice: { account: string; userId: string; eventId: string | null; revoked: boolean }) => void | Promise<void>): () => void;
  release?(account: string): Promise<void>;
  spend?(code: string): Promise<void>;
  forSubAccount?(subAccountId: string): OutsideProvider;
}

const actingFor = (provider: OutsideProvider, subAccountId: string): OutsideProvider => provider.forSubAccount?.(subAccountId) ?? provider;

export type OutsideProviders = Readonly<Record<string, OutsideProvider>>;

export interface CalendarSignIn {
  redirectUri(network: string): string;
  state(place: { subAccountId: string; startedBy?: string | null }, network: string, origin: string | null, object?: string): string;
  check(state: string, place: { subAccountId: string }, network: string, object?: string): boolean;
  callback(request: Request): Promise<Response>;
}

export const CALENDAR_CALLBACK_PATH = '/calendars/callback';

export interface OutsideEvent {
  id: string;
  calendarId: string;
  start: string;
  end: string;
  title?: string | null;
  copy?: 'moved' | 'deleted';
}

const HORIZON_DAYS = 1_600;
const DAY = 86_400_000;

interface ConnectionRow {
  sub_account_id: string;
  account_id: string;
  id: string;
  data: {
    userId: string;
    provider: string;
    kind: 'calendar' | 'video';
    account: string;
    status: 'connected' | 'broken' | 'disconnected';
    calendars: { id: string; name: string; blocks: boolean; receivesBookings: boolean }[];
    busy?: { id: string; calendarId: string; start: string; end: string; bookingId?: string }[];
    lastSyncedAt: string | null;
  };
}

export interface Sync {
  stop(): void;
  notice(provider: string, notice: { account: string; eventId: string | null; revoked: boolean }): Promise<void>;
}

export function freedBusy(data: Pick<ConnectionRow['data'], 'calendars' | 'busy'>, since: number, now: NonNullable<ConnectionRow['data']['busy']> = []): { from: number; to: number } | null {
  const blocking = new Set(data.calendars.filter((c) => c.blocks).map((c) => c.id));
  const stays = new Set(now.map((e) => `${e.id} ${e.calendarId} ${Date.parse(e.start)} ${Date.parse(e.end)}`));
  const freed = (data.busy ?? []).filter((e) => blocking.has(e.calendarId) && Date.parse(e.end) > since && !stays.has(`${e.id} ${e.calendarId} ${Date.parse(e.start)} ${Date.parse(e.end)}`));
  if (freed.length === 0) return null;
  return {
    from: freed.reduce((least, e) => Math.min(least, Date.parse(e.start)), Number.POSITIVE_INFINITY),
    to: freed.reduce((most, e) => Math.max(most, Date.parse(e.end)), Number.NEGATIVE_INFINITY),
  };
}

export function startSync(options: { migrator: Pool; providers: OutsideProviders; now: () => number; pollMs?: number; onError?: (error: unknown) => void }): Sync {
  const { migrator, providers } = options;
  const onError = options.onError ?? (() => undefined);
  const stops: (() => void)[] = [];
  let stopped = false;

  for (const [name, provider] of Object.entries(providers)) {
    if (!provider.onNotice) continue;
    stops.push(
      provider.onNotice(async (notice) => {
        try {
          await syncAccount(migrator, name, provider, notice, options.now, onError);
        } catch (error) {
          onError(error);
        }
      }),
    );
  }

  let running = false;
  const writes: WriteTimes = new Map();
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    void pushNew(migrator, providers, options.now, writes, onError)
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, options.pollMs ?? 150);
  timer.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const stop of stops) stop();
    },
    async notice(name, notice) {
      const provider = providers[name];
      if (provider) await syncAccount(migrator, name, provider, notice, options.now, onError);
    },
  };
}

async function markBroken(migrator: Pool, conn: Pick<ConnectionRow, 'sub_account_id' | 'id'>): Promise<void> {
  await migrator.query(`UPDATE calendar_objects SET data = data || '{"status": "broken"}'::jsonb, version = version + 1 WHERE sub_account_id = $1 AND id = $2`, [conn.sub_account_id, conn.id]);
}

export const PARKED = 'infinity';

export const unparkWhen = (changed: string) => `sync_claimed_until = CASE WHEN ${changed} AND sync_claimed_until = '${PARKED}'::timestamptz THEN NULL ELSE sync_claimed_until END`;

export async function unpark(db: { query(text: string, values?: unknown[]): Promise<unknown> }, subAccountId: string, userId: string): Promise<void> {
  await db.query(`UPDATE bookings SET sync_claimed_until = NULL WHERE sub_account_id = $1 AND user_ids[1] = $2::uuid AND synced_at IS NULL AND sync_claimed_until = '${PARKED}'::timestamptz`, [subAccountId, userId]);
}

export async function unparkUncopied(db: { query(text: string, values?: unknown[]): Promise<unknown> }, subAccountId: string, userId: string): Promise<void> {
  await db.query(
    `UPDATE bookings SET sync_claimed_until = NULL
      WHERE sub_account_id = $1 AND user_ids[1] = $2::uuid AND synced_at IS NULL AND sync_claimed_until = '${PARKED}'::timestamptz
        AND outside_event_id IS NULL AND outside_event_ids = '{}'::jsonb`,
    [subAccountId, userId],
  );
}

async function syncAccount(migrator: Pool, providerName: string, provider: OutsideProvider, notice: { account: string; eventId: string | null; revoked: boolean }, clock: () => number, onError: (error: unknown) => void): Promise<void> {
  const { rows } = await migrator.query<ConnectionRow & { live: boolean }>(
    `SELECT sub_account_id, account_id, id, data, tenancy.sub_account_live(account_id, sub_account_id) AS live FROM calendar_objects
     WHERE kind = $1 AND deleted_at IS NULL AND data->>'provider' = $2 AND data->>'account' = $3 AND data->>'status' <> 'disconnected'`,
    [KINDS.connection, providerName, notice.account],
  );
  for (const conn of rows) {
    if (!conn.live && !notice.revoked) continue;
    if (notice.revoked) {
      await markBroken(migrator, conn);
      continue;
    }
    const asked = actingFor(provider, conn.sub_account_id);
    if (conn.data.kind !== 'calendar' || !asked.busy) continue;
    let read: OutsideEvent[];
    try {
      const now = clock();
      read = await asked.busy(conn.data.account, conn.data.calendars.map((c) => c.id), new Date(now - DAY).toISOString(), new Date(now + HORIZON_DAYS * DAY).toISOString());
    } catch (error) {
      const failure = failureOf(error);
      if (failure === 'broken') await markBroken(migrator, conn);
      else if (failure !== 'later') onError(error);
      continue;
    }
    const now = clock();
    const rows = await usersBookings(migrator, conn);
    const changed = copiesChanged(conn, rows, read, now);
    const busy = [
      ...read.filter((e) => e.copy === undefined).map((e) => ({ id: e.id, calendarId: e.calendarId, start: e.start, end: e.end })),
      ...changed.filter((c) => c.kind === 'moved').map((c) => ({ id: c.event.id, calendarId: c.event.calendarId, start: c.event.start, end: c.event.end, bookingId: c.booking.id })),
    ];
    await migrator.query(
      `UPDATE calendar_objects SET data = data || jsonb_build_object('busy', $3::jsonb, 'lastSyncedAt', $4::text, 'status', 'connected'), version = version + 1
       WHERE sub_account_id = $1 AND id = $2`,
      [conn.sub_account_id, conn.id, JSON.stringify(busy), new Date(clock()).toISOString()],
    );
    if (conn.data.status === 'broken') await unpark(migrator, conn.sub_account_id, conn.data.userId);
    const freed = freedBusy(conn.data, clock(), busy);
    if (freed) {
      await migrator.query('SELECT calendars_recheck_clashes_in($1::uuid, ARRAY[$2::uuid], ARRAY[$3::uuid], $4::timestamptz, $5::timestamptz)', [
        conn.account_id,
        conn.sub_account_id,
        conn.data.userId,
        new Date(freed.from),
        new Date(freed.to),
      ]);
    }
    await findClashes(migrator, conn, rows, read.filter((e) => e.copy === undefined), changed, now);
    if (asked.push) await seriesComeIntoWindow(migrator, conn, rows, now);
  }
}

interface OutsideCopies {
  outside_event_id: string | null;
  outside_event_ids: Record<string, string>;
  outside_event_at: Record<string, string>;
}

interface CopyHome {
  connection: string;
  calendar: string;
}

interface BookingAt extends OutsideCopies {
  id: string;
  calendar_id: string;
  status: string;
  start_at: Date;
  end_at: Date;
  time_zone: string;
  recurrence: SeriesRule | null;
  exceptions: SeriesException[];
  user_ids: string[];
  synced_at: Date | null;
  name: string | null;
  outside_calendar: CopyHome | null;
}

async function usersBookings(migrator: Pool, conn: ConnectionRow): Promise<BookingAt[]> {
  const { rows } = await migrator.query<BookingAt>(
    `SELECT b.id, b.calendar_id, b.status, b.start_at, b.end_at, b.time_zone, b.recurrence, b.exceptions, b.user_ids, b.synced_at,
       b.outside_event_id, b.outside_event_ids, b.outside_event_at, b.outside_calendar, c.data->>'name' AS name
     FROM bookings b JOIN calendar_objects c ON c.sub_account_id = b.sub_account_id AND c.id = b.calendar_id
     WHERE b.sub_account_id = $1 AND $2 = ANY (b.user_ids) AND b.status <> 'cancelled' AND coalesce(b.series_end_at, b.end_at) > now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = b.sub_account_id AND r.account_id = b.account_id AND r.kind = 'booking' AND r.id = b.id AND r.deleted_at IS NOT NULL)`,
    [conn.sub_account_id, conn.data.userId],
  );
  return rows;
}

const windowOf = (now: number) => ({ from: now - DAY, to: now + HORIZON_DAYS * DAY });

function liveOccurrences(b: Pick<BookingAt, 'status' | 'start_at' | 'end_at' | 'recurrence' | 'exceptions'> & OutsideCopies, now: number): { originalDate: string | null; start: number; end: number; eventId: string | null; index: number; count: number }[] {
  if (!b.recurrence) return [{ originalDate: null, start: b.start_at.getTime(), end: b.end_at.getTime(), eventId: b.outside_event_id, index: 1, count: 1 }];
  const { from, to } = windowOf(now);
  return occurrencesBetween(b, from, to)
    .filter((o) => !o.cancelled && o.originalDate !== null)
    .map((o) => ({ originalDate: o.originalDate, start: o.start, end: o.end, eventId: o.originalDate === null ? null : (b.outside_event_ids[o.originalDate] ?? null), index: o.index, count: o.count }));
}

function receivingOf(conns: readonly ConnectionRow[], providers?: OutsideProviders): { conn: ConnectionRow; calendar: string } | null {
  for (const conn of conns) {
    if (conn.data.kind !== 'calendar' || (providers !== undefined && !providers[conn.data.provider]?.push)) continue;
    const calendar = conn.data.calendars.find((c) => c.receivesBookings);
    if (calendar) return { conn, calendar: calendar.id };
  }
  return null;
}

interface CopyChanged {
  booking: BookingAt;
  occurrence: ReturnType<typeof liveOccurrences>[number];
  event: OutsideEvent;
  kind: 'moved' | 'deleted';
}

function copiesChanged(conn: ConnectionRow, rows: readonly BookingAt[], read: readonly OutsideEvent[], now: number): CopyChanged[] {
  const copies = read.filter((e) => e.copy !== undefined);
  if (copies.length === 0) return [];
  const receiving = receivingOf([conn]);
  const out: CopyChanged[] = [];
  for (const b of rows) {
    const home = b.outside_calendar ?? (receiving !== null && b.user_ids[0] === conn.data.userId ? { connection: conn.id, calendar: receiving.calendar } : null);
    if (home === null || home.connection !== conn.id) continue;
    for (const o of liveOccurrences(b, now)) {
      const event = o.eventId === null ? undefined : copies.find((e) => e.id === o.eventId && e.calendarId === home.calendar);
      if (event === undefined) continue;
      if (event.copy === 'deleted') {
        if (b.synced_at !== null) out.push({ booking: b, occurrence: o, event, kind: 'deleted' });
      }
      else if (Date.parse(event.start) !== o.start || Date.parse(event.end) !== o.end) out.push({ booking: b, occurrence: o, event, kind: 'moved' });
    }
  }
  return out;
}

const CALENDAR_WORDS: Readonly<Record<string, string>> = { google: 'Google', outlook: 'Outlook', icloud: 'iCloud' };

async function findClashes(migrator: Pool, conn: ConnectionRow, rows: readonly BookingAt[], busy: readonly OutsideEvent[], changed: readonly CopyChanged[], now: number): Promise<void> {
  const blocking = new Set(conn.data.calendars.filter((c) => c.blocks).map((c) => c.id));
  const found: { bookingId: string; occurrenceDate: string | null; eventId: string; message: string; kind?: 'moved' | 'deleted'; at?: string; calendar?: string; when?: string }[] = [];
  const atWords = (start: number, zone: string, single: boolean) => {
    const time = localOf(start, zone).time;
    return single ? `at ${time}` : `on ${dayWords(start, zone)} at ${time}`;
  };
  for (const b of rows) {
    const name = b.name ?? 'An appointment';
    for (const o of liveOccurrences(b, now)) {
      const at = atWords(o.start, b.time_zone, o.originalDate === null);
      for (const e of busy) {
        if (!blocking.has(e.calendarId) || e.id === o.eventId) continue;
        if (Date.parse(e.start) < o.end && Date.parse(e.end) > o.start) {
          const other = e.title?.trim() ? e.title.trim() : 'a busy event in the outside calendar';
          found.push({ bookingId: b.id, occurrenceDate: o.originalDate, eventId: e.id, message: `${name} ${at} clashes with ${other}.` });
        }
      }
    }
  }
  const calendar = CALENDAR_WORDS[conn.data.provider] ?? 'outside calendar';
  for (const c of changed) {
    const b = c.booking;
    const o = c.occurrence;
    const at = atWords(o.start, b.time_zone, o.originalDate === null);
    if (c.kind === 'moved') {
      const to = Date.parse(c.event.start);
      found.push({
        bookingId: b.id,
        occurrenceDate: o.originalDate,
        eventId: c.event.id,
        kind: 'moved',
        at: timesOf(to, Date.parse(c.event.end)),
        message: `${b.name ?? 'An appointment'} ${at}: its copy in the outside calendar was moved to ${dayWords(to, b.time_zone)} at ${localOf(to, b.time_zone).time}.`,
      });
    } else {
      const when = o.originalDate === null ? `on ${dayWords(o.start, b.time_zone)} ${at}` : at;
      found.push({
        bookingId: b.id,
        occurrenceDate: o.originalDate,
        eventId: c.event.id,
        kind: 'deleted',
        at: timesOf(o.start, o.end),
        calendar,
        when,
        message: `Your ${calendar} event for ${b.name ?? 'an appointment'} ${when} was deleted; the appointment still stands.`,
      });
    }
  }
  for (const clash of found) {
    const exists = await migrator.query(
      `SELECT 1 FROM calendar_objects WHERE sub_account_id = $1 AND kind = $2 AND data->>'bookingId' = $3 AND data->>'outsideEventId' = $4 AND data->>'occurrenceDate' IS NOT DISTINCT FROM $5
         AND (data->>'status' = 'open' OR ($6::text IS NOT NULL AND data->>'kind' = $6 AND data->>'at' = $7))`,
      [conn.sub_account_id, KINDS.clash, clash.bookingId, clash.eventId, clash.occurrenceDate, clash.kind ?? null, clash.at ?? null],
    );
    if ((exists.rowCount ?? 0) > 0) continue;
    await migrator.query(`INSERT INTO calendar_objects (sub_account_id, account_id, kind, id, data) VALUES ($1, $2, $3, $4, $5::jsonb)`, [
      conn.sub_account_id,
      conn.account_id,
      KINDS.clash,
      uuidv7(),
      JSON.stringify({
        userId: conn.data.userId,
        bookingId: clash.bookingId,
        ...(clash.occurrenceDate === null ? {} : { occurrenceDate: clash.occurrenceDate }),
        outsideEventId: clash.eventId,
        ...(clash.kind === undefined ? {} : { kind: clash.kind, at: clash.at }),
        ...(clash.calendar === undefined ? {} : { calendar: clash.calendar, when: clash.when }),
        message: clash.message,
        status: 'open',
        fix: null,
      }),
    ]);
  }
}

async function seriesComeIntoWindow(migrator: Pool, conn: ConnectionRow, rows: readonly BookingAt[], now: number): Promise<void> {
  if (conn.data.kind !== 'calendar' || !conn.data.calendars.some((c) => c.receivesBookings)) return;
  const due = rows
    .filter((b) => b.recurrence !== null && b.user_ids[0] === conn.data.userId && b.synced_at !== null && liveOccurrences(b, now).some((o) => o.eventId === null && b.outside_event_at[o.originalDate ?? ''] === undefined))
    .map((b) => b.id);
  if (due.length === 0) return;
  await migrator.query(`UPDATE bookings SET synced_at = NULL, sync_attempts = 0 WHERE sub_account_id = $1 AND id = ANY ($2::uuid[]) AND synced_at IS NOT NULL`, [conn.sub_account_id, due]);
}

interface NewBooking extends OutsideCopies {
  privateCopy: boolean;
  sub_account_id: string;
  id: string;
  sync_attempts: number;
  status: string;
  start_at: Date;
  end_at: Date;
  recurrence: SeriesRule | null;
  exceptions: SeriesException[];
  user_ids: string[];
  location: { kind: string; videoUrl: string | null; provider?: string | null };
  name: string | null;
  outside_calendar: CopyHome | null;
  trashed: boolean;
}

const WRITES_PER_SECOND = 10;
const WRITE_WINDOW_MS = 1_000;
const ROUND_GAP_SECONDS = 1;

type WriteTimes = Map<string, number[]>;

function writeLeft(times: WriteTimes, connection: string): boolean {
  const since = performance.now() - WRITE_WINDOW_MS;
  const recent = (times.get(connection) ?? []).filter((t) => t > since);
  if (recent.length === 0) times.delete(connection);
  else times.set(connection, recent);
  return recent.length < WRITES_PER_SECOND;
}

function wrote(times: WriteTimes, connection: string): void {
  const recent = times.get(connection) ?? [];
  recent.push(performance.now());
  times.set(connection, recent);
}

const occurrenceRef = (bookingId: string, date: string, ids: Readonly<Record<string, string>>, primary: string | null): string =>
  (primary === null ? Object.keys(ids).length === 0 : ids[date] === primary) ? bookingId : `${bookingId}:${date}`;

const timesOf = (start: number, end: number) => `${new Date(start).toISOString()}/${new Date(end).toISOString()}`;

interface SeriesOutside {
  ids: Record<string, string>;
  at: Record<string, string>;
  primary: string | null;
  home: CopyHome | null;
  more: boolean;
  later: boolean;
  park: boolean;
  refused: ConnectionRow | null;
  retryAfter: number;
}

interface CopyPlan {
  holder: { conn: ConnectionRow; calendar: string } | null;
  dest: { conn: ConnectionRow; calendar: string } | null;
}

type Push = NonNullable<OutsideProvider['push']>;

async function pushCopy(migrator: Pool, dest: NonNullable<CopyPlan['dest']>, push: Push, event: Parameters<Push>[2], again: boolean): Promise<{ eventId: string }> {
  const { conn, calendar } = dest;
  const record = (refused: boolean) => migrator.query(
    `UPDATE calendar_objects SET data = CASE WHEN $4 THEN data || '{"writeRefused":true}'::jsonb ELSE data - 'writeRefused' END, version = version + 1
     WHERE sub_account_id = $1 AND id = $2 AND deleted_at IS NULL AND data->>'status' = 'connected'
       AND data->'calendars' @> jsonb_build_array(jsonb_build_object('id', $3::text, 'receivesBookings', true))
       AND (data ? 'writeRefused') <> $4`,
    [conn.sub_account_id, conn.id, calendar, refused],
  );
  let copy;
  try {
    copy = await push(conn.data.account, calendar, event, { again });
  } catch (error) {
    if (error instanceof Error && error.name === 'CalendarWriteRefused') await record(true);
    throw error;
  }
  await record(false);
  return copy;
}

function copyPlan(conns: readonly ConnectionRow[], providers: OutsideProviders, home: CopyHome | null, copied: boolean): CopyPlan {
  const target = receivingOf(conns, providers);
  const at = home ?? (copied && target !== null ? { connection: target.conn.id, calendar: target.calendar } : null);
  const conn = at === null ? undefined : conns.find((c) => c.id === at.connection && c.data.kind === 'calendar');
  const holder = conn === undefined || at === null ? null : { conn, calendar: at.calendar };
  return { holder, dest: holder ?? target };
}

async function seriesOutside(migrator: Pool, providers: OutsideProviders, b: NewBooking, conns: readonly ConnectionRow[], broken: ReadonlySet<string>, now: number, writes: WriteTimes, videoUrl: string | null, onError: (error: unknown) => void): Promise<SeriesOutside> {
  const ids: Record<string, string> = { ...b.outside_event_ids };
  const at: Record<string, string> = { ...b.outside_event_at };
  let primary = b.outside_event_id;
  const all = occurrencesRead(b);
  const first = all[0]?.originalDate ?? null;
  if (primary !== null && Object.keys(ids).length === 0 && first !== null) ids[first] = primary;
  const out: SeriesOutside = { ids, at, primary, home: b.outside_calendar, more: false, later: false, park: false, refused: null, retryAfter: 0 };

  const live = b.status === 'cancelled' ? [] : all.filter((o) => !o.cancelled && o.originalDate !== null);
  const plan = copyPlan(conns, providers, b.outside_calendar, primary !== null || Object.keys(ids).length > 0);
  const stays = new Set(live.map((o) => o.originalDate));
  const gone = Object.keys(ids).filter((date) => !stays.has(date));
  const { from, to } = windowOf(now);
  const meetingVersion = videoUrl ? '/' + createHash('sha256').update(videoUrl).digest('hex') : '';
  const version = (start: number, end: number) => timesOf(start, end) + meetingVersion;
  const due = live.filter((o) => o.end > from && o.start < to && at[o.originalDate ?? ''] !== version(o.start, o.end)).sort((x, y) => x.start - y.start);
  if (gone.length === 0 && due.length === 0) return out;

  const holder = plan.holder;
  const dest = plan.dest;
  if (gone.length > 0 && holder !== null && broken.has(holder.conn.id)) {
    out.park = true;
    return out;
  }
  let writing: ConnectionRow | null = null;
  try {
    if (holder !== null && gone.length > 0) {
      const known = providers[holder.conn.data.provider];
      const provider = known && actingFor(known, holder.conn.sub_account_id);
      writing = holder.conn;
      for (const date of gone) {
        if (!provider?.remove) break;
        if (!writeLeft(writes, holder.conn.id)) {
          out.more = true;
          return out;
        }
        try {
          await provider.remove(holder.conn.data.account, holder.calendar, occurrenceRef(b.id, date, ids, primary)).finally(() => wrote(writes, holder.conn.id));
        } catch (error) {
          if (failureOf(error) !== 'skipped') throw error;
          onError(error);
        }
        Reflect.deleteProperty(ids, date);
        Reflect.deleteProperty(at, date);
      }
    }
    if (due.length === 0 || dest === null) return out;
    if (broken.has(dest.conn.id)) {
      out.park = true;
      return out;
    }
    const known = providers[dest.conn.data.provider];
    const provider = known && actingFor(known, dest.conn.sub_account_id);
    const push = provider?.push?.bind(provider);
    if (!push) return out;
    out.home = { connection: dest.conn.id, calendar: dest.calendar };
    writing = dest.conn;
    for (const o of due) {
      const date = o.originalDate ?? '';
      if (!writeLeft(writes, dest.conn.id)) {
        out.more = true;
        return out;
      }
      const ourId = occurrenceRef(b.id, date, ids, primary);
      const again = ids[date] !== undefined || b.sync_attempts > 1;
      let eventId: string;
      try {
        ({ eventId } = await pushCopy(migrator, dest, push, { ourId, ...(videoUrl ? { videoUrl } : {}), ...(b.privateCopy ? { private: true } : {}), title: b.name ?? 'Appointment', start: new Date(o.start).toISOString(), end: new Date(o.end).toISOString() }, again).finally(() => wrote(writes, dest.conn.id)));
      } catch (error) {
        if (failureOf(error) !== 'skipped') throw error;
        onError(error);
        at[date] = version(o.start, o.end);
        continue;
      }
      ids[date] = eventId;
      at[date] = version(o.start, o.end);
      if (ourId === b.id) primary = eventId;
      out.primary = primary;
    }
  } catch (error) {
    const failure = failureOf(error);
    if (failure !== 'broken') {
      if (failure !== 'later') onError(error);
      out.later = true;
      out.retryAfter = retryAfterOf(error);
      return out;
    }
    out.refused = writing;
    out.park = true;
  }
  return out;
}

const CLAIM_SECONDS = 300;

function relayWaits(error: unknown): boolean {
  return error instanceof RelayUncertain || (error instanceof RelayRefusal && refusalPasses(error));
}

function passing(error: unknown): boolean {
  const e = error as { name?: unknown; kind?: unknown } | null;
  return e?.name === 'Unreached' || e?.kind === 'throttled' || e?.kind === 'unavailable' || relayWaits(error);
}

function failureOf(error: unknown): 'later' | 'broken' | 'skipped' | 'unknown' {
  if (passing(error)) return 'later';
  const kind = (error as { kind?: unknown } | null)?.kind;
  if (kind === 'revoked' || refusalStands(error)) return 'broken';
  return kind === 'refused' || kind === 'gone' ? 'skipped' : 'unknown';
}

function retryAfterOf(error: unknown): number {
  const seconds = (error as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 0;
}

async function connectionsOf(migrator: Pool, subAccountId: string, userId: string): Promise<ConnectionRow[]> {
  const { rows } = await migrator.query<ConnectionRow>(
    `SELECT sub_account_id, account_id, id, data FROM calendar_objects WHERE sub_account_id = $1 AND kind = $2 AND deleted_at IS NULL AND data->>'userId' = $3 AND data->>'status' IN ('connected', 'broken')
     ORDER BY (data->>'kind' = 'video') DESC, created_at, id`,
    [subAccountId, KINDS.connection, userId],
  );
  return rows;
}

async function pushNew(migrator: Pool, providers: OutsideProviders, clock: () => number, writes: WriteTimes, onError: (error: unknown) => void): Promise<void> {
  const { rows } = await migrator.query<NewBooking>(
    `WITH due AS (
       SELECT sub_account_id, id FROM bookings
       WHERE synced_at IS NULL AND (sync_claimed_until IS NULL OR sync_claimed_until < now())
         AND tenancy.sub_account_live(account_id, sub_account_id)
       ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE bookings b SET sync_claimed_until = now() + make_interval(secs => ${CLAIM_SECONDS}), sync_attempts = b.sync_attempts + 1
       FROM due WHERE b.sub_account_id = due.sub_account_id AND b.id = due.id
       RETURNING b.sub_account_id, b.id, b.status, b.start_at, b.end_at, b.user_ids, b.location, b.calendar_id, b.created_at, b.sync_attempts, b.outside_event_id,
         b.recurrence, b.exceptions, b.outside_event_ids, b.outside_event_at, b.outside_calendar,
         EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = b.sub_account_id AND r.account_id = b.account_id AND r.kind = 'booking' AND r.id = b.id AND r.deleted_at IS NOT NULL) AS trashed
     )
     SELECT claimed.*, (c.data->>'outsideTitle' = 'busy') IS TRUE AS "privateCopy", CASE WHEN c.data->>'outsideTitle' = 'busy' THEN 'Busy' ELSE c.data->>'name' END AS name FROM claimed JOIN calendar_objects c ON c.sub_account_id = claimed.sub_account_id AND c.id = claimed.calendar_id
     ORDER BY claimed.created_at`,
  );
  for (const b of rows) {
    let outsideEventId: string | null = null;
    const had: string | null = b.location.videoUrl ?? null;
    let videoUrl = had;
    let dropLink = false;
    let later = false;
    let retryAfter = 0;
    let park = false;
    let home: CopyHome | null = b.outside_calendar;
    const again = b.sync_attempts > 1 || b.outside_event_id !== null;
    const user = b.user_ids[0];
    const single = b.recurrence === null;
    const gone = b.status === 'cancelled' || b.trashed;
    const conns = user === undefined ? [] : await connectionsOf(migrator, b.sub_account_id, user);
    const broken = new Set(conns.filter((c) => c.data.status === 'broken').map((c) => c.id));
    const failed = async (conn: ConnectionRow, error: unknown) => {
      const failure = failureOf(error);
      if (failure === 'skipped' || failure === 'unknown') onError(error);
      if (failure === 'later' || failure === 'unknown') {
        later = true;
        retryAfter = Math.max(retryAfter, retryAfterOf(error));
        return;
      }
      if (failure === 'skipped') return;
      broken.add(conn.id);
      park = true;
      await markBroken(migrator, conn);
    };
    if (user !== undefined && gone && ((single && b.outside_event_id !== null) || (had !== null && !b.trashed))) {
      if (single && b.outside_event_id !== null) {
        const { holder } = copyPlan(conns, providers, b.outside_calendar, true);
        const known = holder && providers[holder.conn.data.provider];
        const provider = holder && known && actingFor(known, holder.conn.sub_account_id);
        if (holder !== null && broken.has(holder.conn.id)) park = true;
        else if (holder !== null && provider?.remove) {
          try {
            await provider.remove(holder.conn.data.account, holder.calendar, b.id);
          } catch (error) {
            await failed(holder.conn, error);
          }
        }
      }
      for (const conn of conns) {
        const known = providers[conn.data.provider];
        const provider = known && actingFor(known, conn.sub_account_id);
        if (conn.data.kind !== 'video' || !provider?.endMeeting || had === null || b.trashed) continue;
        if (broken.has(conn.id)) {
          park = true;
          continue;
        }
        try {
          await provider.endMeeting(conn.data.account, { bookingId: b.id, url: had });
        } catch (error) {
          await failed(conn, error);
        }
      }
      dropLink = had !== null && !later && !park && !b.trashed;
    }
    if (user !== undefined && !gone) {
      const event = { title: b.name ?? 'Appointment', start: b.start_at.toISOString(), end: b.end_at.toISOString() };
      for (const conn of conns) {
        const known = providers[conn.data.provider];
        if (!known || conn.data.kind !== 'video') continue;
        const provider = actingFor(known, conn.sub_account_id);
        const videoHere = (b.location.provider ?? null) === null || b.location.provider === conn.data.provider;
        const makes = provider.meeting !== undefined && b.location.kind === 'video' && videoUrl === null && videoHere;
        const moves = !makes && provider.moveMeeting !== undefined && had !== null && videoHere;
        if (!makes && !moves) continue;
        if (broken.has(conn.id)) {
          park = true;
          continue;
        }
        try {
          if (makes && provider.meeting) {
            videoUrl = (await provider.meeting(conn.data.account, { bookingId: b.id, ...event }, { again })).url;
          } else if (provider.moveMeeting && had !== null) {
            await provider.moveMeeting(conn.data.account, { bookingId: b.id, url: had, ...event });
          }
        } catch (error) {
          await failed(conn, error);
        }
      }
      if (single) {
        const dest = copyPlan(conns, providers, b.outside_calendar, b.outside_event_id !== null).dest;
        if (dest !== null && broken.has(dest.conn.id)) park = true;
        else if (dest !== null) {
          try {
            const known = providers[dest.conn.data.provider];
            const provider = known && actingFor(known, dest.conn.sub_account_id);
            if (provider?.push) {
              outsideEventId = (await pushCopy(migrator, dest, provider.push.bind(provider), { ourId: b.id, ...event, ...(b.privateCopy ? { private: true } : videoUrl ? { videoUrl } : {}) }, again)).eventId;
              home = { connection: dest.conn.id, calendar: dest.calendar };
            }
          } catch (error) {
            await failed(dest.conn, error);
          }
        }
      }
      if (b.location.kind === 'video' && videoUrl === null) {
        const missed = JSON.stringify([{ bookingId: b.id, calendar: b.name ?? 'Appointment', start: b.start_at.toISOString() }]);
        for (const conn of conns) {
          if (conn.data.kind !== 'video' || !broken.has(conn.id)) continue;
          await migrator.query(
            `UPDATE calendar_objects SET data = data || jsonb_build_object('withoutLink', coalesce(data->'withoutLink', '[]'::jsonb) || $3::jsonb), version = version + 1
             WHERE sub_account_id = $1 AND id = $2`,
            [conn.sub_account_id, conn.id, missed],
          );
        }
      }
    }
    const series = !single && user !== undefined ? await seriesOutside(migrator, providers, b.trashed ? { ...b, status: 'cancelled' } : b, conns, broken, clock(), writes, b.privateCopy ? null : videoUrl, onError) : null;
    if (series) {
      outsideEventId = series.primary;
      later ||= series.later;
      retryAfter = Math.max(retryAfter, series.retryAfter);
      park ||= series.park;
      home = series.home;
      if (series.refused !== null) await markBroken(migrator, series.refused);
    }
    const copies = series ? [JSON.stringify(series.ids), JSON.stringify(series.at)] : [null, null];
    const homeJson = home === null ? null : JSON.stringify(home);
    if (series?.more === true && !later && !park) {
      await migrator.query(
        `UPDATE bookings SET outside_event_id = coalesce($3, outside_event_id), outside_event_ids = $4::jsonb, outside_event_at = $5::jsonb,
           location = CASE WHEN $6::text IS NULL THEN location ELSE location || jsonb_build_object('videoUrl', $6::text) END,
           outside_calendar = $7::jsonb, sync_claimed_until = now() + make_interval(secs => ${ROUND_GAP_SECONDS}), sync_attempts = 0
         WHERE sub_account_id = $1 AND id = $2`,
        [b.sub_account_id, b.id, outsideEventId, ...copies, videoUrl, homeJson],
      );
      continue;
    }
    if (later || park) {
      await migrator.query(
        `UPDATE bookings SET outside_event_id = coalesce($3, outside_event_id),
           location = CASE WHEN $4::text IS NULL THEN location ELSE location || jsonb_build_object('videoUrl', $4::text) END,
           outside_event_ids = coalesce($5::jsonb, outside_event_ids), outside_event_at = coalesce($6::jsonb, outside_event_at), outside_calendar = $7::jsonb,
           sync_claimed_until = CASE WHEN $8::boolean THEN '${PARKED}'::timestamptz ELSE greatest(sync_claimed_until, now() + make_interval(secs => $9::int)) END
         WHERE sub_account_id = $1 AND id = $2`,
        [b.sub_account_id, b.id, outsideEventId, videoUrl, ...copies, homeJson, park && !later, retryAfter],
      );
      continue;
    }
    await migrator.query(
      `UPDATE bookings SET sync_claimed_until = NULL, outside_event_id = coalesce($3, outside_event_id),
         synced_at = CASE WHEN date_trunc('milliseconds', start_at) = $5 AND date_trunc('milliseconds', end_at) = $6 AND status = $7
           AND recurrence IS NOT DISTINCT FROM $9::jsonb AND exceptions = $10::jsonb
           AND EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = bookings.sub_account_id AND r.account_id = bookings.account_id AND r.kind = 'booking' AND r.id = bookings.id AND r.deleted_at IS NOT NULL) = $13
           THEN now() ELSE synced_at END,
         location = CASE WHEN $8 THEN location || '{"videoUrl": null}'::jsonb WHEN $4::text IS NULL THEN location ELSE location || jsonb_build_object('videoUrl', $4::text) END,
         outside_event_ids = coalesce($11::jsonb, outside_event_ids), outside_event_at = coalesce($12::jsonb, outside_event_at), outside_calendar = $14::jsonb
       WHERE sub_account_id = $1 AND id = $2`,
      [
        b.sub_account_id,
        b.id,
        outsideEventId,
        videoUrl,
        b.start_at,
        b.end_at,
        b.status,
        dropLink,
        b.recurrence === null ? null : JSON.stringify(b.recurrence),
        JSON.stringify(b.exceptions),
        ...copies,
        b.trashed,
        homeJson,
      ],
    );
  }
}
