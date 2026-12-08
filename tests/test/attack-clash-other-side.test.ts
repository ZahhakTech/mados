// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantContext } from '@mados/shared';
import { ROLE_ACTIONS } from '@mados/tools';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { ADMIN, BRAND, OWNER, allDay, book, calendar, contact, instant, ok, rest, unique, userId, type BookingOut } from './attack-calendars.ts';
import { bootInjection, emailIn, emailThread, person, tag } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 240_000);
afterAll(async () => {
  await h.close();
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const CHECK = 'calendars.bookings.clashes.check';
const FOUND = 'calendars.bookings.clashes-elsewhere';
const CLEARED = 'calendars.bookings.clashes-elsewhere.cleared';
const RECHECK_KEY = 'calendars.clashes-recheck';
const RECHECK_DUE = 'calendars.bookings.clashes.recheck-due';
const RECHECK_TOOL = 'calendars.bookings.clashes.recheck';
const FREED = 'calendars.bookings.clashes.recheck-elsewhere';
const ONE = 'An appointment clashes with one in another Sub-account';
const many = (n: number) => `${n} appointments clash with ones in another Sub-account`;
const JUNIPER_OWNER = 'Owner of Juniper';
const FUNCTION = 'SELECT calendars_recheck_clashes_elsewhere($1::uuid[], $2::timestamptz, $3::timestamptz) AS answer';
const NOTHING = [null];

interface Item {
  id: string;
  kind: string;
  title: string;
  detail: string;
  createdAt?: string;
  subAccountId: string | null;
  about: { kind: string; id: string } | null;
  fix?: { label: string; tool: string | null; input: unknown; url: string | null };
}

interface Cal {
  id: string;
  name: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const idOf = (subAccount: string) => h.world.subAccount(subAccount).id;
const cedarsId = () => idOf('Cedar');
const account = () => rest(h, OWNER, null);
const on = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const at = (date: string, time: string) => instant(date, time, 'UTC');

function the<T>(value: T | undefined, what = 'what the test made'): T {
  if (value === undefined) throw new Error(`${what} is missing`);
  return value;
}

async function until<T>(ready: () => Promise<T | null>, ms: number): Promise<T | null> {
  for (let waited = 0; ; waited += 100) {
    const got = await ready();
    if (got !== null || waited >= ms) return got;
    await sleep(100);
  }
}

const shown = (items: readonly Item[]) => items.map((item) => ({ title: item.title, about: item.about?.id ?? null, subAccountId: item.subAccountId }));

const cals = new Map<string, Cal>();
async function ownersCalendar(subAccount: string, who = OWNER): Promise<Cal> {
  const made = cals.get(subAccount);
  if (made) return made;
  const d = rest(h, who, subAccount);
  ok(await d.call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours in ${subAccount}`);
  const name = unique(subAccount === 'Cedar' ? 'Fittings' : 'Zanzibar');
  const cal = { id: (await calendar(h, { name, timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, who)], bookerPicks: false } }, d)).id, name };
  cals.set(subAccount, cal);
  return cal;
}

async function clashItems(subAccount: string | null, who = OWNER): Promise<Item[]> {
  const input = subAccount === null ? { wholeAccount: true } : {};
  return ok<{ items: Item[] }>(await rest(h, who, subAccount).call('needs-attention.list', input), 'reading Needs attention').items.filter((item) => item.kind === 'booking-clash');
}

async function cedarSays(wanted: unknown, ms = 8_000): Promise<unknown> {
  const read = async () => shown(await clashItems('Cedar'));
  let seen = await read();
  for (let waited = 0; JSON.stringify(seen) !== JSON.stringify(wanted) && waited < ms; waited += 250) {
    await sleep(250);
    seen = await read();
  }
  return seen;
}

interface Told {
  type: 'found' | 'cleared';
  subAccountId: string | null;
  data: Record<string, unknown>;
}

async function mark(): Promise<string> {
  const { rows } = await h.pools.admin.query<{ seq: string }>('SELECT coalesce(max(seq), 0)::text AS seq FROM outbox_events');
  return rows[0]?.seq ?? '0';
}

async function toldSince(since: string, ms = 30_000): Promise<Told[]> {
  for (let waited = 0; ; waited += 100) {
    const { rows } = await h.pools.admin.query<{ event_type: string; sub_account_id: string | null; data: Record<string, unknown>; taken: boolean }>(
      `SELECT e.event_type, e.sub_account_id, e.data,
              EXISTS (SELECT 1 FROM outbox_receipts r WHERE r.consumer = 'platform.notifications' AND r.event_id = e.event_id) AS taken
         FROM outbox_events e WHERE e.seq > $1::bigint AND e.event_type = ANY ($2::text[]) ORDER BY e.seq`,
      [since, [FOUND, CLEARED]],
    );
    if (rows.every((r) => r.taken)) return rows.map((r) => ({ type: r.event_type === FOUND ? 'found' : 'cleared', subAccountId: r.sub_account_id, data: r.data }));
    if (waited >= ms) throw new Error(`Needs attention took ${rows.filter((r) => r.taken).length} of ${rows.length} clash events in ${ms} ms`);
    await sleep(100);
  }
}
const toldCedar = async (since: string) => (await toldSince(since)).filter((e) => e.subAccountId === cedarsId()).map((e) => [e.type, e.data['bookingIds'] ?? null]);

const elsewhere: string[] = [];
async function bookElsewhere(calendarId: string, start: string, extra: Record<string, unknown> = {}, what = 'booking in Acme at a time Cedar freed'): Promise<BookingOut> {
  const made = await book(rest(h, OWNER, 'Acme'), { calendarId, contactId: await contact(h), start, ...extra }, what);
  elsewhere.push(made.id);
  return made;
}
async function bookHere(calendarId: string, start: string, what = 'booking in Cedar'): Promise<BookingOut> {
  return book(rest(h, OWNER, 'Cedar'), { calendarId, contactId: await contact(h, {}, 'Cedar'), start }, what);
}

async function trash(): Promise<void> {
  ok(await account().call('clients.delete', { id: cedarsId(), confirmName: 'Cedar' }), 'deleting Cedar');
}
async function resume(): Promise<void> {
  ok(await account().call('clients.resume', { id: cedarsId() }), 'resuming Cedar');
}

async function restoreCedar(): Promise<unknown[]> {
  const since = await mark();
  const restored = ok<{ id: string; deletedAt: string | null; pausedAt: string | null }>(await account().call('clients.restore', { id: cedarsId() }), 'restoring Cedar');
  expect({ id: restored.id, deleted: restored.deletedAt, paused: restored.pausedAt !== null }, 'the restore goes through, and Cedar is back, still paused').toEqual({ id: cedarsId(), deleted: null, paused: true });
  return toldCedar(since);
}

interface Scene {
  cedar: Cal;
  acme: Cal;
  here: BookingOut[];
  there: BookingOut[];
}

async function clashing(day: string, times: readonly string[], meanwhile: readonly string[] = times): Promise<Scene> {
  const cedar = await ownersCalendar('Cedar');
  const acme = await ownersCalendar('Acme');
  const here: BookingOut[] = [];
  for (const time of times) here.push(await bookHere(cedar.id, at(day, time)));
  await trash();
  const there: BookingOut[] = [];
  for (const time of meanwhile) there.push(await bookElsewhere(acme.id, at(day, time)));
  return { cedar, acme, here, there };
}

async function sees(who: string, subAccount: string): Promise<number> {
  return (await clashItems(subAccount, who)).length;
}

interface Job {
  version: string;
  runAt: string;
  eventId: string | null;
  tool: string | null;
}

async function jobOf(subAccount: string): Promise<Job | null> {
  const { rows } = await h.pools.admin.query<{ version: string; run_at: string; event_id: string | null; tool: string | null }>(
    'SELECT xmin::text AS version, run_at::text AS run_at, event_id::text AS event_id, tool FROM engine.scheduled_event WHERE sub_account_id = $1 AND key = $2',
    [idOf(subAccount), RECHECK_KEY],
  );
  const row = rows[0];
  return row ? { version: row.version, runAt: row.run_at, eventId: row.event_id, tool: row.tool } : null;
}

async function plannedFor(subAccount: string): Promise<number | null> {
  const { rows } = await h.pools.admin.query<{ ms: number }>('SELECT (extract(epoch FROM run_at - now()) * 1000)::float8 AS ms FROM engine.scheduled_event WHERE sub_account_id = $1 AND key = $2', [idOf(subAccount), RECHECK_KEY]);
  const row = rows[0];
  return row ? h.clock.now() + row.ms : null;
}
const afterEnd = (planned: number | null, end: string) => planned !== null && Math.abs(planned - (Date.parse(end) + 1_000)) < 5_000;

async function keptForCedar(): Promise<{ version: string; data: string; at: string }[]> {
  const { rows } = await h.pools.admin.query<{ version: string; data: string; at: string }>(
    `SELECT xmin::text AS version, data::text AS data, updated_at::text AS at FROM platform_attention WHERE sub_account_id = $1 AND data->>'kind' = 'booking-clash'`,
    [cedarsId()],
  );
  return rows;
}

async function asApp(tenant: TenantContext, users: readonly string[] | null, from: string | null, to: string | null): Promise<unknown> {
  try {
    const { rows } = await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query<{ answer: unknown }>(FUNCTION, [users, from, to]));
    return rows.map((r) => r.answer);
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

async function jobsRun(): Promise<void> {
  await h.engine?.settle();
  await until(async () => {
    const planned = await plannedFor('Cedar');
    return planned === null || planned - h.clock.now() > MINUTE ? true : null;
  }, 15_000);
  await h.engine?.settle();
}

async function saysIn(subAccount: string, wanted: unknown, ms = 8_000): Promise<unknown> {
  const got = await until(async () => {
    const seen = shown(await clashItems(subAccount));
    return JSON.stringify(seen) === JSON.stringify(wanted) ? seen : null;
  }, ms);
  return got ?? shown(await clashItems(subAccount));
}

async function quiet(): Promise<void> {
  await h.engine?.settle();
  await sleep(1_500);
  await h.engine?.settle();
}

async function noMarksLeft(): Promise<void> {
  await account().call('clients.restore', { id: idOf('Birch') });
  await account().call('clients.resume', { id: idOf('Birch') });
  await quiet();
  const harbor = h.world.subAccount('Cedar').accountId;
  await h.pools.admin.query(`DELETE FROM engine.scheduled_event WHERE account_id = $1 AND key = $2 AND run_at >= '9999-01-01'`, [harbor, RECHECK_KEY]);
  await h.pools.admin.query(`UPDATE engine.scheduled_event SET data = data - 'toldOf' WHERE account_id = $1 AND key = $2 AND data ? 'toldOf'`, [harbor, RECHECK_KEY]);
}

const databaseNow = async (): Promise<Date> => (await h.pools.admin.query<{ t: Date }>('SELECT clock_timestamp() AS t')).rows[0]?.t ?? new Date();

async function writtenInCedar(since: string, began: Date): Promise<{ events: string[]; entries: string[]; items: number; job: string | null }> {
  await quiet();
  const events = await h.pools.admin.query<{ what: string }>('SELECT coalesce(event_type, kind) AS what FROM outbox_events WHERE sub_account_id = $1 AND seq > $2::bigint ORDER BY seq', [cedarsId(), since]);
  const entries = await h.pools.admin.query<{ what: string }>(`SELECT action || ' by ' || principal_kind AS what FROM activity_log WHERE sub_account_id = $1 AND at >= $2 ORDER BY at, id`, [cedarsId(), began]);
  return { events: events.rows.map((r) => r.what), entries: entries.rows.map((r) => r.what), items: (await keptForCedar()).length, job: (await jobOf('Cedar'))?.tool ?? null };
}

async function heldElsewhere(booking: Pick<BookingOut, 'start' | 'end'>, subAccount = 'Cedar'): Promise<number> {
  const { rows } = await h.db.withTenantClient(await h.tenant(OWNER, subAccount), (c: pg.PoolClient) =>
    c.query<{ n: string }>('SELECT count(*) AS n FROM calendars_users_busy_elsewhere($1::uuid[], $2::timestamptz, $3::timestamptz)', [[userId(h, OWNER)], booking.start, booking.end]),
  );
  return Number(rows[0]?.n ?? -1);
}

const OUTSIDE_TITLE = 'Dentist with Dr Quillon';
const connected: string[] = [];
const outsideMade: string[] = [];

async function connectOutside(): Promise<string> {
  const acmes = rest(h, OWNER, 'Acme');
  const asked = ok<{ url: string; state: string }>(await acmes.call('calendars.connections.approval', { provider: 'fake-calendar', kind: 'calendar' }), "opening the fake calendar's approval screen");
  const made = ok<{ id: string }>(await acmes.call('calendars.connections.connect', { provider: 'fake-calendar', kind: 'calendar', code: new URL(asked.url).searchParams.get('code') ?? '', state: asked.state }), "connecting the Owner's outside calendar in Acme");
  connected.push(made.id);
  return made.id;
}

interface Outside {
  id: string;
  start: string;
  end: string;
}

async function outsideEvent(start: string, end: string): Promise<Outside> {
  const made = await h.fakes.calendar.addEvent(userId(h, OWNER), { title: OUTSIDE_TITLE, start, end, busy: true });
  outsideMade.push(made.id);
  return { id: made.id, start, end };
}

function removeOutside(ids: readonly string[]): void {
  for (const id of ids) {
    const index = h.fakes.calendar.events.findIndex((e) => e.id === id);
    if (index >= 0) h.fakes.calendar.events.splice(index, 1);
  }
}

async function keeps(connectionId: string): Promise<{ status: string | null; busy: string[] }> {
  const { rows } = await h.pools.admin.query<{ status: string | null; busy: { start: string }[] | null }>(`SELECT data->>'status' AS status, data->'busy' AS busy FROM calendar_objects WHERE id = $1`, [connectionId]);
  return { status: rows[0]?.status ?? null, busy: (rows[0]?.busy ?? []).map((e) => new Date(e.start).toISOString()).sort() };
}

async function synced(connectionId: string, status: string, starts: readonly string[], ms = 20_000): Promise<boolean> {
  const wanted = JSON.stringify({ status, busy: starts.map((start) => new Date(start).toISOString()).sort() });
  return (await until(async () => (JSON.stringify(await keeps(connectionId)) === wanted ? true : null), ms)) === true;
}

interface OutsideClash {
  mine: BookingOut;
  connection: string;
  event: Outside;
}

async function outsideClash(day: string): Promise<OutsideClash | null> {
  const s = await clashing(day, ['10:00'], []);
  const mine = the(s.here[0]);
  const connection = await connectOutside();
  const event = await outsideEvent(at(day, '10:15'), at(day, '11:00'));
  if (!(await synced(connection, 'connected', [event.start]))) return null;
  await restoreCedar();
  if (JSON.stringify(shown(await clashItems('Cedar'))) !== JSON.stringify([{ title: ONE, about: mine.id, subAccountId: cedarsId() }])) return null;
  await h.engine?.settle();
  return { mine, connection, event };
}

afterEach(async () => {
  await account().call('clients.restore', { id: cedarsId() });
  await account().call('clients.resume', { id: cedarsId() });
  for (const id of elsewhere.splice(0)) await rest(h, OWNER, 'Acme').call('calendars.bookings.cancel', { id });
  for (const id of connected.splice(0)) await rest(h, OWNER, 'Acme').call('calendars.connections.disconnect', { id });
  removeOutside(outsideMade.splice(0));
  const since = await mark();
  await rest(h, OWNER, 'Cedar').call(CHECK, {});
  await rest(h, OWNER, 'Acme').call(CHECK, {});
  await toldSince(since);
  await h.engine?.settle();
}, 120_000);

describe('the function that brings the job forward, called directly as the app role', () => {
  async function watched(): Promise<Map<string, string>> {
    const { rows } = await h.pools.admin.query<{ place: string | null; key: string; version: string; run_at: string }>(
      `SELECT sub_account_id::text AS place, key, xmin::text AS version, run_at::text AS run_at FROM engine.scheduled_event WHERE key = $1 OR key LIKE 'pins.%'`,
      [RECHECK_KEY],
    );
    const nameOf = (id: string | null) => h.world.subAccounts.find((s) => s.id === id)?.name ?? String(id);
    return new Map(rows.map((r) => [`${nameOf(r.place)} ${r.key}`, `${r.version} ${r.run_at}`]));
  }
  const changed = (before: Map<string, string>, after: Map<string, string>) => [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).sort();

  const CEDARS = `Cedar ${RECHECK_KEY}`;
  const moved: Record<string, string[]> = {};
  const answers: Record<string, unknown> = {};
  let samReads: string[] = [];
  let everyJob: string[] = [];

  async function probe(what: string, tenant: TenantContext, users: readonly string[] | null, from: string | null, to: string | null): Promise<void> {
    const before = await watched();
    answers[what] = await asApp(tenant, users, from, to);
    moved[what] = changed(before, await watched());
    if (the(moved[what]).length > 0) await jobsRun();
  }

  beforeAll(async () => {
    const day = on(61);
    const s = await clashing(day, ['10:00']);
    await restoreCedar();
    await resume();
    expect(shown(await clashItems('Cedar')), 'Cedar holds the item').toEqual([{ title: ONE, about: the(s.here[0]).id, subAccountId: cedarsId() }]);
    ok(await rest(h, OWNER, 'Acme').call(CHECK, {}), "Acme's own check");
    const juniper = await ownersCalendar('Juniper', JUNIPER_OWNER);
    const theirs = await book(rest(h, JUNIPER_OWNER, 'Juniper'), { calendarId: juniper.id, contactId: await contact(h, {}, 'Juniper', JUNIPER_OWNER), start: at(day, '10:00') }, "booking Juniper's Owner in Juniper at ten");
    const plant = (subAccount: string, key: string, tool: string | null) =>
      h.pools.admin.query(`INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool) VALUES ($1, $2, $3, $4, '{}', now() + interval '400 days', $5)`, [
        idOf(subAccount),
        h.world.subAccount(subAccount).accountId,
        key,
        tool === null ? 'pins.other' : RECHECK_DUE,
        tool,
      ]);
    await plant('Cedar', 'pins.other-key', null);
    await plant('Birch', RECHECK_KEY, RECHECK_TOOL);
    await plant('Juniper', RECHECK_KEY, RECHECK_TOOL);
    await jobsRun();
    everyJob = [...(await watched()).keys()].sort();

    const owner = userId(h, OWNER);
    const theirOwner = userId(h, JUNIPER_OWNER);
    const sam = userId(h, 'Sam');
    const [from, to] = [the(s.here[0]).start, the(s.here[0]).end];
    const inAcme = () => h.tenant('Sam', 'Acme');
    await probe('in Acme, the clash', await inAcme(), [owner, theirOwner], from, to);
    await probe("in Juniper's Sub-account, the clash", await h.tenant(JUNIPER_OWNER, 'Juniper'), [owner, theirOwner], from, to);
    await probe('at Juniper scope, the clash', await h.tenant(JUNIPER_OWNER, null), [owner, theirOwner], from, to);
    await probe('in Acme, no list of Users', await inAcme(), null, from, to);
    await probe('in Acme, an empty list of Users', await inAcme(), [], from, to);
    await probe('in Acme, no start', await inAcme(), [owner], null, to);
    await probe('in Acme, no end', await inAcme(), [owner], from, null);
    await probe('in Acme, no time at all', await inAcme(), [owner], null, null);
    await probe('in Acme, the range reversed', await inAcme(), [owner], new Date(Date.parse(to) + DAY).toISOString(), new Date(Date.parse(from) - DAY).toISOString());
    await probe('in Acme, all time, a User with no booking in Cedar', await inAcme(), [sam], '-infinity', 'infinity');
    await probe('in Acme, all time, the Owner', await inAcme(), [owner], '-infinity', 'infinity');
    const read = await h.db.withTenantClient(await inAcme(), (c: pg.PoolClient) => c.query<{ place: string }>('SELECT sub_account_id::text AS place FROM engine.scheduled_event WHERE key = $1', [RECHECK_KEY]));
    samReads = read.rows.map((r) => h.world.subAccounts.find((sub) => sub.id === r.place)?.name ?? r.place);
    await rest(h, JUNIPER_OWNER, 'Juniper').call('calendars.bookings.cancel', { id: theirs.id });
  }, 5 * 60_000);

  afterAll(async () => {
    await h.pools.admin.query(`DELETE FROM engine.scheduled_event WHERE key LIKE 'pins.%' OR (key = $1 AND sub_account_id = ANY ($2::uuid[]))`, [RECHECK_KEY, [idOf('Birch'), idOf('Juniper')]]);
  });

  it("called in another Account it writes no row, and called in Acme it writes none of another Account, though that Account's User is named and booked then", () => {
    expect({
      'the jobs there are': everyJob,
      "in Juniper's Sub-account": moved["in Juniper's Sub-account, the clash"],
      'at Juniper scope': moved['at Juniper scope, the clash'],
      "in Acme, of Juniper's": the(moved['in Acme, the clash']).filter((row) => row.startsWith('Juniper')),
    }).toEqual({
      'the jobs there are': [`Acme ${RECHECK_KEY}`, `Birch ${RECHECK_KEY}`, CEDARS, 'Cedar pins.other-key', `Juniper ${RECHECK_KEY}`],
      "in Juniper's Sub-account": [],
      'at Juniper scope': [],
      "in Acme, of Juniper's": [],
    });
  });

  it("called in Acme it never writes Acme's own job, though Acme holds an item and a booking of the Owner then", () => {
    expect(Object.entries(moved).filter(([, rows]) => rows.some((row) => row.startsWith('Acme'))).map(([what]) => what)).toEqual([]);
  });

  it('it never writes a due event of another key in the Sub-account whose job it brings forward', () => {
    expect(Object.entries(moved).filter(([, rows]) => rows.includes('Cedar pins.other-key')).map(([what]) => what)).toEqual([]);
  });

  it("called in Acme for the clash's Users and time it writes Cedar's job, and not that of Birch, which holds no booking of them then", () => {
    const rows = the(moved['in Acme, the clash']);
    expect({ "Cedar's": rows.includes(CEDARS), "Birch's": rows.some((row) => row.startsWith('Birch')) }).toEqual({ "Cedar's": true, "Birch's": false });
  });

  it('with no Users, no time or a reversed range it writes nothing; over all time it writes the job of a Sub-account that holds any booking of the User, and only that', () => {
    const odd = Object.fromEntries(Object.entries(moved).filter(([what]) => what.startsWith('in Acme, ') && what !== 'in Acme, the clash'));
    expect(odd).toEqual({
      'in Acme, no list of Users': [],
      'in Acme, an empty list of Users': [],
      'in Acme, no start': [],
      'in Acme, no end': [],
      'in Acme, no time at all': [],
      'in Acme, the range reversed': [],
      'in Acme, all time, a User with no booking in Cedar': [],
      'in Acme, all time, the Owner': [CEDARS],
    });
  });

  it('it answers nothing, whatever it wrote, never an error, and its caller cannot read the job it brought forward', () => {
    expect({ answers: [...new Set(Object.values(answers).map((answer) => JSON.stringify(answer)))], 'the jobs Sam reads in Acme': samReads }).toEqual({ answers: [JSON.stringify(NOTHING)], 'the jobs Sam reads in Acme': ['Acme'] });
  });
});

describe("a change in the other Sub-account takes the item's booking off it", () => {
  it("Acme's cancel, and its move to a free time, each take a booking off Cedar's item within seconds, with Cedar paused and with Cedar resumed; nothing is left planned, and Birch is never told", async () => {
    const day = on(62);
    const s = await clashing(day, ['09:00', '10:00', '11:00', '12:00']);
    const [c2, c3, c4] = [the(s.here[1]), the(s.here[2]), the(s.here[3])];
    const [a1, a2, a3, a4] = [the(s.there[0]), the(s.there[1]), the(s.there[2]), the(s.there[3])];
    const told = await restoreCedar();
    expect({ told, items: shown(await clashItems('Cedar')), "Acme's": shown(await clashItems('Acme')) }, 'restored, still paused: Cedar holds one item for the four, Acme none').toEqual({
      told: [['found', s.here.map((b) => b.id)]],
      items: [{ title: many(4), about: the(s.here[0]).id, subAccountId: cedarsId() }],
      "Acme's": [],
    });
    const acme = rest(h, ADMIN, 'Acme');
    const item = (title: string, about: BookingOut) => [{ title, about: about.id, subAccountId: cedarsId() }];
    const seen: Record<string, unknown> = {};

    ok(await acme.call('calendars.bookings.cancel', { id: a1.id }), "Acme's Admin cancelling Acme's nine o'clock booking");
    seen['a cancel, with Cedar paused'] = await cedarSays(item(many(3), c2));
    seen["Acme's own item, once it cancelled one of its four"] = shown(await clashItems('Acme'));
    ok(await acme.call('calendars.bookings.reschedule', { id: a2.id, start: at(day, '15:00') }), "moving Acme's ten o'clock booking to a free time");
    seen['a move to a free time, with Cedar paused'] = await cedarSays(item(many(2), c3));
    await resume();
    ok(await acme.call('calendars.bookings.cancel', { id: a3.id }), "cancelling Acme's eleven o'clock booking");
    seen['a cancel, with Cedar resumed'] = await cedarSays(item(ONE, c4));
    ok(await acme.call('calendars.bookings.reschedule', { id: a4.id, start: at(day, '16:00') }), "moving Acme's noon booking to a free time");
    seen['a move to a free time, with Cedar resumed'] = await cedarSays([]);
    expect(seen).toEqual({
      'a cancel, with Cedar paused': item(many(3), c2),
      "Acme's own item, once it cancelled one of its four": [{ title: many(3), about: a2.id, subAccountId: idOf('Acme') }],
      'a move to a free time, with Cedar paused': item(many(2), c3),
      'a cancel, with Cedar resumed': item(ONE, c4),
      'a move to a free time, with Cedar resumed': [],
    });
    await h.engine?.settle();
    expect({
      'across the Account': await clashItems(null),
      "Cedar's planned job": await jobOf('Cedar'),
      "Acme's planned job": await jobOf('Acme'),
      "Birch's items": await sees('Birch Admin', 'Birch'),
      "Birch's planned job": await jobOf('Birch'),
    }, 'with nothing clashing, no item and no planned job is left anywhere').toEqual({ 'across the Account': [], "Cedar's planned job": null, "Acme's planned job": null, "Birch's items": 0, "Birch's planned job": null });
  }, 6 * 60_000);

  it("a cancel in Acme of a booking that overlaps nothing of Cedar's leaves Cedar's item and its planned job exactly as they were", async () => {
    const day = on(63);
    const s = await clashing(day, ['10:00'], ['10:00', '14:00']);
    await restoreCedar();
    await h.engine?.settle();
    const before = { job: await jobOf('Cedar'), kept: await keptForCedar(), items: await clashItems('Cedar') };
    expect({ job: before.job?.tool, kept: before.kept.length, items: shown(before.items), planned: afterEnd(await plannedFor('Cedar'), the(s.here[0]).end) }, "Cedar holds the item, and its job is planned for the clash's end").toEqual({
      job: RECHECK_TOOL,
      kept: 1,
      items: [{ title: ONE, about: the(s.here[0]).id, subAccountId: cedarsId() }],
      planned: true,
    });
    const since = await mark();
    ok(await rest(h, ADMIN, 'Acme').call('calendars.bookings.cancel', { id: the(s.there[1]).id }), "cancelling Acme's two o'clock booking");
    await h.engine?.settle();
    await sleep(1_500);
    await h.engine?.settle();
    expect({ told: await toldSince(since), job: await jobOf('Cedar'), kept: await keptForCedar(), items: await clashItems('Cedar') }, 'nothing was read again, anywhere').toEqual({ told: [], ...before });
  }, 5 * 60_000);

  it("a visitor's cancel by the booking's own link, and a Member's in the Client portal, take the booking off Cedar's item as a User's does", async () => {
    const day = on(64);
    const s = await clashing(day, ['10:00', '12:00']);
    const [c2, a1, a2] = [the(s.here[1]), the(s.there[0]), the(s.there[1])];
    await restoreCedar();
    expect(shown(await clashItems('Cedar')), 'Cedar holds the item for both').toEqual([{ title: many(2), about: the(s.here[0]).id, subAccountId: cedarsId() }]);
    const owner = rest(h, OWNER, 'Acme');
    ok(await owner.call('memberships.portal.update', { enabled: true, parts: { bookings: true } }), "opening Acme's Client portal, with its bookings");
    ok(await owner.call('memberships.portal.publish', {}), 'publishing the portal');
    const link = ok<{ selfService: { token: string } | null }>(await owner.call('calendars.bookings.get', { id: a1.id }), "reading Acme's ten o'clock booking").selfService?.token ?? '';
    expect(link, "the booking's own link").not.toBe('');
    const seen: Record<string, unknown> = {};

    const visitor = await h.anonymous(BRAND, 'Acme').driver('rest').call('calendars.bookings.cancel', { id: a1.id, token: link });
    seen['the visitor'] = visitor.ok ? 'cancelled' : visitor.error;
    seen["after the visitor's cancel"] = await cedarSays([{ title: ONE, about: c2.id, subAccountId: cedarsId() }]);
    const member = await h.member('Acme', a2.contactId).driver('internal').call('memberships.portal.bookings.update', { id: a2.id, cancel: true });
    seen['the Member'] = member.ok ? 'cancelled' : member.error;
    seen["after the Member's cancel"] = await cedarSays([]);
    expect(seen).toEqual({
      'the visitor': 'cancelled',
      "after the visitor's cancel": [{ title: ONE, about: c2.id, subAccountId: cedarsId() }],
      'the Member': 'cancelled',
      "after the Member's cancel": [],
    });
  }, 5 * 60_000);
});

describe('with the item\'s Sub-account back in the trash', () => {
  async function backInTheTrash(day: string): Promise<{ s: Scene; before: { job: Job | null; kept: { version: string; data: string; at: string }[] } }> {
    const s = await clashing(day, ['10:00', '12:00']);
    await restoreCedar();
    expect(shown(await clashItems('Cedar')), 'Cedar holds the item for both').toEqual([{ title: many(2), about: the(s.here[0]).id, subAccountId: cedarsId() }]);
    await trash();
    await h.engine?.settle();
    const before = { job: await jobOf('Cedar'), kept: await keptForCedar() };
    expect({ job: before.job?.tool, kept: before.kept.length, shown: await clashItems(null) }, 'in the trash Cedar keeps its item and its planned job, and the list shows neither').toEqual({ job: RECHECK_TOOL, kept: 1, shown: [] });
    return { s, before };
  }

  it("a cancel in Acme, and the function called by hand in Acme for the Owner and the other clash's time, write nothing in Cedar: its item and its planned job stay exactly as they were", async () => {
    const { s, before } = await backInTheTrash(on(65));
    const [c2, a1] = [the(s.here[1]), the(s.there[0])];

    const since = await mark();
    ok(await rest(h, ADMIN, 'Acme').call('calendars.bookings.cancel', { id: a1.id }), "cancelling Acme's ten o'clock booking");
    await quiet();
    const afterCancel = { told: await toldCedar(since), job: await jobOf('Cedar'), kept: await keptForCedar() };
    const answer = await asApp(await h.tenant('Sam', 'Acme'), [userId(h, OWNER)], c2.start, c2.end);
    await quiet();
    expect({ 'after the cancel': afterCancel, 'the function answered': answer, 'after the function': { told: await toldCedar(since), job: await jobOf('Cedar'), kept: await keptForCedar() } }).toEqual({
      'after the cancel': { told: [], ...before },
      'the function answered': NOTHING,
      'after the function': { told: [], ...before },
    });
  }, 6 * 60_000);

  it('the job brought forward in the trash runs and reads nothing, and the restore leaves the item right', async () => {
    const { s, before } = await backInTheTrash(on(68));
    const [c2, a1] = [the(s.here[1]), the(s.there[0])];
    ok(await rest(h, ADMIN, 'Acme').call('calendars.bookings.cancel', { id: a1.id }), "cancelling Acme's ten o'clock booking");
    await quiet();

    const since = await mark();
    await h.pools.admin.query('UPDATE engine.scheduled_event SET run_at = now() WHERE sub_account_id = $1 AND key = $2', [cedarsId(), RECHECK_KEY]);
    await h.engine?.settle();
    const gone = await until(async () => ((await jobOf('Cedar')) === null ? true : null), 10_000);
    await h.engine?.settle();
    expect({ 'the job ran': gone, told: await toldCedar(since), kept: await keptForCedar() }, 'the job, brought forward in the trash: it ran, nothing told, the item as it was').toEqual({ 'the job ran': true, told: [], kept: before.kept });

    const told = await restoreCedar();
    expect({ told, items: shown(await clashItems('Cedar')), planned: afterEnd(await plannedFor('Cedar'), c2.end) }, 'restored: the item names the one booking that still clashes, and its job is planned again').toEqual({
      told: [['found', [c2.id]]],
      items: [{ title: ONE, about: c2.id, subAccountId: cedarsId() }],
      planned: true,
    });
  }, 6 * 60_000);
});

describe("one User of Acme moving a booking again and again", () => {
  interface Abuse {
    rounds: { told: unknown; replanned: boolean; planned: boolean }[];
    outbox: string[];
    costs: Record<string, number>;
    entries: string[];
    says: { before: unknown; after: unknown };
    stamped: { before: string | undefined; after: string | undefined };
    acmes: unknown;
    mine: string;
    series: string;
  }
  let ran: Promise<Abuse> | undefined;
  async function costsOfCedar(): Promise<Record<string, number>> {
    const count = async (pool: pg.Pool, table: string) => Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE sub_account_id = $1`, [cedarsId()])).rows[0]?.n ?? 0);
    return {
      notifications: await count(h.pools.admin, 'platform_inbox'),
      'Wallet lines': await count(h.pools.migrator, 'wallet.line'),
      'Wallet holds': await count(h.pools.migrator, 'wallet.reservation'),
    };
  }
  const abuse = (): Promise<Abuse> =>
    (ran ??= (async () => {
      const day = on(66);
      const third = on(80);
      const cedar = await ownersCalendar('Cedar');
      const acme = await ownersCalendar('Acme');
      const mine = await bookHere(cedar.id, at(day, '10:00'));
      await trash();
      const series = await bookElsewhere(acme.id, at(day, '10:00'), { recurrence: { rule: 'FREQ=WEEKLY;COUNT=3', timeZone: 'UTC', startsOn: day } }, "Acme's weekly series at ten");
      await restoreCedar();
      await resume();
      await jobsRun();
      const said = (item: Item | undefined) => (item === undefined ? null : { title: item.title, detail: item.detail, about: item.about, fix: item.fix });
      const first = (await clashItems('Cedar'))[0];
      const costs = await costsOfCedar();
      const start = await mark();
      const began = (await h.pools.admin.query<{ t: Date }>('SELECT clock_timestamp() AS t')).rows[0]?.t ?? new Date();
      const rounds: Abuse['rounds'] = [];
      for (const time of ['15:00', '16:00', '15:00']) {
        const was = await jobOf('Cedar');
        const since = await mark();
        ok(await rest(h, ADMIN, 'Acme').call('calendars.bookings.reschedule', { id: series.id, occurrenceDate: third, start: at(third, time) }), `moving the series' third occurrence to ${time}`);
        await jobsRun();
        const now = await jobOf('Cedar');
        rounds.push({ told: await toldCedar(since), replanned: now !== null && now.version !== was?.version, planned: afterEnd(await plannedFor('Cedar'), mine.end) });
      }
      const last = (await clashItems('Cedar'))[0];
      const after = await costsOfCedar();
      const { rows } = await h.pools.admin.query<{ what: string }>(`SELECT coalesce(event_type, kind) AS what FROM outbox_events WHERE sub_account_id = $1 AND seq > $2::bigint ORDER BY seq`, [cedarsId(), start]);
      const entries = await h.pools.admin.query<{ what: string }>(`SELECT action || ' by ' || principal_kind AS what FROM activity_log WHERE sub_account_id = $1 AND at >= $2 ORDER BY at, id`, [cedarsId(), began]);
      return {
        rounds,
        outbox: rows.map((r) => r.what),
        costs: Object.fromEntries(Object.entries(after).map(([what, n]) => [what, n - (costs[what] ?? 0)])),
        entries: entries.rows.map((r) => r.what),
        says: { before: said(first), after: said(last) },
        stamped: { before: first?.createdAt, after: last?.createdAt },
        acmes: shown(await clashItems('Acme')),
        mine: mine.id,
        series: series.id,
      };
    })());

  it("each move has Cedar's item read again, by the platform's job, which finds it unchanged: nothing is raised there, no Notification, no charge, and the item says what it said", async () => {
    const seen = await abuse();
    const again = { told: [], replanned: true, planned: true };
    expect({ rounds: seen.rounds, outbox: seen.outbox, costs: seen.costs, 'the item says the same': JSON.stringify(seen.says.after) === JSON.stringify(seen.says.before) && seen.says.before !== null, "Acme's own item": seen.acmes }).toEqual({
      rounds: [again, again, again],
      outbox: [],
      costs: { notifications: 0, 'Wallet lines': 0, 'Wallet holds': 0 },
      'the item says the same': true,
      "Acme's own item": [{ title: ONE, about: seen.series, subAccountId: idOf('Acme') }],
    });
  }, 6 * 60_000);

  it("regression: each of those moves leaves no Activity log entry in Cedar, since nothing of its item changed", async () => {
    const seen = await abuse();
    expect(
      { 'every move had the job run and plan itself again': seen.rounds.every((r) => r.replanned && r.planned), entries: seen.entries },
      'the Activity log entries written in Cedar by three moves in Acme that changed nothing of its item',
    ).toEqual({ 'every move had the job run and plan itself again': true, entries: [] });
  }, 6 * 60_000);

  it("regression: each of those moves leaves Cedar's unchanged item its time, which its Users are shown", async () => {
    const seen = await abuse();
    expect(
      { 'every move had the job run and plan itself again': seen.rounds.every((r) => r.replanned && r.planned), 'the time before': seen.stamped.before !== undefined, 'the time after': seen.stamped.after },
      "the time Cedar's item shows, after three moves in Acme that changed nothing of it",
    ).toEqual({ 'every move had the job run and plan itself again': true, 'the time before': true, 'the time after': seen.stamped.before });
  }, 6 * 60_000);
});

