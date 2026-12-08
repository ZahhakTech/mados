// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import {
  ADMIN, allDay, book, calendar, contact, freshDay, getBooking, instant, iso, linkFor, liveRowsHolding, ok, rest, roomCalendar, said, slotsOn, unique, userId, visitor, type BookingOut,
} from './attack-calendars.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  for (const who of ['Sam', 'Kim']) ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = () => rest(h, ADMIN);
const at = (date: string, time: string, zone = 'UTC') => instant(date, time, zone);
const plus = (start: string, minutes: number) => iso(Date.parse(start) + minutes * 60_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const rosa = (extra: Record<string, unknown> = {}, subAccount = 'Acme') => contact(h, { firstName: 'Rosa', lastName: 'Delgado', ...extra }, subAccount);
const FILE = 'calendars-top-tier.ts';
const check = <T = void>(name: string, given: Record<string, string> = {}) => attackCheck<T>(FILE, name, { h, expect: acceptanceExpect, given });

async function withRole<T>(who: string, spec: { rights: Record<string, readonly string[]>; hiddenFields?: readonly string[] }, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant('Owner of Harbor', null);
  const roleId = (await h.roles.create(owner, { name: unique('Front desk'), ...spec })).id;
  if (!roleId) throw new Error('the Role has no id');
  await h.roles.assign(owner, userId(h, who), { roleId });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant('Owner of Harbor', null), userId(h, who), { builtIn: 'user' });
  }
}

async function paid(given: Record<string, string>): Promise<{ cal: { id: string }; paymentAccountId: string }> {
  const out = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', given);
  return { cal: { id: out.calendarId }, paymentAccountId: out.paymentAccountId };
}

async function payCall(checkoutId: string): Promise<Outcome> {
  const { tool, card } = await check<{ tool: string; card: unknown }>('checkout-call');
  return visitor(h).call(tool, { id: checkoutId, card });
}

const deliver = async (paymentAccountId: string, event: unknown) => check('deliver', { paymentAccountId, event: JSON.stringify(event) });
const marcus = (extra: Record<string, unknown> = {}, subAccount = 'Acme') => contact(h, { firstName: 'Marcus', lastName: 'Bell', ...extra }, subAccount);

async function tokenOf(id: string, d: Driver = admin()): Promise<string> {
  const out = ok<{ selfService: { token: string } | null }>(await d.call('calendars.bookings.get', { id }), 'reading the booking');
  if (!out.selfService) throw new Error(`booking ${id} has no self-service token`);
  return out.selfService.token;
}

