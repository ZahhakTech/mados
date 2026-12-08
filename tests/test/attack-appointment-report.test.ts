// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { ADMIN, book, calendar, freshDay, resource, unique } from './attack-calendars.ts';
import { OWNER, asRole, bootRecords, code, ok, rest, type RoleSpec } from './attack-records.ts';
import { download } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const DAY = 86_400_000;
const admin = () => rest(h, ADMIN);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

interface Result {
  total: { value: number | null };
  rows: { key: Record<string, string>; value: number | null }[];
}

async function chair(minutes = 30): Promise<string> {
  const room = await resource(h, 'UTC');
  return (await calendar(h, { name: unique('Bayside Dental chair'), timeZone: 'UTC', durationMinutes: minutes, resources: { pick: 'all', resourceIds: [room] } })).id;
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email: `${firstName}.${lastName}.${unique('m').replace(/\W/g, '')}@example.com`.toLowerCase(), ...extra }), `adding ${firstName}`).id;
}

function bookings(d: Driver, calendarId: string, period: { from: string; to: string }, extra: Record<string, unknown> = {}): Promise<Result> {
  return d.call('metrics.query', { metric: 'calendars.bookings', period, timeZone: 'UTC', filter: { field: 'calendarId', op: 'is', value: calendarId }, ...extra }).then((o) => ok<Result>(o, `the appointment figures ${JSON.stringify(extra)}`));
}

async function settled(read: () => Promise<Result>, done: (r: Result) => boolean): Promise<Result> {
  let last = await read();
  for (let i = 0; i < 60 && !done(last); i++) {
    await sleep(250);
    last = await read();
  }
  return last;
}

async function listed(d: Driver, calendarId: string, from: string, to: string, extra: Record<string, unknown> = {}): Promise<{ id: string; contactId: string }[]> {
  const out: { id: string; contactId: string }[] = [];
  let cursor: string | null = null;
  do {
    const page: { bookings: { id: string; contactId: string }[]; cursor: string | null } = ok(
      await d.call('calendars.bookings.list', { filter: 'all', from, to, timeZone: 'UTC', calendarIds: [calendarId], sort: '-start', limit: 50, ...extra, ...(cursor ? { cursor } : {}) }),
      'the appointments table',
    );
    out.push(...page.bookings);
    cursor = page.cursor;
  } while (cursor !== null);
  return out;
}

async function exported(d: Driver, calendarId: string, from: string, to: string, extra: Record<string, unknown> = {}): Promise<{ count: number; text: string }> {
  const out = ok<{ fileId: string | null; count: number }>(await d.call('calendars.bookings.export', { filter: 'all', from, to, timeZone: 'UTC', calendarIds: [calendarId], ...extra }), 'exporting the appointments');
  return { count: out.count, text: out.fileId ? await download(h, d, out.fileId) : '' };
}

const utcDays = (date: string, days = 1) => ({ from: `${date}T00:00:00.000Z`, to: `${addDays(date, days)}T00:00:00.000Z` });

function allRights(modules: string[]): Record<string, readonly (typeof ROLE_ACTIONS)[number][]> {
  return Object.fromEntries(modules.map((m) => [m, ROLE_ACTIONS]));
}