describe("two changes in the other Sub-account, the second while the first's job runs", () => {
  async function withCedarsJobSlowed<T>(fn: () => Promise<T>): Promise<T> {
    await h.pools.migrator.query('CREATE FUNCTION public.pins_slow_replan() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$');
    await h.pools.migrator.query(
      `CREATE TRIGGER pins_slow_replan BEFORE INSERT ON engine.scheduled_event FOR EACH ROW WHEN (NEW.key = '${RECHECK_KEY}' AND NEW.sub_account_id = '${cedarsId()}'::uuid) EXECUTE FUNCTION public.pins_slow_replan()`,
    );
    try {
      return await fn();
    } finally {
      await h.pools.migrator.query('DROP TRIGGER pins_slow_replan ON engine.scheduled_event');
      await h.pools.migrator.query('DROP FUNCTION public.pins_slow_replan()');
    }
  }

  it("regression: a second change in Acme sent while Cedar's job for the first is still running is not lost: both cancelled, Cedar's item goes and no job is left planned", async () => {
    const day = on(67);
    const s = await clashing(day, ['10:00', '12:00']);
    const [a1, a2] = [the(s.there[0]), the(s.there[1])];
    await restoreCedar();
    expect(shown(await clashItems('Cedar')), 'Cedar holds the item for both').toEqual([{ title: many(2), about: the(s.here[0]).id, subAccountId: cedarsId() }]);
    await h.engine?.settle();
    const sent = await withCedarsJobSlowed(async () => {
      const acme = rest(h, ADMIN, 'Acme');
      const sleeping = async () => Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'`)).rows[0]?.n ?? 0) > 0;
      const first = acme.call('calendars.bookings.cancel', { id: a1.id });
      const running = await until(async () => ((await sleeping()) ? true : null), 10_000);
      const second = acme.call('calendars.bookings.cancel', { id: a2.id });
      return { 'the job was running when the second cancel was sent': running === true, first: (await first).ok, second: (await second).ok };
    });
    await h.engine?.settle();
    const items = await cedarSays([], 15_000);
    const noJob = await until(async () => ((await jobOf('Cedar')) === null ? true : null), 10_000);
    expect({ ...sent, "Cedar's items": items, 'no job left planned': noJob }, "both of Acme's bookings are cancelled, so nothing clashes and Cedar's item goes").toEqual({
      'the job was running when the second cancel was sent': true,
      first: true,
      second: true,
      "Cedar's items": [],
      'no job left planned': true,
    });
  }, 5 * 60_000);
});