describe('double booking at once', () => {
  it('one User booked at the same time from two Sub-accounts at once is booked once', async () => {
    const who = 'Admin of Harbor';
    const cals: { id: string; d: Driver; sub: string }[] = [];
    for (const sub of ['Acme', 'Birch']) {
      const d = rest(h, `${sub} Admin`, sub);
      ok(await d.call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `${who}'s hours in ${sub}`);
      const cal = ok<{ id: string }>(await d.call('calendars.create', { name: unique('Bayside Dental implants'), timeZone: 'UTC', durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 1500, hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, who)], bookerPicks: false } }), `a Calendar in ${sub}`);
      cals.push({ id: cal.id, d, sub });
    }
    const people = { Acme: await rosa(), Birch: await rosa({}, 'Birch') } as Record<string, string>;
    for (let round = 0; round < 5; round++) {
      const start = at(freshDay(1), '09:00');
      const outcomes = await Promise.all(cals.flatMap((c) => [0, 1].map(() => c.d.call('calendars.bookings.create', { calendarId: c.id, contactId: people[c.sub], start }))));
      const rows = await liveRowsHolding(h, { userIds: [userId(h, who)] }, start, plus(start, 30));
      expect({ held: rows.length, won: outcomes.filter((o) => o.ok).length }, `round ${round}: ${outcomes.map(said).join(' | ').slice(0, 600)}`).toEqual({ held: 1, won: 1 });
    }
  }, 180_000);

  it('a move racing a new booking for the same time leaves the Resource holding one booking', async () => {
    const { cal, room } = await roomCalendar(h, { name: unique('Bayside Dental chair') });
    for (let round = 0; round < 6; round++) {
      const day = freshDay(2);
      const moving = await book(admin(), { calendarId: cal.id, contactId: await rosa(), start: at(day, '09:00', 'Europe/London') });
      const target = at(day, '10:00', 'Europe/London');
      const link = await linkFor(h, cal.id);
      const [moved, created, visited] = await Promise.all([
        rest(h, 'Sam').call('calendars.bookings.reschedule', { id: moving.id, start: target }),
        admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await marcus(), start: target }),
        visitor(h).call('calendars.bookings.create', { calendarId: cal.id, linkToken: link, person: { firstName: 'Elena' }, start: target }),
      ]);
      const rows = await liveRowsHolding(h, { resourceIds: [room] }, target, plus(target, 30));
      expect({ held: rows.length, won: [moved, created, visited].filter((o) => o.ok).length }, `round ${round}: ${[moved, created, visited].map(said).join(' | ').slice(0, 600)}`).toEqual({ held: 1, won: 1 });
    }
  }, 180_000);

  it("a visitor's self-service move racing staff moving another booking to the same time leaves one booking there, and racing staff moving the same booking leaves it at one of the two times", async () => {
    const { cal, room } = await roomCalendar(h, { name: unique('Bayside Dental hygiene') });
    for (let round = 0; round < 4; round++) {
      const day = freshDay(3);
      const mine = await book(admin(), { calendarId: cal.id, contactId: await rosa(), start: at(day, '09:00', 'Europe/London') });
      const theirs = await book(admin(), { calendarId: cal.id, contactId: await marcus(), start: at(day, '11:00', 'Europe/London') });
      const token = await tokenOf(mine.id);
      const target = at(day, '10:00', 'Europe/London');
      const [self, staff] = await Promise.all([
        visitor(h).call('calendars.bookings.reschedule', { id: mine.id, token, start: target }),
        admin().call('calendars.bookings.reschedule', { id: theirs.id, start: target }),
      ]);
      const rows = await liveRowsHolding(h, { resourceIds: [room] }, target, plus(target, 30));
      expect({ held: rows.length, won: [self, staff].filter((o) => o.ok).length }, `round ${round}: ${said(self)} | ${said(staff)}`).toEqual({ held: 1, won: 1 });
      const [a, b] = [at(day, '13:00', 'Europe/London'), at(day, '14:00', 'Europe/London')];
      const subject = self.ok ? theirs : mine;
      const both = await Promise.all([
        visitor(h).call('calendars.bookings.reschedule', { id: subject.id, token: await tokenOf(subject.id), start: a }),
        admin().call('calendars.bookings.reschedule', { id: subject.id, start: b }),
      ]);
      const after = await getBooking(h, subject.id);
      const held = [...(await liveRowsHolding(h, { resourceIds: [room] }, a, plus(a, 30))), ...(await liveRowsHolding(h, { resourceIds: [room] }, b, plus(b, 30)))].filter((r) => r.id === subject.id);
      expect({ at: [a, b].includes(after.start), rows: held.length }, `round ${round}: ${both.map(said).join(' | ').slice(0, 500)}`).toEqual({ at: true, rows: 1 });
    }
  }, 240_000);

  it('a move into a class with one seat left, racing two new bookings, never fills more seats than the class has', async () => {
    const cal = await calendar(h, { name: unique('Bayside Dental kids club'), seats: 3, timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } });
    for (let round = 0; round < 4; round++) {
      const day = freshDay(4);
      const full = at(day, '15:00');
      for (let i = 0; i < 2; i++) await book(admin(), { calendarId: cal.id, contactId: await marcus(), start: full });
      const moving = await book(admin(), { calendarId: cal.id, contactId: await rosa(), start: at(day, '13:00') });
      const outcomes = await Promise.all([
        admin().call('calendars.bookings.reschedule', { id: moving.id, start: full }),
        admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await marcus(), start: full }),
        rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, contactId: await marcus(), start: full }),
      ]);
      const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT coalesce(sum(seats), 0) AS n FROM bookings WHERE calendar_id = $1 AND status <> 'cancelled' AND start_at = $2`, [cal.id, full]);
      expect({ seats: Number(rows[0]?.n ?? 0), won: outcomes.filter((o) => o.ok).length }, `round ${round}: ${outcomes.map(said).join(' | ').slice(0, 500)}`).toEqual({ seats: 3, won: 1 });
    }
  }, 180_000);
});

describe('time zones and clock changes', () => {
  it("Europe's 23-hour and 25-hour days offer 23 and 25 hourly starts in London, the repeated 01:00 twice", async () => {
    const zone = 'Europe/London';
    const { cal } = await roomCalendar(h, { durationMinutes: 60, slotIntervalMinutes: 60, hours: allDay(zone) }, zone);
    const spring = await slotsOn(admin(), cal.id, '2027-03-28', '2027-03-28', { timeZone: zone });
    const autumn = await slotsOn(admin(), cal.id, '2027-10-31', '2027-10-31', { timeZone: zone });
    expect({
      spring: spring.length,
      springHasOne: spring.some((s) => s.local.time === '01:00'),
      autumn: autumn.length,
      ones: autumn.filter((s) => s.local.time === '01:00').map((s) => s.local.offset).sort(),
    }).toEqual({ spring: 23, springHasOne: false, autumn: 25, ones: ['+00:00', '+01:00'] });
  }, 60_000);

  it('while the US has changed its clocks and Europe has not, a New York 09:00 shows as 13:00 to a London booker, and as 14:00 once both have', async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { durationMinutes: 60, slotIntervalMinutes: 60, hours: { timeZone: zone, weekly: (['mon', 'tue', 'wed', 'thu', 'fri'] as const).map((day) => ({ day, windows: [{ opens: '09:00', closes: '10:00' }] })), exceptions: [] } }, zone);
    const out = await slotsOn(visitor(h), cal.id, '2027-03-17', '2027-03-17', { timeZone: 'Europe/London' });
    const later = await slotsOn(visitor(h), cal.id, '2027-03-31', '2027-03-31', { timeZone: 'Europe/London' });
    expect({ outOfStep: out.map((s) => s.local.time), inStep: later.map((s) => s.local.time), instant: out[0]?.start }).toEqual({ outOfStep: ['13:00'], inStep: ['14:00'], instant: '2027-03-17T13:00:00.000Z' });
  }, 60_000);

  it('a weekly series at 09:00 New York stays at 09:00 local through the November clock change', async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { durationMinutes: 30, hours: allDay(zone) }, zone);
    const made = await book(admin(), { calendarId: cal.id, contactId: await rosa(), local: { date: '2027-10-26', time: '09:00' }, timeZone: zone, recurrence: { rule: 'FREQ=WEEKLY;COUNT=4', timeZone: zone, startsOn: '2027-10-26' } });
    expect((made.occurrences ?? []).map((o) => o.start)).toEqual(['2027-10-26T13:00:00.000Z', '2027-11-02T13:00:00.000Z', '2027-11-09T14:00:00.000Z', '2027-11-16T14:00:00.000Z']);
  }, 60_000);

  it('a move to a local time in the gap is refused, staff or visitor, and a move to the repeated hour means the first unless an offset says', async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { durationMinutes: 30, hours: allDay(zone) }, zone);
    const b = await book(admin(), { calendarId: cal.id, contactId: await rosa(), local: { date: '2027-03-10', time: '09:00' }, timeZone: zone });
    const gapStaff = await admin().call('calendars.bookings.reschedule', { id: b.id, local: { date: '2027-03-14', time: '02:30' }, timeZone: zone });
    const gapVisitor = await visitor(h).call('calendars.bookings.reschedule', { id: b.id, token: await tokenOf(b.id), local: { date: '2027-03-14', time: '02:30' }, timeZone: zone });
    const first = ok<BookingOut>(await admin().call('calendars.bookings.reschedule', { id: b.id, local: { date: '2027-11-07', time: '01:30' }, timeZone: zone }), 'moving to 01:30 on the autumn day');
    const firstStart = first.start;
    const second = ok<BookingOut>(await admin().call('calendars.bookings.reschedule', { id: b.id, local: { date: '2027-11-07', time: '01:30', offset: '-05:00' }, timeZone: zone }), 'moving to the second 01:30');
    expect({ gapStaff: codeOf(gapStaff), gapVisitor: codeOf(gapVisitor), firstStart, second: second.start }, `${said(gapStaff)} | ${said(gapVisitor)}`).toEqual({
      gapStaff: 'invalid_input', gapVisitor: 'invalid_input', firstStart: '2027-11-07T05:30:00.000Z', second: '2027-11-07T06:30:00.000Z',
    });
  }, 60_000);
});

describe("visitors' tokens", () => {
  it("one booking's self-service token reads, moves and cancels no other booking, and nothing changes", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental fillings') });
    const day = freshDay(1);
    const a = await book(admin(), { calendarId: cal.id, contactId: await rosa(), start: at(day, '09:00', 'Europe/London') });
    const b = await book(admin(), { calendarId: cal.id, contactId: await marcus(), start: at(day, '10:00', 'Europe/London') });
    const token = await tokenOf(a.id);
    const v = visitor(h);
    const answers = {
      get: codeOf(await v.call('calendars.bookings.manage-get', { id: b.id, token })),
      move: codeOf(await v.call('calendars.bookings.reschedule', { id: b.id, token, start: at(day, '14:00', 'Europe/London') })),
      cancel: codeOf(await v.call('calendars.bookings.cancel', { id: b.id, token })),
      noToken: codeOf(await v.call('calendars.bookings.cancel', { id: b.id })),
    };
    const after = await getBooking(h, b.id);
    const passed = Object.entries(answers).filter(([, c]) => c === 'ok');
    expect({ passed, status: after.status, start: after.start }, JSON.stringify(answers)).toEqual({ passed: [], status: 'booked', start: b.start });
  }, 60_000);

  it("a Birch booking's self-service token reads, moves and cancels no Acme booking", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental crowns') });
    const a = await book(admin(), { calendarId: cal.id, contactId: await rosa(), start: at(freshDay(1), '11:00', 'Europe/London') });
    const birch = rest(h, 'Birch Admin', 'Birch');
    const room = ok<{ id: string }>(await birch.call('calendars.resources.create', { name: unique('Birch chair'), timeZone: 'UTC', hours: allDay('UTC') }), 'a Birch Resource');
    const birchCal = ok<{ id: string }>(await birch.call('calendars.create', { name: unique('Birch cleaning'), timeZone: 'UTC', durationMinutes: 30, slotIntervalMinutes: 30, windowDays: 1500, resources: { pick: 'all', resourceIds: [room.id] } }), 'a Birch Calendar');
    const theirs = await book(birch, { calendarId: birchCal.id, contactId: await marcus({}, 'Birch'), start: at(freshDay(1), '11:00') });
    const token = await tokenOf(theirs.id, birch);
    const answers: string[] = [];
    for (const v of [visitor(h), visitor(h, 'Birch')]) {
      answers.push(codeOf(await v.call('calendars.bookings.manage-get', { id: a.id, token })));
      answers.push(codeOf(await v.call('calendars.bookings.reschedule', { id: a.id, token, start: plus(a.start, 120) })));
      answers.push(codeOf(await v.call('calendars.bookings.cancel', { id: a.id, token })));
    }
    const after = await getBooking(h, a.id);
    expect({ passed: answers.filter((c) => c === 'ok').length, status: after.status, start: after.start }, JSON.stringify(answers)).toEqual({ passed: 0, status: 'booked', start: a.start });
  }, 60_000);

  it("Birch's group pages and menu cannot name an Acme Calendar, and a one-time link books only its own Calendar", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental whitening') });
    const { cal: other } = await roomCalendar(h, { name: unique('Bayside Dental x-ray') });
    const link = await linkFor(h, cal.id);
    const birch = rest(h, 'Birch Admin', 'Birch');
    const birchRoom = ok<{ id: string }>(await birch.call('calendars.resources.create', { name: unique('Birch room'), timeZone: 'UTC', hours: allDay('UTC') }), 'a Birch Resource');
    const birchCal = ok<{ id: string }>(await birch.call('calendars.create', { name: unique('Birch exam'), timeZone: 'UTC', durationMinutes: 30, slotIntervalMinutes: 30, windowDays: 1500, resources: { pick: 'all', resourceIds: [birchRoom.id] } }), 'a Birch Calendar');
    const birchLink = await linkFor(h, birchCal.id, birch, 'Birch');
    const start = at(freshDay(2), '09:00', 'Europe/London');
    const answers = {
      birchGroup: codeOf(await birch.call('calendars.groups.create', { name: unique('Birch borrowed'), calendarIds: [cal.id] })),
      birchMenu: codeOf(await birch.call('calendars.menus.update', { categories: [{ name: 'Borrowed', services: [{ calendarId: cal.id, price: { amountMicros: 50_000_000, currency: 'USD' }, addOns: [] }] }] })),
      linkOnOther: codeOf(await visitor(h).call('calendars.bookings.create', { calendarId: other.id, linkToken: link, person: { firstName: 'Elena' }, start })),
      birchLinkOnAcme: codeOf(await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, linkToken: birchLink, person: { firstName: 'Elena' }, start })),
    };
    const rows = [...(await liveRowsHolding(h, { calendarId: cal.id }, start, plus(start, 30))), ...(await liveRowsHolding(h, { calendarId: other.id }, start, plus(start, 30)))];
    expect({ passed: Object.entries(answers).filter(([, c]) => c === 'ok').map(([k]) => k), booked: rows.length }, JSON.stringify(answers)).toEqual({ passed: [], booked: 0 });
  }, 60_000);
});

describe('Role rights on every Calendars read and write', () => {
  async function setup() {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental exam') });
    const contactId = await rosa({ email: `rosa.delgado.${Date.now()}@example.com`, phone: `+1202555${String(Math.floor(1000 + Math.random() * 8999))}` });
    const day = freshDay(5);
    const b = await book(admin(), { calendarId: cal.id, contactId, start: at(day, '09:00', 'Europe/London') });
    return { cal, contactId, day, b };
  }

  it('with no Calendars rights, every read and write is refused and nothing changes', async () => {
    const { cal, contactId, day, b } = await setup();
    const answers = await withRole('Sam', { rights: { contacts: ['view', 'create', 'edit'] } }, async () => {
      const sam = rest(h, 'Sam');
      const calls: [string, Record<string, unknown>][] = [
        ['calendars.list', {}], ['calendars.get', { id: cal.id }], ['calendars.bookings.list', { filter: 'all' }], ['calendars.bookings.get', { id: b.id }], ['calendars.bookings.export', {}],
        ['calendars.slots.list', { calendarId: cal.id, from: day, to: day }],
        ['calendars.bookings.create', { calendarId: cal.id, contactId, start: at(day, '11:00', 'Europe/London') }],
        ['calendars.bookings.reschedule', { id: b.id, start: at(day, '12:00', 'Europe/London') }], ['calendars.bookings.update', { id: b.id, status: 'showed' }], ['calendars.bookings.cancel', { id: b.id }],
      ];
      const out: Record<string, string> = {};
      for (const [tool, input] of calls) out[tool] = codeOf(await sam.call(tool, input));
      return out;
    });
    const after = await getBooking(h, b.id);
    const notRefused = Object.entries(answers).filter(([, c]) => c !== 'forbidden' && c !== 'not_found');
    expect({ notRefused, status: after.status, start: after.start }).toEqual({ notRefused: [], status: 'booked', start: b.start });
  }, 120_000);

  it('with view only, reads answer and every booking write is refused', async () => {
    const { cal, contactId, day, b } = await setup();
    const answers = await withRole('Sam', { rights: { contacts: ['view'], calendars: ['view'] } }, async () => {
      const sam = rest(h, 'Sam');
      return {
        get: codeOf(await sam.call('calendars.bookings.get', { id: b.id })),
        list: codeOf(await sam.call('calendars.bookings.list', { filter: 'all' })),
        create: codeOf(await sam.call('calendars.bookings.create', { calendarId: cal.id, contactId, start: at(day, '11:00', 'Europe/London') })),
        move: codeOf(await sam.call('calendars.bookings.reschedule', { id: b.id, start: at(day, '12:00', 'Europe/London') })),
        status: codeOf(await sam.call('calendars.bookings.update', { id: b.id, status: 'showed' })),
        cancel: codeOf(await sam.call('calendars.bookings.cancel', { id: b.id })),
        settings: codeOf(await sam.call('calendars.update', { id: cal.id, name: 'Renamed by Sam' })),
      };
    });
    expect(answers).toEqual({ get: 'ok', list: 'ok', create: 'forbidden', move: 'forbidden', status: 'forbidden', cancel: 'forbidden', settings: 'forbidden' });
  }, 120_000);

  it("a Role hiding Contacts' email and phone sees neither in any booking read or export", async () => {
    const { b, contactId } = await setup();
    const c = ok<{ email: string; phone: string }>(await admin().call('contacts.get', { id: contactId }), 'reading Rosa');
    const seen = await withRole('Sam', { rights: { contacts: ['view'], calendars: ['view', 'export'] }, hiddenFields: ['email', 'phone'] }, async () => {
      const sam = rest(h, 'Sam');
      const outs = [
        await sam.call('calendars.bookings.get', { id: b.id }),
        await sam.call('calendars.bookings.list', { filter: 'all', contactId }),
        await sam.call('calendars.bookings.export', {}),
      ];
      return outs.map((o) => JSON.stringify(o));
    });
    const leaks = seen.filter((s) => s.includes(c.email) || s.includes(c.phone));
    expect(leaks.map((s) => s.slice(0, 300))).toEqual([]);
  }, 120_000);

  it("a Role hiding Contacts' email, booking a typed person by an email a Contact holds, is never told which Contact holds it", async () => {
    const { cal, contactId, day } = await setup();
    const c = ok<{ email: string }>(await admin().call('contacts.get', { id: contactId }), 'reading Rosa');
    const out = await withRole('Sam', { rights: { contacts: ['view', 'create', 'edit'], calendars: ['view', 'create', 'edit'] }, hiddenFields: ['email'] }, async () =>
      rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, person: { firstName: 'Rosa', email: c.email }, start: at(day, '15:00', 'Europe/London') }),
    );
    expect(out.ok && (out.data as BookingOut).contactId === contactId, `booking as Sam: ${said(out)}`).toBe(false);
  }, 120_000);
});

describe('payments at booking', () => {
  async function hold(calendarId: string, start: string, firstName: string): Promise<BookingOut & { checkout: { id: string } | null }> {
    return ok(await visitor(h).call('calendars.bookings.create', { calendarId, start, person: { firstName, lastName: 'Bell', email: `${firstName.toLowerCase()}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com` } }), `${firstName} holds a time`);
  }
  async function charge(checkoutId: string) {
    const before = h.fakes.payments.sent.length;
    ok(await payCall(checkoutId), 'paying the checkout');
    const c = h.fakes.payments.sent[before];
    if (!c) throw new Error('no charge captured');
    return { type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId } };
  }
  async function until(id: string, test: (b: BookingOut & { payment: { status: string; paymentIds: string[] } }) => boolean, ms = 20_000) {
    const end = Date.now() + ms;
    for (;;) {
      const b = (await getBooking(h, id)) as BookingOut & { payment: { status: string; paymentIds: string[] } };
      if (test(b) || Date.now() > end) return b;
      await sleep(250);
    }
  }

  it('two late payments for one expired slot made at once book one booking and refund the other in full, once', async () => {
    ok(await admin().call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('Europe/London') }), "Kim's hours");
    const { cal, paymentAccountId } = await paid({ name: unique('Bayside Dental deep clean'), holdSeconds: '2' });
    const start = at(freshDay(1), '14:00', 'Europe/London');
    const a = await hold(cal.id, start, 'Rosa');
    await sleep(2_500);
    const b = await hold(cal.id, start, 'Marcus');
    await sleep(2_500);
    const refunds = h.fakes.payments.refunds.length;
    const payments = await Promise.all([a, b].map((x) => payCall(x.checkout?.id ?? '')));
    for (const o of payments) if (!o.ok) throw new Error(`paying: ${said(o)}`);
    void paymentAccountId;
    const [ra, rb] = [await until(a.id, (x) => x.status === 'booked' || x.payment.status === 'refunded'), await until(b.id, (x) => x.status === 'booked' || x.payment.status === 'refunded')];
    for (let i = 0; i < 60 && h.fakes.payments.refunds.length === refunds; i++) {
      await h.engine?.settle();
      await sleep(250);
    }
    await sleep(1_000);
    const booked = [ra, rb].filter((x) => x.status === 'booked').length;
    const refunded = [ra, rb].filter((x) => x.payment.status === 'refunded').length;
    const rows = await liveRowsHolding(h, { calendarId: cal.id }, start, plus(start, 60));
    expect({ booked, refunded, refundsOut: h.fakes.payments.refunds.length - refunds, held: rows.length }, `${ra.status}/${ra.payment.status} ${rb.status}/${rb.payment.status}`).toEqual({ booked: 1, refunded: 1, refundsOut: 1, held: 1 });
  }, 120_000);

  it('a checkout paid twice at once charges once and the booking holds one payment', async () => {
    ok(await admin().call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('Europe/London') }), "Kim's hours");
    const { cal, paymentAccountId } = await paid({ name: unique('Bayside Dental veneers') });
    const held = await hold(cal.id, at(freshDay(2), '14:00', 'Europe/London'), 'Rosa');
    const before = h.fakes.payments.sent.length;
    const both = await Promise.all([0, 1].map(() => payCall(held.checkout?.id ?? '')));
    const charges = h.fakes.payments.sent.slice(before);
    for (const c of charges) await deliver(paymentAccountId, { type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId: held.checkout?.id ?? '' } });
    const after = await until(held.id, (x) => x.status === 'booked');
    await sleep(1_000);
    const final = (await getBooking(h, held.id)) as BookingOut & { payment: { paymentIds: string[] } };
    expect({ charges: charges.length, status: after.status, payments: final.payment.paymentIds.length }, both.map(said).join(' | ')).toEqual({ charges: 1, status: 'booked', payments: 1 });
  }, 120_000);

  it('a paid booking cancelled by two staff at once is refunded once', async () => {
    ok(await admin().call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('Europe/London') }), "Kim's hours");
    const { cal, paymentAccountId } = await paid({ name: unique('Bayside Dental braces consult'), refundFullHoursBefore: '48' });
    const held = await hold(cal.id, at(freshDay(3), '14:00', 'Europe/London'), 'Rosa');
    await deliver(paymentAccountId, await charge(held.checkout?.id ?? ''));
    await until(held.id, (x) => x.status === 'booked');
    const refunds = h.fakes.payments.refunds.length;
    const both = await Promise.all([admin().call('calendars.bookings.cancel', { id: held.id }), rest(h, 'Sam').call('calendars.bookings.cancel', { id: held.id })]);
    const after = await until(held.id, (x) => x.payment.status === 'refunded');
    await sleep(1_500);
    expect({ refunds: h.fakes.payments.refunds.length - refunds, status: after.status, payment: after.payment.status }, both.map(said).join(' | ')).toEqual({ refunds: 1, status: 'cancelled', payment: 'refunded' });
  }, 120_000);
});