describe('Appointment report: who may read it', () => {
  it('a Role without Calendars view, or without Reporting view, is refused the figures; without Calendars, the table and export too', async () => {
    const cal = await chair();
    const noCalendars: RoleSpec = { rights: allRights(['contacts', 'reporting']) };
    await asRole(h, 'Kim', noCalendars, async () => {
      const kim = rest(h, 'Kim');
      const day = freshDay();
      expect({
        figures: code(await kim.call('metrics.query', { metric: 'calendars.bookings', period: utcDays(day), timeZone: 'UTC' })),
        breakdown: code(await kim.call('metrics.query', { metric: 'calendars.bookings', period: utcDays(day), timeZone: 'UTC', breakdowns: ['weekday'] })),
        reschedules: code(await kim.call('metrics.query', { metric: 'calendars.reschedules', period: utcDays(day), timeZone: 'UTC' })),
        table: code(await kim.call('calendars.bookings.list', { filter: 'all', from: day, to: day, calendarIds: [cal] })),
        exported: code(await kim.call('calendars.bookings.export', { filter: 'all', from: day, to: day, calendarIds: [cal] })),
      }).toEqual({ figures: 'forbidden', breakdown: 'forbidden', reschedules: 'forbidden', table: 'forbidden', exported: 'forbidden' });
    });
    const noReporting: RoleSpec = { rights: allRights(['contacts', 'calendars']) };
    await asRole(h, 'Kim', noReporting, async () => {
      const kim = rest(h, 'Kim');
      const day = freshDay();
      expect({
        figures: code(await kim.call('metrics.query', { metric: 'calendars.bookings', period: utcDays(day), timeZone: 'UTC' })),
        rate: code(await kim.call('metrics.query', { metric: 'calendars.show-rate', period: utcDays(day), timeZone: 'UTC' })),
      }).toEqual({ figures: 'forbidden', rate: 'forbidden' });
    });
  }, 120_000);

  it('"assigned to me only" sees only appointments of its own Contacts in the tiles, every chart, the table and the export', async () => {
    const cal = await chair();
    const day = freshDay();
    const kimId = h.world.user('Kim').id;
    const mine = [await person('Rosa', 'Delgado', { ownerId: kimId }), await person('Priya', 'Shah', { ownerId: kimId })];
    const theirs = [await person('Marcus', 'Bell'), await person('Owen', 'Hart'), await person('Hana', 'Mori')];
    const made: string[] = [];
    for (const [i, c] of [...mine, ...theirs].entries()) made.push((await book(admin(), { calendarId: cal, contactId: c, start: `${day}T${String(9 + i).padStart(2, '0')}:00:00Z` }, 'booking')).id);
    ok(await admin().call('calendars.bookings.update', { id: made[0] ?? '', status: 'showed' }), 'Rosa showed');
    ok(await admin().call('calendars.bookings.update', { id: made[2] ?? '', status: 'showed' }), 'Marcus showed');
    const showedOf = (r: Result) => r.rows.find((x) => x.key['status'] === 'showed')?.value ?? 0;
    const all = await settled(() => bookings(rest(h, OWNER), cal, utcDays(day), { dateBy: 'appointment', breakdowns: ['status'] }), (r) => r.total.value === 5 && showedOf(r) === 2);
    expect({ total: all.total.value, showed: showedOf(all) }, 'guard: the Owner counts all five, two of them showed').toEqual({ total: 5, showed: 2 });
    const spec: RoleSpec = { rights: allRights(['contacts', 'calendars', 'reporting']), onlyAssigned: true };
    await asRole(h, 'Kim', spec, async () => {
      const kim = rest(h, 'Kim');
      const period = utcDays(day);
      const tiles = await bookings(kim, cal, period, { dateBy: 'appointment' });
      const showRate = ok<Result>(await kim.call('metrics.query', { metric: 'calendars.show-rate', period, timeZone: 'UTC', dateBy: 'appointment', filter: { field: 'calendarId', op: 'is', value: cal } }), 'show rate');
      const sums: Record<string, number> = {};
      for (const breakdown of ['status', 'calendarId', 'source', 'weekday']) {
        const r = await bookings(kim, cal, period, { dateBy: 'appointment', breakdowns: [breakdown] });
        sums[breakdown] = r.rows.reduce((n, row) => n + (row.value ?? 0), 0);
      }
      const table = await listed(kim, cal, day, day);
      const file = await exported(kim, cal, day, day);
      const named = theirs.filter((c) => file.text.includes(c));
      expect({
        tiles: tiles.total.value,
        showed: (await bookings(kim, cal, period, { dateBy: 'appointment', breakdowns: ['status'] })).rows.find((r) => r.key['status'] === 'showed')?.value ?? 0,
        showRate: showRate.total.value,
        sums,
        table: table.map((b) => b.contactId).sort(),
        exported: file.count,
        othersInFile: named.length,
      }).toEqual({ tiles: 2, showed: 1, showRate: 1, sums: { status: 2, calendarId: 2, source: 2, weekday: 2 }, table: [...mine].sort(), exported: 2, othersInFile: 0 });
    });
  }, 180_000);

  it('a Role that hides the Contact email sees no email in the table or the export, and cannot search the table by it', async () => {
    const cal = await chair();
    const day = freshDay();
    const email = `rosa.delgado.${unique('x').replace(/\W/g, '')}@baysidedental.example`.toLowerCase();
    const rosa = await person('Rosa', 'Delgado', { email });
    await book(admin(), { calendarId: cal, contactId: rosa, start: `${day}T10:00:00Z` }, "Rosa's appointment");
    const spec: RoleSpec = { rights: allRights(['contacts', 'calendars', 'reporting']), hiddenFields: ['email'] };
    await asRole(h, 'Kim', spec, async () => {
      const kim = rest(h, 'Kim');
      const listedOut = ok<{ bookings: unknown[] }>(await kim.call('calendars.bookings.list', { filter: 'all', from: day, to: day, calendarIds: [cal] }), 'the table');
      const file = await exported(kim, cal, day, day);
      const searched = await kim.call('calendars.bookings.list', { filter: 'all', from: day, to: day, calendarIds: [cal], search: email.split('@')[0] ?? '' });
      expect({
        rows: listedOut.bookings.length,
        inTable: JSON.stringify(listedOut).includes(email),
        inFile: file.text.includes(email),
        foundBySearch: searched.ok ? (searched.data as { bookings: unknown[] }).bookings.length : 0,
      }).toEqual({ rows: 1, inTable: false, inFile: false, foundBySearch: 0 });
    });
  }, 120_000);
});