describe("the clash's time passing", () => {
  it("the item is read again at the end of its soonest clash: it names the clashes that remain, with its job planned for the next one's end, and goes with its job once the last has passed", async () => {
    const base = Math.ceil((h.clock.now() + 2 * HOUR) / (30 * MINUTE)) * 30 * MINUTE;
    const [soon, later] = [new Date(base).toISOString(), new Date(base + 2 * HOUR).toISOString()];
    const cedar = await ownersCalendar('Cedar');
    const acme = await ownersCalendar('Acme');
    const c1 = await bookHere(cedar.id, soon);
    const c2 = await bookHere(cedar.id, later);
    await trash();
    await bookElsewhere(acme.id, soon);
    await bookElsewhere(acme.id, later);
    await restoreCedar();
    const two = [{ title: many(2), about: c1.id, subAccountId: cedarsId() }];
    const one = [{ title: ONE, about: c2.id, subAccountId: cedarsId() }];
    const to = (time: number) => h.clock.advance(time - h.clock.now());
    const seen: Record<string, unknown> = {};

    seen['restored'] = { items: shown(await clashItems('Cedar')), "planned for the first clash's end": afterEnd(await plannedFor('Cedar'), c1.end) };
    await to(Date.parse(c1.end) - MINUTE);
    seen['a minute before the first clash ends'] = { items: shown(await clashItems('Cedar')), "planned for the first clash's end": afterEnd(await plannedFor('Cedar'), c1.end) };
    let since = await mark();
    await to(Date.parse(c1.end) + 2_000);
    seen['once the first clash is over'] = { items: await cedarSays(one), told: await toldCedar(since), "planned for the second clash's end": afterEnd(await plannedFor('Cedar'), c2.end) };
    since = await mark();
    await to(Date.parse(c2.end) + 2_000);
    seen['once the second is over'] = { items: await cedarSays([]), told: await toldCedar(since), job: await jobOf('Cedar') };
    expect(seen).toEqual({
      restored: { items: two, "planned for the first clash's end": true },
      'a minute before the first clash ends': { items: two, "planned for the first clash's end": true },
      'once the first clash is over': { items: one, told: [['found', [c2.id]]], "planned for the second clash's end": true },
      'once the second is over': { items: [], told: [['cleared', null]], job: null },
    });
  }, 6 * 60_000);
});

describe('the other Sub-account itself going to the trash, and coming back', () => {
  it("regression: the other Sub-account deleted, its booking holds nobody's time, and Cedar's item names only the booking that still clashes, within seconds", async () => {
    const day = on(71);
    const s = await clashing(day, ['10:00', '12:00'], ['12:00']);
    const [c1, c2] = [the(s.here[0]), the(s.here[1])];
    const birch = await ownersCalendar('Birch');
    const theirs = await book(rest(h, OWNER, 'Birch'), { calendarId: birch.id, contactId: await contact(h, {}, 'Birch'), start: at(day, '10:00') }, 'booking the Owner in Birch at a time Cedar freed');
    await restoreCedar();
    expect(shown(await clashItems('Cedar')), "Cedar holds the item for its ten, which Birch's booking clashes with, and its noon, which Acme's does").toEqual([{ title: many(2), about: c1.id, subAccountId: cedarsId() }]);
    await h.engine?.settle();
    const since = await mark();
    const deleted = await account().call('clients.delete', { id: idOf('Birch'), confirmName: 'Birch' });
    try {
      const said = JSON.stringify(deleted);
      const items = await cedarSays([{ title: ONE, about: c2.id, subAccountId: cedarsId() }]);
      expect({
        deleted: deleted.ok,
        "the delete's answer names anything of Cedar": ['Cedar', cedarsId(), c1.id, c2.id].some((word) => said.includes(word)),
        'held elsewhere, as Cedar reads its ten and its noon': [await heldElsewhere(c1), await heldElsewhere(c2)],
        "Cedar's item": items,
        'Cedar was told': await toldCedar(since),
      }).toEqual({
        deleted: true,
        "the delete's answer names anything of Cedar": false,
        'held elsewhere, as Cedar reads its ten and its noon': [0, 1],
        "Cedar's item": [{ title: ONE, about: c2.id, subAccountId: cedarsId() }],
        'Cedar was told': [['found', [c2.id]]],
      });
    } finally {
      await account().call('clients.restore', { id: idOf('Birch') });
      await account().call('clients.resume', { id: idOf('Birch') });
      await rest(h, OWNER, 'Birch').call('calendars.bookings.cancel', { id: theirs.id });
      await rest(h, OWNER, 'Birch').call(CHECK, {});
    }
  }, 5 * 60_000);

  it("regression: a Sub-account told of a clash with another's booking that stood first loses its item when the other goes to the trash, and is told again and holds it again when the other is restored", async () => {
    const day = on(91);
    const s = await clashing(day, ['10:00']);
    const [mine, theirs] = [the(s.here[0]), the(s.there[0])];
    await restoreCedar();
    await resume();
    const acmesId = idOf('Acme');
    const acmes = [{ title: ONE, about: theirs.id, subAccountId: acmesId }];
    const toldAcme = async (since: string) => (await toldSince(since)).filter((e) => e.subAccountId === acmesId).map((e) => [e.type, e.data['bookingIds'] ?? null]);
    const seen: Record<string, unknown> = {};

    let since = await mark();
    ok(await rest(h, OWNER, 'Acme').call(CHECK, {}), "Acme's own check");
    seen['Acme, told by its own check'] = { item: await saysIn('Acme', acmes), told: await toldAcme(since) };
    await quiet();

    since = await mark();
    await trash();
    const gone = await saysIn('Acme', []);
    seen['Cedar in the trash'] = { "Acme's item": gone, 'Acme was told': await toldAcme(since), 'held elsewhere, as Acme reads its booking': await heldElsewhere(theirs, 'Acme') };
    await quiet();

    since = await mark();
    await restoreCedar();
    const back = await saysIn('Acme', acmes, 15_000);
    seen['Cedar restored'] = { "Acme's item": back, 'Acme was told': await toldAcme(since), "Cedar's item": shown(await clashItems('Cedar')) };
    expect(seen).toEqual({
      'Acme, told by its own check': { item: acmes, told: [['found', [theirs.id]]] },
      'Cedar in the trash': { "Acme's item": [], 'Acme was told': [['cleared', null]], 'held elsewhere, as Acme reads its booking': 0 },
      'Cedar restored': { "Acme's item": acmes, 'Acme was told': [['found', [theirs.id]]], "Cedar's item": [{ title: ONE, about: mine.id, subAccountId: cedarsId() }] },
    });
  }, 5 * 60_000);

  it("the other Sub-account restored again is told and holds the item for its bookings; Cedar's own cancel of one of its two clashing bookings leaves each side's item naming the one left, and nothing of the other Sub-account reaches Cedar beyond the time", async () => {
    const day = on(86);
    const cedar = await ownersCalendar('Cedar');
    const birch = await ownersCalendar('Birch');
    const c1 = await bookHere(cedar.id, at(day, '10:00'));
    const c2 = await bookHere(cedar.id, at(day, '12:00'));
    await trash();
    const inBirch = rest(h, OWNER, 'Birch');
    const b1 = await book(inBirch, { calendarId: birch.id, contactId: await contact(h, {}, 'Birch'), start: at(day, '10:00') }, 'booking the Owner in Birch at ten, a time Cedar freed');
    const b2 = await book(inBirch, { calendarId: birch.id, contactId: await contact(h, {}, 'Birch'), start: at(day, '12:00') }, 'booking the Owner in Birch at noon, a time Cedar freed');
    await restoreCedar();
    await resume();
    const birchsId = idOf('Birch');
    const seen: Record<string, unknown> = {};
    seen['Cedar restored'] = shown(await clashItems('Cedar'));
    ok(await account().call('clients.delete', { id: birchsId, confirmName: 'Birch' }), 'deleting Birch');
    try {
      const goneWithBirch = await cedarSays([]);
      seen['with Birch in the trash, once Cedar is read'] = { "Cedar's item": goneWithBirch, "Cedar's re-read, parked for Birch's restore": (await jobOf('Cedar'))?.runAt.slice(0, 4) ?? null };
      await quiet();

      const restoredAt = await mark();
      ok(await account().call('clients.restore', { id: birchsId }), 'restoring Birch');
      await quiet();
      seen['Birch restored'] = {
        'Birch was told': (await toldSince(restoredAt)).filter((e) => e.subAccountId === birchsId).map((e) => [e.type, e.data['bookingIds'] ?? null]),
        "Birch's item": await saysIn('Birch', [{ title: many(2), about: b1.id, subAccountId: birchsId }]),
        "Birch's job is planned for its first clash's end": afterEnd(await plannedFor('Birch'), b1.end),
        'held elsewhere, as Cedar reads its ten and its noon': [await heldElsewhere(c1), await heldElsewhere(c2)],
      };

      const cancelledAt = await mark();
      ok(await rest(h, OWNER, 'Cedar').call('calendars.bookings.cancel', { id: c1.id }), "cancelling Cedar's ten o'clock booking");
      const cedars = await cedarSays([{ title: ONE, about: c2.id, subAccountId: cedarsId() }]);
      const birchs = await saysIn('Birch', [{ title: ONE, about: b2.id, subAccountId: birchsId }]);
      const reached = JSON.stringify({ items: await clashItems('Cedar'), told: (await toldSince(restoredAt)).filter((e) => e.subAccountId === cedarsId()) });
      const ofBirch = { 'its name': 'Birch', 'its id': birchsId, "its Calendar's name": birch.name, "its Calendar's id": birch.id, 'its ten': b1.id, 'its noon': b2.id, "its ten's Contact": b1.contactId, "its noon's Contact": b2.contactId };
      seen["Cedar's own cancel of its ten o'clock booking"] = {
        "Cedar's item": cedars,
        "Birch's item": birchs,
        'Cedar was told': await toldCedar(cancelledAt),
        "Cedar's item says its User is held in another Sub-account": reached.includes('in another Sub-account from '),
        "of Birch's, in what Cedar holds or was told": Object.entries(ofBirch).filter(([, word]) => reached.includes(word)).map(([what]) => what),
      };
      expect(seen).toEqual({
        'Cedar restored': [{ title: many(2), about: c1.id, subAccountId: cedarsId() }],
        'with Birch in the trash, once Cedar is read': { "Cedar's item": [], "Cedar's re-read, parked for Birch's restore": '9999' },
        'Birch restored': {
          'Birch was told': [['found', [b1.id, b2.id]]],
          "Birch's item": [{ title: many(2), about: b1.id, subAccountId: birchsId }],
          "Birch's job is planned for its first clash's end": true,
          'held elsewhere, as Cedar reads its ten and its noon': [1, 1],
        },
        "Cedar's own cancel of its ten o'clock booking": {
          "Cedar's item": [{ title: ONE, about: c2.id, subAccountId: cedarsId() }],
          "Birch's item": [{ title: ONE, about: b2.id, subAccountId: birchsId }],
          'Cedar was told': [['found', [c2.id]]],
          "Cedar's item says its User is held in another Sub-account": true,
          "of Birch's, in what Cedar holds or was told": [],
        },
      });
    } finally {
      await account().call('clients.restore', { id: birchsId });
      await account().call('clients.resume', { id: birchsId });
      for (const theirs of [b1, b2]) await inBirch.call('calendars.bookings.cancel', { id: theirs.id });
      await inBirch.call(CHECK, {});
    }
  }, 6 * 60_000);

  it("regression: Cedar's own check while the other Sub-account is in the trash keeps the mark, so the other's restore tells Cedar again", async () => {
    const day = on(95);
    const cedar = await ownersCalendar('Cedar');
    const birch = await ownersCalendar('Birch');
    const mine = await bookHere(cedar.id, at(day, '10:00'));
    await trash();
    const inBirch = rest(h, OWNER, 'Birch');
    const theirs = await book(inBirch, { calendarId: birch.id, contactId: await contact(h, {}, 'Birch'), start: at(day, '10:00') }, 'booking the Owner in Birch at a time Cedar freed');
    await restoreCedar();
    await resume();
    const one = [{ title: ONE, about: mine.id, subAccountId: cedarsId() }];
    expect(shown(await clashItems('Cedar')), 'Cedar holds the item').toEqual(one);
    const seen: Record<string, unknown> = {};
    ok(await account().call('clients.delete', { id: idOf('Birch'), confirmName: 'Birch' }), 'deleting Birch');
    try {
      seen["Cedar's item, with Birch in the trash"] = await cedarSays([]);
      await quiet();
      const parked = await jobOf('Cedar');
      seen["Cedar's re-read, parked"] = parked?.runAt.slice(0, 4) ?? null;
      ok(await rest(h, OWNER, 'Cedar').call(CHECK, {}), "Cedar's own check, with Birch in the trash");
      await quiet();
      seen["Cedar's re-read, after its own check"] = (await jobOf('Cedar'))?.runAt.slice(0, 4) ?? null;
      const since = await mark();
      ok(await account().call('clients.restore', { id: idOf('Birch') }), 'restoring Birch');
      seen['held elsewhere, as Cedar reads its booking'] = await heldElsewhere(mine);
      await h.engine?.settle();
      seen["Cedar's item, with Birch restored"] = await cedarSays(one);
      seen['Cedar was told'] = await toldCedar(since);
      expect(seen).toEqual({
        "Cedar's item, with Birch in the trash": [],
        "Cedar's re-read, parked": '9999',
        "Cedar's re-read, after its own check": '9999',
        'held elsewhere, as Cedar reads its booking': 1,
        "Cedar's item, with Birch restored": one,
        'Cedar was told': [['found', [mine.id]]],
      });
    } finally {
      await account().call('clients.restore', { id: idOf('Birch') });
      await account().call('clients.resume', { id: idOf('Birch') });
      await inBirch.call('calendars.bookings.cancel', { id: theirs.id });
      await inBirch.call(CHECK, {});
    }
  }, 5 * 60_000);
});