describe('Appointment report: figures and table agree', () => {
  it('by appointment date, the Appointments tile counts what the table lists and the export holds, for one day', async () => {
    const cal = await chair();
    const day = freshDay(1);
    const people = [await person('Rosa', 'Delgado'), await person('Marcus', 'Bell'), await person('Priya', 'Shah'), await person('Tomás', 'Ruiz')];
    const a = await book(admin(), { calendarId: cal, contactId: people[0], start: `${day}T09:00:00Z` }, 'one');
    await book(admin(), { calendarId: cal, contactId: people[1], start: `${day}T10:00:00Z` }, 'two');
    const c = await book(admin(), { calendarId: cal, contactId: people[2], start: `${addDays(day, 2)}T10:00:00Z` }, 'moved in');
    ok(await admin().call('calendars.bookings.reschedule', { id: c.id, start: `${day}T15:00:00Z` }), 'moved into the day');
    ok(await admin().call('calendars.bookings.cancel', { id: a.id }), 'one cancelled');
    await book(admin(), { calendarId: cal, contactId: people[3], start: `${addDays(day, 1)}T09:00:00Z` }, 'the next day');
    const figure = await settled(() => bookings(rest(h, OWNER), cal, utcDays(day), { dateBy: 'appointment' }), (r) => r.total.value === 3);
    const table = await listed(rest(h, OWNER), cal, day, day, { dateBy: 'appointment' });
    const file = await exported(rest(h, OWNER), cal, day, day, { dateBy: 'appointment' });
    expect({ figure: figure.total.value, table: table.length, exported: file.count }).toEqual({ figure: 3, table: 3, exported: 3 });
  }, 120_000);

  it('by date added, the figures count what the table lists for today', async () => {
    const cal = await chair();
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    await book(admin(), { calendarId: cal, contactId: rosa, start: `${freshDay(1)}T09:00:00Z` }, 'one');
    await book(admin(), { calendarId: cal, contactId: marcus, start: `${freshDay(3)}T11:00:00Z` }, 'two');
    const { rows } = await h.pools.admin.query<{ today: string }>("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS today");
    const today = rows[0]?.today ?? '';
    const figure = await settled(() => bookings(rest(h, OWNER), cal, utcDays(today), { dateBy: 'booked' }), (r) => r.total.value === 2);
    const table = await listed(rest(h, OWNER), cal, today, today, { dateBy: 'booked' });
    const file = await exported(rest(h, OWNER), cal, today, today, { dateBy: 'booked' });
    expect({ figure: figure.total.value, table: table.length, exported: file.count }).toEqual({ figure: 2, table: 2, exported: 2 });
  }, 120_000);
});