describe("an outside calendar's event in the other Sub-account going away", () => {
  async function ofAcmeInCedar(since: string, began: Date, connection: string): Promise<string[]> {
    const entries = await h.pools.admin.query<{ what: string }>('SELECT row_to_json(a)::text AS what FROM activity_log a WHERE sub_account_id = $1 AND at >= $2', [cedarsId(), began]);
    const reached = JSON.stringify({ items: await clashItems('Cedar'), told: (await toldSince(since)).filter((e) => e.subAccountId === cedarsId()), entries: entries.rows.map((r) => r.what) });
    const ofAcme = { 'its name': 'Acme', 'its id': idOf('Acme'), 'the connection': connection, "the event's title": OUTSIDE_TITLE };
    return Object.entries(ofAcme).filter(([, word]) => reached.includes(word)).map(([what]) => what);
  }

  it("regression: an outside event removed at its provider, and read as gone by the other Sub-account's next sync, holds nobody's time, and Cedar's item goes", async () => {
    const scene = the((await outsideClash(on(82))) ?? undefined, 'the clash with an outside event');
    const since = await mark();
    const began = await databaseNow();
    removeOutside([scene.event.id]);
    await h.fakes.calendar.reconcile();
    const read = await synced(scene.connection, 'connected', []);
    const held = await heldElsewhere(scene.mine);
    await h.engine?.settle();
    const items = await cedarSays([]);
    expect({ "read as gone by Acme's sync": read, 'held elsewhere, as Cedar reads it': held, "Cedar's item": items, 'Cedar was told': await toldCedar(since), "of Acme's, in what Cedar holds or was told": await ofAcmeInCedar(since, began, scene.connection), "Acme's items": shown(await clashItems('Acme')) }).toEqual({
      "read as gone by Acme's sync": true,
      'held elsewhere, as Cedar reads it': 0,
      "Cedar's item": [],
      'Cedar was told': [['cleared', null]],
      "of Acme's, in what Cedar holds or was told": [],
      "Acme's items": [],
    });
  }, 5 * 60_000);

  it("regression: an outside event moved at its provider off the time of Cedar's booking, its notice arriving, holds nobody's time then, and Cedar's item goes", async () => {
    const day = on(83);
    const scene = the((await outsideClash(day)) ?? undefined, 'the clash with an outside event');
    const since = await mark();
    await h.fakes.calendar.moveEvent(scene.event.id, at(day, '15:00'), at(day, '15:45'));
    const read = await synced(scene.connection, 'connected', [at(day, '15:00')]);
    const held = await heldElsewhere(scene.mine);
    await h.engine?.settle();
    const items = await cedarSays([]);
    expect({ "read at its new time by Acme's sync": read, 'held elsewhere at ten, as Cedar reads it': held, "Cedar's item": items, 'Cedar was told': await toldCedar(since) }).toEqual({
      "read at its new time by Acme's sync": true,
      'held elsewhere at ten, as Cedar reads it': 0,
      "Cedar's item": [],
      'Cedar was told': [['cleared', null]],
    });
  }, 5 * 60_000);
});