describe('Appointment report: busiest weekdays', () => {
  it("counts each appointment on its weekday in the period's zone: Monday 03:00 UTC is Sunday in Los Angeles and Monday in Tokyo", async () => {
    const cal = await chair();
    const monday = freshDay(0);
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    await book(admin(), { calendarId: cal, contactId: rosa, start: `${monday}T03:00:00Z` }, 'early Monday UTC');
    await book(admin(), { calendarId: cal, contactId: marcus, start: `${addDays(monday, -1)}T20:00:00Z` }, 'Sunday evening UTC');
    const period = { from: `${addDays(monday, -3)}T00:00:00.000Z`, to: `${addDays(monday, 3)}T00:00:00.000Z` };
    await settled(() => bookings(rest(h, OWNER), cal, period, { dateBy: 'appointment' }), (r) => r.total.value === 2);
    const byDay = async (timeZone: string) => {
      const r = await bookings(rest(h, OWNER), cal, period, { dateBy: 'appointment', breakdowns: ['weekday'], timeZone });
      return Object.fromEntries(r.rows.filter((x) => (x.value ?? 0) > 0).map((x) => [x.key['weekday'] ?? '?', x.value]));
    };
    expect({ utc: await byDay('UTC'), losAngeles: await byDay('America/Los_Angeles'), tokyo: await byDay('Asia/Tokyo') }).toEqual({
      utc: { '1': 1, '7': 1 },
      losAngeles: { '7': 2 },
      tokyo: { '1': 2 },
    });
  }, 120_000);

  it('by date added, the weekday is the day it was booked in the period\'s zone, a day apart at the two ends of the clock', async () => {
    const cal = await chair();
    const rosa = await person('Rosa', 'Delgado');
    await book(admin(), { calendarId: cal, contactId: rosa, start: `${freshDay(2)}T10:00:00Z` }, 'booked now');
    const now = Date.now();
    const period = { from: new Date(now - 3 * DAY).toISOString(), to: new Date(now + 3 * DAY).toISOString() };
    await settled(() => bookings(rest(h, OWNER), cal, period, { dateBy: 'booked' }), (r) => r.total.value === 1);
    const { rows } = await h.pools.admin.query<{ at: Date }>('SELECT created_at AS at FROM bookings WHERE contact_id = $1', [rosa]);
    const at = rows[0]?.at.getTime() ?? now;
    const weekdayIn = (zone: string) => {
      const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' }).format(new Date(at));
      return String(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(name) + 1);
    };
    const byDay = async (timeZone: string) => {
      const r = await bookings(rest(h, OWNER), cal, period, { dateBy: 'booked', breakdowns: ['weekday'], timeZone });
      return r.rows.filter((x) => (x.value ?? 0) > 0).map((x) => x.key['weekday']);
    };
    expect({ east: await byDay('Pacific/Kiritimati'), west: await byDay('Pacific/Pago_Pago') }).toEqual({ east: [weekdayIn('Pacific/Kiritimati')], west: [weekdayIn('Pacific/Pago_Pago')] });
  }, 120_000);
});

it('keeps an undecided Calendar distinct from zero attendance and replaces a corrected decision once', async () => {
  const calendarId = await chair();
  const day = freshDay();
  const period = utcDays(day);
  const staff = admin();
  const ada = await person('Ada', 'Lovelace');
  const mara = await person('Mara', 'Chen');
  const lee = await person('Lee', 'Ames');
  const first = await book(staff, { calendarId, contactId: ada, start: `${day}T09:00:00Z` }, 'the first visit');
  const second = await book(staff, { calendarId, contactId: mara, start: `${day}T11:00:00Z` }, 'the second visit');
  const cancelled = await book(staff, { calendarId, contactId: lee, start: `${day}T13:00:00Z` }, 'a visit later cancelled');
  ok(await staff.call('calendars.bookings.cancel', { id: cancelled.id }), 'cancel the third visit');
  const visible = await settled(() => bookings(staff, calendarId, period, { dateBy: 'appointment', breakdowns: ['status'] }), result =>
    result.total.value === 3 && result.rows.some(row => row.key['status'] === 'cancelled' && row.value === 1));
  expect(visible.total.value).toBe(3);
  expect(visible.rows.find(row => row.key['status'] === 'cancelled')?.value).toBe(1);
  const rate = async (metric: string) => ok<Result>(await staff.call('metrics.query', {
    metric, period, timeZone: 'UTC', dateBy: 'appointment', filter: { field: 'calendarId', op: 'is', value: calendarId },
  }), metric).total.value;
  const rates = () => Promise.all([rate('calendars.show-rate'), rate('calendars.no-show-rate')]);
  expect(await rates()).toEqual([null, null]);
  for (const visit of [first, second]) ok(await staff.call('calendars.bookings.update', { id: visit.id, status: 'no-show' }), 'mark a missed visit');
  await expect.poll(rates, { timeout: 15_000 }).toEqual([0, 1]);
  ok(await staff.call('calendars.bookings.update', { id: first.id, status: 'showed' }), 'correct the first visit');
  await expect.poll(rates, { timeout: 15_000 }).toEqual([0.5, 0.5]);
  ok(await staff.call('calendars.bookings.update', { id: second.id, status: 'showed' }), 'correct the second visit');
  await expect.poll(rates, { timeout: 15_000 }).toEqual([1, 0]);
}, 120_000);