describe("an outside calendar's connection in the other Sub-account going away", () => {
  it("regression: the outside calendar disconnected in the other Sub-account, its events hold nobody's time, and Cedar's item goes", async () => {
    const scene = the((await outsideClash(on(84))) ?? undefined, 'the clash with an outside event');
    const since = await mark();
    const gone = await rest(h, OWNER, 'Acme').call('calendars.connections.disconnect', { id: scene.connection });
    const said = JSON.stringify(gone);
    const status = (await keeps(scene.connection)).status;
    const held = await heldElsewhere(scene.mine);
    await h.engine?.settle();
    const items = await cedarSays([]);
    expect({ disconnected: gone.ok && status === 'disconnected', "the answer names anything of Cedar": ['Cedar', cedarsId(), scene.mine.id].some((word) => said.includes(word)), 'held elsewhere, as Cedar reads it': held, "Cedar's item": items, 'Cedar was told': await toldCedar(since) }).toEqual({
      disconnected: true,
      'the answer names anything of Cedar': false,
      'held elsewhere, as Cedar reads it': 0,
      "Cedar's item": [],
      'Cedar was told': [['cleared', null]],
    });
  }, 5 * 60_000);

  it("the provider withdrawing access leaves the other Sub-account's connection broken with the events it last read, which go on holding the User's time: Cedar's item and its planned job stay exactly as they were, and Cedar's own check finds the same clash", async () => {
    const scene = the((await outsideClash(on(85))) ?? undefined, 'the clash with an outside event');
    const before = { job: await jobOf('Cedar'), kept: await keptForCedar(), items: await clashItems('Cedar') };
    expect({ job: before.job?.tool, kept: before.kept.length }, 'Cedar holds the item and its planned job').toEqual({ job: RECHECK_TOOL, kept: 1 });
    const since = await mark();
    await h.fakes.calendar.revoke(userId(h, OWNER));
    const broken = await synced(scene.connection, 'broken', [scene.event.start]);
    await quiet();
    expect(
      { broken, 'held elsewhere, as Cedar reads it': await heldElsewhere(scene.mine), told: await toldSince(since), job: await jobOf('Cedar'), kept: await keptForCedar(), items: await clashItems('Cedar') },
      'the connection is broken and keeps its event, which still holds the Owner; nothing was read again',
    ).toEqual({ broken: true, 'held elsewhere, as Cedar reads it': 1, told: [], ...before });
    await resume();
    const again = ok<{ clashing: number; bookingIds: string[] }>(await rest(h, OWNER, 'Cedar').call(CHECK, {}), "Cedar's own check");
    expect(again, "Cedar's own check finds the same booking still clashing").toEqual({ clashing: 1, bookingIds: [scene.mine.id] });
  }, 5 * 60_000);
});

describe('what is added in the other Sub-account', () => {
  it("a connection made there whose event falls on a booking of Cedar's, an outside event added there over another, and a booking tried there at the time of a third: the first two hold the User's time and the third is refused, and none writes anything in Cedar, which gets its item only from its own check", async () => {
    const day = on(87);
    const owner = userId(h, OWNER);
    const cedar = await ownersCalendar('Cedar');
    const acme = await ownersCalendar('Acme');
    const c1 = await bookHere(cedar.id, at(day, '09:00'));
    const c2 = await bookHere(cedar.id, at(day, '11:00'));
    const c3 = await bookHere(cedar.id, at(day, '13:00'));
    h.fakes.calendar.signIn(owner);
    const e1 = await outsideEvent(at(day, '09:15'), at(day, '09:45'));
    await quiet();
    const since = await mark();
    const began = await databaseNow();
    const nothing = { events: [], entries: [], items: 0, job: null };
    const seen: Record<string, unknown> = {};

    const connection = await connectOutside();
    await h.fakes.calendar.reconcile();
    seen["a connection made in Acme whose event falls on Cedar's nine o'clock booking"] = {
      "read by Acme's sync": await synced(connection, 'connected', [e1.start]),
      'held elsewhere, as Cedar reads it': await heldElsewhere(c1),
      'written in Cedar': await writtenInCedar(since, began),
    };
    const e2 = await outsideEvent(at(day, '11:15'), at(day, '11:45'));
    seen["an outside event added in Acme over Cedar's eleven o'clock booking"] = {
      "read by Acme's sync": await synced(connection, 'connected', [e1.start, e2.start]),
      'held elsewhere, as Cedar reads it': await heldElsewhere(c2),
      'written in Cedar': await writtenInCedar(since, began),
    };
    const tried = await rest(h, ADMIN, 'Acme').call('calendars.bookings.create', { calendarId: acme.id, contactId: await contact(h), start: c3.start });
    if (tried.ok) elsewhere.push((tried.data as BookingOut).id);
    seen["a booking tried in Acme at the time of Cedar's one o'clock booking"] = {
      answered: tried.ok ? 'booked' : `${tried.error.code}: ${tried.error.message}`,
      'says anything of Cedar': [cedar.name, 'Cedar', cedarsId(), c3.id].some((word) => JSON.stringify(tried).includes(word)),
      'written in Cedar': await writtenInCedar(since, began),
    };
    expect(seen).toEqual({
      "a connection made in Acme whose event falls on Cedar's nine o'clock booking": { "read by Acme's sync": true, 'held elsewhere, as Cedar reads it': 1, 'written in Cedar': nothing },
      "an outside event added in Acme over Cedar's eleven o'clock booking": { "read by Acme's sync": true, 'held elsewhere, as Cedar reads it': 1, 'written in Cedar': nothing },
      "a booking tried in Acme at the time of Cedar's one o'clock booking": { answered: 'invalid_input: That time is taken.', 'says anything of Cedar': false, 'written in Cedar': nothing },
    });

    const mark2 = await mark();
    const own = ok<{ clashing: number; bookingIds: string[] }>(await rest(h, OWNER, 'Cedar').call(CHECK, {}), "Cedar's own check");
    const told = await toldCedar(mark2);
    const items = await clashItems('Cedar');
    expect({ own, told, items: shown(items), "names the outside events' title": JSON.stringify({ items, told }).includes(OUTSIDE_TITLE) }, "Cedar's own check names the two bookings the outside events fall on").toEqual({
      own: { clashing: 2, bookingIds: [c1.id, c2.id] },
      told: [['found', [c1.id, c2.id]]],
      items: [{ title: many(2), about: c1.id, subAccountId: cedarsId() }],
      "names the outside events' title": false,
    });
  }, 6 * 60_000);
});

describe('the word clients.delete sends, called directly, and the function that does the work', () => {
  const said = (outcome: Outcome) => (outcome.ok ? JSON.stringify(outcome.data) : 'refused');

  it('only a User who may edit in Calendars, in a Sub-account they reach and that stands, may call it; it answers nothing and records nothing', async () => {
    const role = await h.roles.create(await h.tenant(OWNER, null), { name: `Calendars without edit ${unique('r')}`, rights: { calendars: ROLE_ACTIONS.filter((a) => a !== 'edit') } });
    const kim = h.world.user('Kim').id;
    const began = await databaseNow();
    const seen: Record<string, string> = {};
    seen['the Owner, in Acme'] = said(await rest(h, OWNER, 'Acme').call(FREED, {}));
    seen["Acme's Admin, in Acme"] = said(await rest(h, ADMIN, 'Acme').call(FREED, {}));
    await h.roles.assign(await h.tenant(OWNER, null), kim, { roleId: the(role.id ?? undefined, "the Role's id") });
    try {
      seen['Kim, whose Role may view in Calendars and not edit, in Acme'] = said(await rest(h, 'Kim', 'Acme').call(FREED, {}));
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), kim, { builtIn: 'user' });
    }
    seen['Lee, who reaches Birch and Cedar, in Acme'] = said(await rest(h, 'Lee', 'Acme').call(FREED, {}));
    seen["the Owner, in Juniper's Sub-account, another Account's"] = said(await rest(h, OWNER, 'Juniper').call(FREED, {}));
    seen["Juniper's Owner, in Cedar, another Account's"] = said(await rest(h, JUNIPER_OWNER, 'Cedar').call(FREED, {}));
    seen['a visitor, on Acme'] = said(await h.anonymous(BRAND, 'Acme').driver('rest').call(FREED, {}));
    await trash();
    seen['the Owner, in Cedar while it is in the trash'] = said(await rest(h, OWNER, 'Cedar').call(FREED, {}));
    const entries = await h.pools.admin.query<{ what: string }>(`SELECT action || ' by ' || principal_kind AS what FROM activity_log WHERE action = $1 AND at >= $2`, [FREED, began]);
    expect({ ...seen, 'its Activity log entries': entries.rows.map((r) => r.what) }).toEqual({
      'the Owner, in Acme': '{}',
      "Acme's Admin, in Acme": '{}',
      'Kim, whose Role may view in Calendars and not edit, in Acme': 'refused',
      'Lee, who reaches Birch and Cedar, in Acme': 'refused',
      "the Owner, in Juniper's Sub-account, another Account's": 'refused',
      "Juniper's Owner, in Cedar, another Account's": 'refused',
      'a visitor, on Acme': 'refused',
      'the Owner, in Cedar while it is in the trash': 'refused',
      'its Activity log entries': [],
    });
  }, 5 * 60_000);

  it("called in Acme it has Cedar's item read again, which finds it unchanged; called in Birch, which holds no booking of the User, and in Juniper, another Account, it writes nothing of Cedar's; each answers the same nothing and nothing is told or logged", async () => {
    const day = on(89);
    const s = await clashing(day, ['10:00']);
    const mine = the(s.here[0]);
    await restoreCedar();
    await resume();
    await jobsRun();
    const juniper = await ownersCalendar('Juniper', JUNIPER_OWNER);
    const theirs = await book(rest(h, JUNIPER_OWNER, 'Juniper'), { calendarId: juniper.id, contactId: await contact(h, {}, 'Juniper', JUNIPER_OWNER), start: at(day, '10:00') }, "booking Juniper's Owner in Juniper at ten");
    try {
      await quiet();
      const before = { job: await jobOf('Cedar'), kept: await keptForCedar(), items: shown(await clashItems('Cedar')) };
      expect({ job: before.job?.tool, items: before.items }, 'Cedar holds the item and its planned job').toEqual({ job: RECHECK_TOOL, items: [{ title: ONE, about: mine.id, subAccountId: cedarsId() }] });
      const since = await mark();
      const began = await databaseNow();
      const answers: Record<string, string> = {};
      answers['in Birch'] = said(await rest(h, 'Birch Admin', 'Birch').call(FREED, {}));
      answers['in Juniper'] = said(await rest(h, JUNIPER_OWNER, 'Juniper').call(FREED, {}));
      await quiet();
      const untouched = { job: await jobOf('Cedar'), kept: await keptForCedar() };
      answers['in Acme'] = said(await rest(h, ADMIN, 'Acme').call(FREED, {}));
      await jobsRun();
      const after = await jobOf('Cedar');
      const entries = await h.pools.admin.query<{ what: string }>(`SELECT action || ' by ' || principal_kind AS what FROM activity_log WHERE at >= $1 AND sub_account_id = ANY ($2::uuid[])`, [
        began,
        ['Acme', 'Birch', 'Cedar', 'Juniper'].map(idOf),
      ]);
      expect({
        answers,
        "Cedar's job and item after the calls in Birch and Juniper": untouched,
        "after the call in Acme, Cedar's job ran and planned itself again for the clash's end": after !== null && after.version !== before.job?.version && afterEnd(await plannedFor('Cedar'), mine.end),
        "Cedar's item": shown(await clashItems('Cedar')),
        'clash events raised anywhere': await toldSince(since),
        'Activity log entries in the four': entries.rows.map((r) => r.what),
      }).toEqual({
        answers: { 'in Birch': '{}', 'in Juniper': '{}', 'in Acme': '{}' },
        "Cedar's job and item after the calls in Birch and Juniper": { job: before.job, kept: before.kept },
        "after the call in Acme, Cedar's job ran and planned itself again for the clash's end": true,
        "Cedar's item": before.items,
        'clash events raised anywhere': [],
        'Activity log entries in the four': [],
      });
    } finally {
      await rest(h, JUNIPER_OWNER, 'Juniper').call('calendars.bookings.cancel', { id: theirs.id });
    }
  }, 5 * 60_000);

  it('the app role may not call the function that does the work, which is no definer: called in Juniper naming Harbor, and in Acme, it is refused and writes nothing', async () => {
    const day = on(90);
    const s = await clashing(day, ['10:00']);
    const mine = the(s.here[0]);
    await restoreCedar();
    await jobsRun();
    const before = { job: await jobOf('Cedar'), kept: await keptForCedar() };
    expect(before.job?.tool, 'Cedar keeps its planned job').toBe(RECHECK_TOOL);
    const harbor = h.world.subAccount('Cedar').accountId;
    const direct = async (tenant: TenantContext, outside: readonly string[]): Promise<string> => {
      try {
        await h.db.withTenantClient(tenant, (c: pg.PoolClient) =>
          c.query('SELECT calendars_recheck_clashes_in($1::uuid, $2::uuid[], $3::uuid[], $4::timestamptz, $5::timestamptz)', [harbor, outside, [userId(h, OWNER)], mine.start, mine.end]),
        );
        return 'called';
      } catch (error) {
        return `refused: ${(error as Error).message}`;
      }
    };
    const rights = await h.db.withTenantClient(await h.tenant('Sam', 'Acme'), (c: pg.PoolClient) =>
      c.query<{ definer: boolean; may: boolean }>(`SELECT p.prosecdef AS definer, has_function_privilege(p.oid, 'EXECUTE') AS may FROM pg_proc p WHERE p.proname = 'calendars_recheck_clashes_in'`),
    );
    const inJuniper = await direct(await h.tenant(JUNIPER_OWNER, 'Juniper'), []);
    const inAcme = await direct(await h.tenant('Sam', 'Acme'), [idOf('Acme')]);
    await quiet();
    const refused = 'refused: permission denied for function calendars_recheck_clashes_in';
    expect({ 'as the app role': rights.rows, 'in Juniper, naming Harbor': inJuniper, 'in Acme': inAcme, "Cedar's job and item": { job: await jobOf('Cedar'), kept: await keptForCedar() } }).toEqual({
      'as the app role': [{ definer: false, may: false }],
      'in Juniper, naming Harbor': refused,
      'in Acme': refused,
      "Cedar's job and item": before,
    });
  }, 5 * 60_000);
});

describe('two Sub-accounts changing overlapping bookings at the same moment', () => {
  const deadlocks = async (): Promise<number> => Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks::text AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? -1);
  const said = (n: number) => (n === 1 ? ONE : many(n));

  it('ten times over, Cedar and Acme each cancel a booking that clashes with the other\'s at the same moment: both go through, each item ends right, and no deadlock is raised', async () => {
    await noMarksLeft();
    const day = on(96);
    const times = ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00'];
    const s = await clashing(day, times);
    await restoreCedar();
    await resume();
    ok(await rest(h, OWNER, 'Acme').call(CHECK, {}), "Acme's own check");
    await quiet();
    const acmesId = idOf('Acme');
    const start = {
      Cedar: shown(await clashItems('Cedar')),
      Acme: shown(await clashItems('Acme')),
      'their re-reads': [(await jobOf('Cedar'))?.tool ?? null, (await jobOf('Acme'))?.tool ?? null],
    };
    expect(start, 'each holds an item for its ten bookings and a planned re-read').toEqual({
      Cedar: [{ title: many(10), about: the(s.here[0]).id, subAccountId: cedarsId() }],
      Acme: [{ title: many(10), about: the(s.there[0]).id, subAccountId: acmesId }],
      'their re-reads': [RECHECK_TOOL, RECHECK_TOOL],
    });

    const before = await deadlocks();
    const rounds: { cancelled: [boolean, boolean]; Cedar: unknown; Acme: unknown }[] = [];
    const wanted: typeof rounds = [];
    await h.pools.migrator.query(
      `CREATE FUNCTION public.pins_slow_reread() RETURNS trigger LANGUAGE plpgsql AS $$
       DECLARE r engine.scheduled_event;
       BEGIN
         IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
         IF r.key = '${RECHECK_KEY}' AND r.sub_account_id IN ('${cedarsId()}'::uuid, '${acmesId}'::uuid) THEN PERFORM pg_sleep(0.3); END IF;
         IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
         RETURN NEW;
       END $$`,
    );
    await h.pools.migrator.query('CREATE TRIGGER pins_slow_reread BEFORE INSERT OR UPDATE OR DELETE ON engine.scheduled_event FOR EACH ROW EXECUTE FUNCTION public.pins_slow_reread()');
    try {
      for (let i = 0; i < times.length; i++) {
        const [mine, theirs] = [the(s.here[i]), the(s.there[i])];
        const [inCedar, inAcme] = await Promise.all([rest(h, OWNER, 'Cedar').call('calendars.bookings.cancel', { id: mine.id }), rest(h, ADMIN, 'Acme').call('calendars.bookings.cancel', { id: theirs.id })]);
        const left = times.length - i - 1;
        const cedars = left === 0 ? [] : [{ title: said(left), about: the(s.here[i + 1]).id, subAccountId: cedarsId() }];
        const acmes = left === 0 ? [] : [{ title: said(left), about: the(s.there[i + 1]).id, subAccountId: acmesId }];
        rounds.push({ cancelled: [inCedar.ok, inAcme.ok], Cedar: await saysIn('Cedar', cedars, 15_000), Acme: await saysIn('Acme', acmes, 15_000) });
        wanted.push({ cancelled: [true, true], Cedar: cedars, Acme: acmes });
      }
    } finally {
      await h.pools.migrator.query('DROP TRIGGER pins_slow_reread ON engine.scheduled_event');
      await h.pools.migrator.query('DROP FUNCTION public.pins_slow_reread()');
    }
    await sleep(1_500);
    expect({ rounds, 'deadlocks raised': (await deadlocks()) - before, 'their re-reads': [await jobOf('Cedar'), await jobOf('Acme')] }).toEqual({ rounds: wanted, 'deadlocks raised': 0, 'their re-reads': [null, null] });
  }, 8 * 60_000);
});

describe("the mark a Sub-account going to the trash leaves on others' re-reads (toldOf)", () => {
  const acmesId = () => idOf('Acme');
  async function acmesReread(): Promise<{ runAt: string; toldOf: unknown; version: string } | null> {
    const { rows } = await h.pools.admin.query<{ run_at: string; told: unknown; version: string }>(
      `SELECT run_at::text AS run_at, data->'toldOf' AS told, xmin::text AS version FROM engine.scheduled_event WHERE sub_account_id = $1 AND key = $2`,
      [acmesId(), RECHECK_KEY],
    );
    const row = rows[0];
    return row ? { runAt: row.run_at, toldOf: row.told, version: row.version } : null;
  }
  async function asAppRole(tenant: TenantContext, text: string, values: unknown[]): Promise<string> {
    try {
      await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query(text, values));
      return 'done';
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    }
  }
  async function acmeTold(day: string): Promise<{ mine: BookingOut; theirs: BookingOut }> {
    const s = await clashing(day, ['10:00']);
    await restoreCedar();
    ok(await rest(h, OWNER, 'Acme').call(CHECK, {}), "Acme's own check");
    await quiet();
    return { mine: the(s.here[0]), theirs: the(s.there[0]) };
  }

  it("a toldOf planted by the app role: it cannot write another Sub-account's re-read, and one planted through the engine lands on its own Sub-account's row alone", async () => {
    await noMarksLeft();
    await acmeTold(on(92));
    const before = { job: await jobOf('Cedar'), kept: await keptForCedar() };
    expect(before.job?.tool, 'Cedar keeps its re-read').toBe(RECHECK_TOOL);
    const sam = await h.tenant('Sam', 'Acme');
    const direct = await asAppRole(sam, `UPDATE engine.scheduled_event SET data = jsonb_set(data, '{toldOf}', $2::jsonb) WHERE sub_account_id = $1 AND key = $3`, [cedarsId(), JSON.stringify([acmesId()]), RECHECK_KEY]);
    const planted = await asAppRole(sam, `SELECT engine.schedule_event($1, $2, NULL, NULL, $3::jsonb, now() + interval '400 days', $4)`, [RECHECK_KEY, RECHECK_DUE, JSON.stringify({ said: '', toldOf: [cedarsId(), idOf('Birch')] }), RECHECK_TOOL]);
    const { rows } = await h.pools.admin.query<{ place: string }>(`SELECT sub_account_id::text AS place FROM engine.scheduled_event WHERE key = $1 AND data->'toldOf' ?| $2::text[] ORDER BY 1`, [RECHECK_KEY, [cedarsId(), idOf('Birch'), acmesId()]]);
    expect(
      { 'writing Cedar\'s re-read': direct.split(' for ')[0], 'rows marked': rows.map((r) => h.world.subAccounts.find((sub) => sub.id === r.place)?.name ?? r.place), "Cedar's re-read and item": { job: await jobOf('Cedar'), kept: await keptForCedar() } },
      `planting through the engine: ${planted}`,
    ).toEqual({ "writing Cedar's re-read": 'refused: permission denied', 'rows marked': planted === 'done' ? ['Acme'] : [], "Cedar's re-read and item": before });
  }, 5 * 60_000);

  it("the re-tell, called as the app role by a User who may not take the check, writes nothing; called by one who may it brings the marked re-read forward and takes the mark off", async () => {
    const { theirs } = await acmeTold(on(93));
    await h.pools.admin.query(`UPDATE engine.scheduled_event SET run_at = '9999-01-01', data = jsonb_set(data, '{toldOf}', $2::jsonb) WHERE sub_account_id = $1 AND key = $3`, [acmesId(), JSON.stringify([cedarsId()]), RECHECK_KEY]);
    const parked = await acmesReread();
    const role = await h.roles.create(await h.tenant(OWNER, null), { name: `Calendars without edit ${unique('r')}`, rights: { calendars: ROLE_ACTIONS.filter((a) => a !== 'edit') } });
    const lee = h.world.user('Lee').id;
    await h.roles.assign(await h.tenant(OWNER, null), lee, { roleId: the(role.id ?? undefined, "the Role's id") });
    let byLee: string;
    try {
      byLee = await asAppRole(await h.tenant('Lee', 'Cedar'), 'SELECT calendars_retell_clashes_elsewhere()', []);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), lee, { builtIn: 'user' });
    }
    const afterLee = await acmesReread();
    const since = await mark();
    const byOwner = await asAppRole(await h.tenant('Cedar Admin', 'Cedar'), 'SELECT calendars_retell_clashes_elsewhere()', []);
    await h.engine?.settle();
    const replanned = await until(async () => {
      const now = await acmesReread();
      return now !== null && now.version !== afterLee?.version && afterEnd(await plannedFor('Acme'), theirs.end) ? now : null;
    }, 15_000);
    expect({
      parked: { runAt: parked?.runAt.slice(0, 4), toldOf: parked?.toldOf },
      'called by Lee': byLee,
      'after Lee': afterLee,
      'called by the Owner': byOwner,
      'after the Owner, planned for the clash\'s end and no longer marked': replanned !== null && (replanned.toldOf === null || JSON.stringify(replanned.toldOf) === '[]'),
      "Acme's item": shown(await clashItems('Acme')),
      'clash events raised': await toldSince(since),
    }).toEqual({
      parked: { runAt: '9999', toldOf: [cedarsId()] },
      'called by Lee': 'done',
      'after Lee': parked,
      'called by the Owner': 'done',
      "after the Owner, planned for the clash's end and no longer marked": true,
      "Acme's item": [{ title: ONE, about: theirs.id, subAccountId: acmesId() }],
      'clash events raised': [],
    });
  }, 5 * 60_000);

  it('a Sub-account purged while a mark names it: the marked re-read stays parked and never runs, and nothing is told', async () => {
    const owner = account();
    const name = `Dune ${unique('d')}`;
    const made = ok<{ id: string; brandId: string }>(await owner.call('clients.create', { name, timeZone: 'UTC' }), `creating ${name}`);
    h.world.subAccounts.push({ id: made.id, name, accountId: h.world.subAccount('Acme').accountId, brandId: made.brandId });
    const day = on(94);
    const dune = await ownersCalendar(name);
    const acme = await ownersCalendar('Acme');
    await book(rest(h, OWNER, name), { calendarId: dune.id, contactId: await contact(h, {}, name), start: at(day, '10:00') }, `booking the Owner in ${name}`);
    const del = async () => ok(await owner.call('clients.delete', { id: made.id, confirmName: name }), `deleting ${name}`);
    await del();
    const theirs = await bookElsewhere(acme.id, at(day, '10:00'));
    ok(await owner.call('clients.restore', { id: made.id }), `restoring ${name}`);
    ok(await rest(h, OWNER, 'Acme').call(CHECK, {}), "Acme's own check");
    await quiet();
    const told = shown(await clashItems('Acme'));
    await del();
    await saysIn('Acme', []);
    await quiet();
    const parked = await acmesReread();
    await h.pools.admin.query(`UPDATE sub_accounts SET deleted_at = now() - interval '31 days' WHERE id = $1`, [made.id]);
    const platform: TenantContext = { accountId: h.world.subAccount('Acme').accountId, subAccountId: null, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 };
    const purged = await asAppRole(platform, 'SELECT tenancy.purge_deleted_sub_accounts(100000)', []);
    const since = await mark();
    await quiet();
    const { rows } = await h.pools.admin.query<{ gone: boolean }>('SELECT purged_at IS NOT NULL AS gone FROM sub_accounts WHERE id = $1', [made.id]);
    expect({
      'Acme was told': told,
      'parked when it went': { runAt: parked?.runAt.slice(0, 4), toldOf: parked?.toldOf },
      purged: purged === 'done' && (rows[0]?.gone ?? true),
      'after the purge': await acmesReread(),
      "Acme's item": shown(await clashItems('Acme')),
      'clash events raised': await toldSince(since),
    }).toEqual({
      'Acme was told': [{ title: ONE, about: theirs.id, subAccountId: acmesId() }],
      'parked when it went': { runAt: '9999', toldOf: [made.id] },
      purged: true,
      'after the purge': parked,
      "Acme's item": [],
      'clash events raised': [],
    });
  }, 5 * 60_000);
});

describe("a Live AI agent's cancel, for a Contact who entered the code sent to them", () => {
  beforeAll(async () => {
    await h.close();
    cals.clear();
    h = await bootInjection();
  }, 10 * 60_000);

  it("takes the booking off Cedar's item as a User's does", async () => {
    const day = on(70);
    const cedar = await ownersCalendar('Cedar');
    const acme = await ownersCalendar('Acme');
    const mine = await bookHere(cedar.id, at(day, '10:00'));
    await trash();
    const ada = await person(h, 'Ada');
    const theirs = await book(rest(h, OWNER, 'Acme'), { calendarId: acme.id, contactId: ada.id, start: at(day, '10:00') }, 'booking Ada with the Owner in Acme at ten');
    elsewhere.push(theirs.id);
    await restoreCedar();
    const one = [{ title: ONE, about: mine.id, subAccountId: cedarsId() }];
    expect(shown(await clashItems('Cedar')), 'Cedar holds the item').toEqual(one);

    const admin = rest(h, ADMIN, 'Acme');
    const mail = the(ok<{ channelAccounts: { id: string; status: string }[] }>(await admin.call('channel-accounts.list', { channel: 'email' }), "Acme's email Channel accounts").channelAccounts.find((a) => a.status !== 'disconnected'), "Acme's email Channel account");
    const agent = ok<{ id: string }>(
      await admin.call('live-ai-agents.create', {
        name: `Front desk ${tag()}`,
        instructions: { prompt: 'Answer questions about Acme politely.' },
        tools: ['conversations.send', 'calendars.bookings.list', 'calendars.bookings.cancel', 'live-ai-agents.verify.send-code', 'live-ai-agents.verify.check-code'],
        calendarIds: [acme.id],
      }),
      'making the agent',
    );
    ok(await admin.call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
    const others = ok<{ agents: { id: string; channelAccountIds: string[] }[] }>(await admin.call('live-ai-agents.list', { limit: 200 }), 'listing agents');
    for (const other of others.agents) {
      if (other.id !== agent.id && other.channelAccountIds.includes(mail.id)) ok(await admin.call('live-ai-agents.channels.set', { id: other.id, channelAccountIds: other.channelAccountIds.filter((c) => c !== mail.id) }), 'taking another agent off the Channel account');
    }
    ok(await admin.call('live-ai-agents.channels.set', { id: agent.id, channelAccountIds: [mail.id] }), 'putting the agent on the Channel account');
    const replyTo = await emailThread(h, ada);

    const from = h.fakes.email.sent.length;
    h.fakes.ai.script([{ tool: 'live-ai-agents.verify.send-code', input: { action: { tool: 'calendars.bookings.cancel', input: { id: theirs.id } }, channel: 'email' } }, { text: 'I have sent a code to the email we have on file.' }]);
    await emailIn(h, ada.email, replyTo, 'Cancel my booking', 'Please cancel my booking.');
    const code = await until(async () => {
      await h.engine?.settle();
      const codes = h.fakes.email.sent.slice(from).flatMap((m) => (m.to.includes(ada.email) && !/^re:/i.test(m.subject) ? [/\b(\d{6})\b/.exec(`${m.subject} ${m.text ?? ''}`)?.[1] ?? ''] : []));
      return codes.find((c) => c !== '') ?? null;
    }, 30_000);
    expect(code, 'the code emailed to Ada').not.toBeNull();
    h.fakes.ai.script([{ tool: 'calendars.bookings.cancel', input: { id: theirs.id, code } }, { text: 'Your booking is cancelled.' }]);
    await emailIn(h, ada.email, replyTo, 'Re: Cancel my booking', `The code is ${code ?? ''}.`);
    const cancelled = await until(async () => {
      await h.engine?.settle();
      const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM bookings WHERE id = $1', [theirs.id]);
      return rows[0]?.status === 'cancelled' ? true : null;
    }, 30_000);
    const by = await h.pools.admin.query<{ who: string }>(`SELECT principal_kind AS who FROM activity_log WHERE sub_account_id = $1 AND action = 'calendars.bookings.cancel' ORDER BY at DESC, id DESC LIMIT 1`, [idOf('Acme')]);
    expect({ cancelled, by: by.rows[0]?.who, items: await cedarSays([]) }, "the agent cancelled Acme's booking, and Cedar's item went").toEqual({ cancelled: true, by: 'live-ai-agent', items: [] });
  }, 6 * 60_000);
});
