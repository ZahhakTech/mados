// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { asAssigned } from './attack-contacts.ts';
import {
  ADMIN,
  allDay,
  asVisitor,
  assignedOnlySeesOwn,
  book,
  calendar,
  code,
  contact,
  contacts,
  daily,
  dstDaysHold,
  email,
  entryOf,
  freshDay,
  getBooking,
  instant,
  iso,
  lastSeatOnce,
  lastSlotOnce,
  linkFor,
  liveRowsHolding,
  ok,
  otherTenantsSeeNothing,
  rentalElapsed,
  resource,
  rest,
  roomCalendar,
  said,
  slotsOn,
  unique,
  userId,
  visitor,
  type BookingOut,
  type CalendarOut,
} from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
  for (const who of ['Sam', 'Kim']) ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
}, 120_000);
afterAll(async () => {
  await h?.close();
});

const admin = () => rest(h, ADMIN);
const pool = (mode: 'one' | 'round-robin' | 'collective', who: string[], bookerPicks = false) => ({ mode, userIds: who.map((w) => userId(h, w)), bookerPicks });
const at = (date: string, time: string, zone = 'UTC') => instant(date, time, zone);
const plus = (start: string, minutes: number) => iso(Date.parse(start) + minutes * 60_000);

describe('double booking', () => {
  it('the last slot goes to exactly one of many bookers at once: staff through REST and MCP, and visitors', async () => {
    await lastSlotOnce(h);
  }, 120_000);

  it('the last seat of a class goes once, and a class never holds more seats than it has', async () => {
    await lastSeatOnce(h);
  }, 120_000);

  it('a collective Calendar and a round-robin Calendar sharing Users never book one User twice, booked at once again and again', async () => {
    const together = await calendar(h, { timeZone: 'UTC', assignment: pool('collective', ['Sam', 'Kim']) });
    const shared = await calendar(h, { timeZone: 'UTC', assignment: pool('round-robin', ['Kim', 'Sam']) });
    const people = await contacts(h, 4);
    for (let round = 0; round < 5; round++) {
      const start = at(freshDay(2), '09:00');
      const link = await linkFor(h, shared.id);
      const outcomes = await Promise.all([
        admin().call('calendars.bookings.create', { calendarId: together.id, contactId: people[0], start }),
        admin().call('calendars.bookings.create', { calendarId: shared.id, contactId: people[1], start }),
        visitor(h).call('calendars.bookings.create', { calendarId: shared.id, linkToken: link, person: { firstName: 'Rr' }, start }),
        rest(h, 'Sam').call('calendars.bookings.create', { calendarId: together.id, contactId: people[2], start }),
      ]);
      for (const who of ['Sam', 'Kim']) {
        const rows = await liveRowsHolding(h, { userIds: [userId(h, who)] }, start, plus(start, 30));
        expect(rows.length, `round ${round}: ${who} holds ${rows.length} bookings (${outcomes.map(said).join(' | ').slice(0, 400)})`).toBeLessThanOrEqual(1);
      }
      expect(outcomes.filter((o) => o.ok).length).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it('Resources "all" and "one-of" on different Calendars, and a rental of one of them, never book a Resource twice when booked at once', async () => {
    const r1 = await resource(h, 'UTC');
    const r2 = await resource(h, 'UTC');
    const both = await calendar(h, { timeZone: 'UTC', resources: { pick: 'all', resourceIds: [r1, r2] } });
    const either = await calendar(h, { timeZone: 'UTC', resources: { pick: 'one-of', resourceIds: [r1, r2] } });
    const rent = await calendar(h, { timeZone: 'UTC', preset: 'rental', rental: { perHour: { amountMicros: 1_000_000, currency: 'USD' }, perDay: null, addOns: [] }, resources: { pick: 'all', resourceIds: [r2] } });
    for (let round = 0; round < 5; round++) {
      const start = at(freshDay(3), '14:00');
      const [l1, l2] = [await linkFor(h, either.id), await linkFor(h, either.id)];
      const outcomes = await Promise.all([
        admin().call('calendars.bookings.create', { calendarId: both.id, start, person: { firstName: 'A', email: email() } }),
        visitor(h).call('calendars.bookings.create', { calendarId: either.id, start, linkToken: l1, person: { firstName: 'B' } }),
        visitor(h).call('calendars.bookings.create', { calendarId: either.id, start, linkToken: l2, person: { firstName: 'C' } }),
        rest(h, 'Sam').call('calendars.bookings.create', { calendarId: rent.id, start, end: plus(start, 60), person: { firstName: 'D', email: email() } }),
      ]);
      for (const r of [r1, r2]) {
        const rows = await liveRowsHolding(h, { resourceIds: [r] }, start, plus(start, 30));
        expect(rows.length, `round ${round}: a Resource holds ${rows.length} bookings (${outcomes.map(said).join(' | ').slice(0, 500)})`).toBeLessThanOrEqual(1);
      }
      expect(outcomes.filter((o) => o.ok).length, outcomes.map(said).join(' | ')).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it('the global lock order holds: creates, moves and visits on Calendars whose pools overlap in every order never deadlock or double book', async () => {
    const r = [await resource(h, 'UTC'), await resource(h, 'UTC'), await resource(h, 'UTC')];
    const cals: CalendarOut[] = [];
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]] as const) cals.push(await calendar(h, { timeZone: 'UTC', resources: { pick: 'all', resourceIds: [r[a], r[b]] } }));
    cals.push(await calendar(h, { timeZone: 'UTC', assignment: pool('collective', ['Kim', 'Sam']), resources: { pick: 'one-of', resourceIds: [r[2], r[0]] } }));
    const day = freshDay(4);
    const moving: BookingOut[] = [];
    for (const [i, c] of cals.entries()) moving.push(await book(admin(), { calendarId: c.id, start: at(day, `0${i}:00`), person: { firstName: 'M', email: email() } }));
    const calls: Promise<{ ok: boolean; error?: { code: string; message: string } }>[] = [];
    for (let i = 0; i < 24; i++) {
      const c = cals[i % cals.length] as CalendarOut;
      const start = at(day, `${10 + (i % 3)}:00`);
      calls.push(admin().call('calendars.bookings.create', { calendarId: c.id, start, person: { firstName: 'L', email: email() } }));
      const m = moving[i % moving.length] as BookingOut;
      calls.push(rest(h, 'Sam').call('calendars.bookings.reschedule', { id: m.id, start: at(day, `${10 + ((i + 1) % 3)}:30`) }));
      if (i % 4 === 0) calls.push(admin().call('calendars.bookings.create', { calendarId: cals[0]?.id, services: [{ calendarId: cals[0]?.id }, { calendarId: cals[1]?.id }], start: at(day, `${14 + (i % 3)}:00`), person: { firstName: 'V', email: email() } }));
    }
    const outcomes = await Promise.all(calls);
    const broken = outcomes.filter((o) => !o.ok && o.error?.code !== 'invalid_input' && o.error?.code !== 'conflict');
    expect(broken.map((o) => JSON.stringify(o.error)), 'calls failed for another reason than a taken time').toEqual([]);
    expect(h.unexpectedErrors.map((e) => `${e.tool}: ${String(e.error)}`).filter((e) => /deadlock/i.test(e))).toEqual([]);
    for (const res of r) {
      for (let hour = 0; hour < 18; hour++) {
        const start = at(day, `${String(hour).padStart(2, '0')}:00`);
        for (const half of [0, 30]) {
          const s = plus(start, half);
          const rows = await liveRowsHolding(h, { resourceIds: [res] }, s, plus(s, 30));
          expect(rows.length, `a Resource holds ${rows.length} bookings at ${s}`).toBeLessThanOrEqual(1);
        }
      }
    }
  }, 180_000);

  it('regression: moving the first occurrence of a series earlier hides it from the busy check, so the same User is booked twice then', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', assignment: pool('one', ['Kim']) });
    const first = freshDay(1);
    const series = await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(first, '17:00'), recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: first }, durationMinutes: 30 });
    const earlier = iso(Date.parse(at(first, '17:00')) - 14 * 86_400_000);
    ok(await admin().call('calendars.bookings.reschedule', { id: series.id, occurrenceDate: first, start: earlier }), 'moving the first occurrence two weeks earlier');
    const other = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: earlier });
    expect(other.ok, `Kim was booked again at ${earlier}, where the moved occurrence holds her: ${said(other)}`).toBe(false);
  }, 60_000);

  it('regression: guests do not take seats, so one booking brings 9 people into a class with 3 seats left', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', seats: 5, hours: allDay('UTC') });
    const start = at(freshDay(5), '18:00');
    for (const contactId of await contacts(h, 2)) await book(admin(), { calendarId: cal.id, contactId, start });
    const guests = Array.from({ length: 8 }, (_, i) => ({ name: `Guest ${i}`, email: email('g') }));
    const outcome = await asVisitor(h, cal.id, { start, guests });
    expect(outcome.ok, `a booking with 8 guests took ${outcome.ok ? (outcome.data as BookingOut).seats : 0} seat(s) of the 3 left`).toBe(false);
  }, 60_000);

  it('regression: a class with no User or Resource takes overlapping classes at other starts, so 4 people sit in 2 seats', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', seats: 2, durationMinutes: 60, slotIntervalMinutes: 30, hours: allDay('UTC') });
    const start = at(freshDay(5), '10:00');
    for (const contactId of await contacts(h, 2)) await book(admin(), { calendarId: cal.id, contactId, start });
    const half = plus(start, 30);
    const offered = await slotsOn(visitor(h), cal.id, start.slice(0, 10), start.slice(0, 10), { timeZone: 'UTC' });
    const outcome = await admin().call('calendars.bookings.create', { calendarId: cal.id, start: half, contactId: await contact(h), seats: 2 });
    const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT coalesce(sum(seats),0) AS n FROM bookings WHERE calendar_id = $1 AND status <> 'cancelled' AND start_at < $3 AND end_at > $2`, [cal.id, half, plus(half, 30)]);
    expect(Number(rows[0]?.n), `10:30 was ${offered.some((s) => s.start === iso(half)) ? '' : 'not '}offered and the booking answered ${said(outcome)}`).toBeLessThanOrEqual(2);
  }, 60_000);

  it('regression: a Calendar with no User or Resource ignores its own buffers, booking back to back over a 30-minute buffer', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', bufferAfterMinutes: 30, hours: allDay('UTC') });
    const start = at(freshDay(5), '12:00');
    await book(admin(), { calendarId: cal.id, contactId: await contact(h), start });
    const next = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: plus(start, 30) });
    expect(next.ok, `12:30 was booked inside 12:00's 30-minute buffer: ${said(next)}`).toBe(false);
  }, 60_000);

  it('regression: a deleted Resource is still booked by a Calendar that names it', async () => {
    const r1 = await resource(h, 'UTC');
    const cal = await calendar(h, { timeZone: 'UTC', resources: { pick: 'one-of', resourceIds: [r1] } });
    ok(await admin().call('calendars.resources.delete', { id: r1 }), 'deleting the Resource');
    const outcome = await admin().call('calendars.bookings.create', { calendarId: cal.id, start: at(freshDay(6), '09:00'), person: { firstName: 'Del', email: email() } });
    expect(outcome.ok, `the deleted Resource was booked: ${said(outcome)}`).toBe(false);
  }, 60_000);
});

describe('time zones and clock changes', () => {
  it('23- and 25-hour days offer 23 and 25 hourly starts, the gap is refused and a repeated hour means the first unless an offset says', async () => {
    await dstDaysHold(h);
  }, 60_000);

  it('a visitor in Kolkata sees a London Calendar in Kolkata time, and the booking keeps the zone it was made in', async () => {
    const { cal } = await roomCalendar(h, { hours: daily('Europe/London', '09:00', '10:00') });
    const day = freshDay(1);
    const list = await slotsOn(visitor(h), cal.id, day, day, { timeZone: 'Asia/Kolkata' });
    expect(list.map((s) => s.label)).toEqual(list.map((s) => `${s.local.time} IST`));
    expect(list.length).toBe(2);
    const first = list[0];
    if (!first) throw new Error('no slot');
    const made = ok<BookingOut>(await asVisitor(h, cal.id, { local: { date: first.local.date, time: first.local.time }, timeZone: 'Asia/Kolkata' }), 'a visitor books');
    expect(made.start).toBe(first.start);
    expect(made.timeZone).toBe('Asia/Kolkata');
  }, 60_000);

  it('a weekly series stays at 17:00 London across the March clock change', async () => {
    const { cal } = await roomCalendar(h, { durationMinutes: 45 });
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h), local: { date: '2027-03-16', time: '17:00' }, timeZone: 'Europe/London', durationMinutes: 45, recurrence: { rule: 'FREQ=WEEKLY;COUNT=4', timeZone: 'Europe/London', startsOn: '2027-03-16' } });
    expect((made.occurrences ?? []).map((o) => o.start)).toEqual(['2027-03-16T17:00:00.000Z', '2027-03-23T17:00:00.000Z', '2027-03-30T16:00:00.000Z', '2027-04-06T16:00:00.000Z']);
  }, 60_000);

  it('a rental is charged for the hours it really lasts across both clock changes', async () => {
    await rentalElapsed(h);
  }, 60_000);

  it('regression: renting for 23 hours costs more than renting for 24 hours, so a day lost to the clock change is charged above the day price', async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { preset: 'rental', rental: { perHour: { amountMicros: 20_000_000, currency: 'USD' }, perDay: { amountMicros: 100_000_000, currency: 'USD' }, addOns: [] }, hours: allDay(zone) }, zone);
    const lost = await book(admin(), { calendarId: cal.id, local: { date: '2027-03-13', time: '10:00' }, endLocal: { date: '2027-03-14', time: '10:00' }, timeZone: zone, person: { firstName: 'R', email: email() } });
    const whole = await book(admin(), { calendarId: cal.id, local: { date: '2027-03-20', time: '10:00' }, endLocal: { date: '2027-03-21', time: '10:00' }, timeZone: zone, person: { firstName: 'R', email: email() } });
    expect(lost.total?.amountMicros, `23 hours cost ${lost.total?.amountMicros} (${lost.lines.map((l) => l.name).join()}), a whole day ${whole.total?.amountMicros}`).toBeLessThanOrEqual(whole.total?.amountMicros ?? 0);
  }, 60_000);
});

describe('notice, buffers and the booking window', () => {
  it('notice and the window bind visitors only; staff and their agents book by hand inside the notice', async () => {
    const { cal } = await roomCalendar(h, { noticeMinutes: 48 * 60, windowDays: 30, hours: allDay('Europe/London') });
    const soon = iso(Math.ceil((Date.now() + 24 * 3_600_000) / 3_600_000) * 3_600_000);
    for (const [i, d] of [admin(), h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')].entries()) {
      const outcome = await d.call('calendars.bookings.create', { calendarId: cal.id, start: iso(Date.parse(soon) + i * 3_600_000), person: { firstName: 'N', email: email() } });
      expect(code(outcome), `booking a day ahead with 48 hours' notice: ${said(outcome)}`).toBe('ok');
    }
    expect(code(await asVisitor(h, cal.id, { start: soon }))).toBe('invalid_input');
    const far = at(freshDay(1), '10:00', 'Europe/London');
    expect(code(await asVisitor(h, cal.id, { start: far }))).toBe('invalid_input');
    expect(code(await admin().call('calendars.bookings.create', { calendarId: cal.id, start: far, person: { firstName: 'W', email: email() } }))).toBe('ok');
  }, 60_000);

  it('buffers on both sides bind staff and visitors, and across Calendars sharing a Resource', async () => {
    const room = await resource(h, 'UTC');
    const a = await calendar(h, { timeZone: 'UTC', slotIntervalMinutes: 15, bufferBeforeMinutes: 15, bufferAfterMinutes: 15, resources: { pick: 'all', resourceIds: [room] } });
    const b = await calendar(h, { timeZone: 'UTC', slotIntervalMinutes: 15, resources: { pick: 'all', resourceIds: [room] } });
    const start = at(freshDay(2), '10:00');
    await book(admin(), { calendarId: a.id, start, person: { firstName: 'B', email: email() } });
    expect(code(await asVisitor(h, b.id, { start: plus(start, -30) })), 'B at 09:30, ending inside the buffer before').toBe('invalid_input');
    expect(code(await admin().call('calendars.bookings.create', { calendarId: b.id, start: plus(start, 35), contactId: await contact(h) })), 'B at 10:35, inside the buffer after').toBe('invalid_input');
    expect(code(await asVisitor(h, b.id, { start: plus(start, -45) })), 'B at 09:15').toBe('ok');
    expect(code(await asVisitor(h, b.id, { start: plus(start, 45) })), 'B at 10:45').toBe('ok');
    expect(code(await asVisitor(h, a.id, { start: plus(start, 75) })), 'A at 11:15').toBe('invalid_input');
    expect(code(await admin().call('calendars.bookings.create', { calendarId: a.id, start: plus(start, 90), contactId: await contact(h) })), 'A at 11:30').toBe('ok');
  }, 60_000);

  it('regression: a visitor books a start no slot offers (10:07 on a Calendar that offers every half hour)', async () => {
    const { cal } = await roomCalendar(h);
    const day = freshDay(3);
    const offered = await slotsOn(visitor(h), cal.id, day);
    const odd = at(day, '10:07', 'Europe/London');
    expect(offered.some((s) => s.start === odd)).toBe(false);
    const outcome = await asVisitor(h, cal.id, { start: odd });
    expect(outcome.ok, `a visitor booked 10:07: ${said(outcome)}`).toBe(false);
  }, 60_000);

  it('a visitor cannot pick a User unless the Calendar lets bookers pick, nor a length the Calendar does not offer', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', assignment: pool('round-robin', ['Sam', 'Kim']) });
    const start = at(freshDay(3), '11:00');
    expect(code(await asVisitor(h, cal.id, { start, userId: userId(h, 'Kim') }))).toBe('invalid_input');
    expect(code(await asVisitor(h, cal.id, { start, durationMinutes: 600 }))).toBe('invalid_input');
  }, 60_000);
});

describe('recurring series', () => {
  it('edit one, cancel one, then move the whole series: exceptions stay and freed times are offered again', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', assignment: pool('one', ['Sam']) });
    const first = freshDay(1);
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(first, '17:00'), recurrence: { rule: 'FREQ=WEEKLY;COUNT=4', timeZone: 'UTC', startsOn: first } });
    const second = (made.occurrences ?? [])[1]?.originalDate ?? '';
    const third = (made.occurrences ?? [])[2]?.originalDate ?? '';
    ok(await admin().call('calendars.bookings.reschedule', { id: made.id, occurrenceDate: second, start: at(second, '19:00') }), 'moving one');
    ok(await admin().call('calendars.bookings.cancel', { id: made.id, occurrenceDate: third }), 'cancelling one');
    const moved = ok<BookingOut>(await admin().call('calendars.bookings.reschedule', { id: made.id, seriesStartsAt: '17:30' }), 'moving the series');
    const byDate = new Map((moved.occurrences ?? []).map((o) => [o.originalDate, o]));
    expect(byDate.get(second)?.start).toBe(at(second, '19:00'));
    expect(byDate.get(third)?.state).toBe('cancelled');
    expect(byDate.get(first)?.start).toBe(at(first, '17:30'));
    const { rows } = await h.pools.admin.query('SELECT 1 FROM bookings WHERE id = $1', [made.id]);
    expect(rows.length).toBe(1);
    expect(code(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: at(third, '17:30') }))).toBe('ok');
    expect(code(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: at(second, '19:00') }))).toBe('invalid_input');
  }, 60_000);

  it('a series of 200 occurrences is checked whole and holds every week', async () => {
    const { cal } = await roomCalendar(h, { timeZone: 'UTC', hours: allDay('UTC') }, 'UTC');
    const first = freshDay(0);
    const started = Date.now();
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(first, '06:00'), recurrence: { rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: first, count: 200 } });
    expect(made.occurrences?.length).toBe(200);
    expect(Date.now() - started).toBeLessThan(20_000);
    const last = made.occurrences?.at(-1)?.start ?? '';
    expect(code(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: last }))).toBe('invalid_input');
  }, 60_000);

  it('regression: a rule with COUNT=300 makes 200 occurrences without saying so, though count: 300 is refused', async () => {
    const { cal } = await roomCalendar(h, { timeZone: 'UTC', hours: allDay('UTC') }, 'UTC');
    const first = freshDay(0);
    const refused = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: at(first, '05:00'), recurrence: { rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: first, count: 300 } });
    expect(code(refused)).toBe('invalid_input');
    const outcome = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: at(first, '05:00'), recurrence: { rule: 'FREQ=DAILY;COUNT=300', timeZone: 'UTC', startsOn: first } });
    expect(outcome.ok ? (outcome.data as BookingOut).occurrences?.length : 'refused', `COUNT=300 answered ${said(outcome).slice(0, 120)}`).not.toBe(200);
  }, 60_000);

  it('regression: a daily rule with a huge INTERVAL fails inside instead of being refused as invalid input', async () => {
    const { cal } = await roomCalendar(h, { timeZone: 'UTC', hours: allDay('UTC') }, 'UTC');
    const first = freshDay(0);
    const outcome = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h), start: at(first, '04:00'), recurrence: { rule: 'FREQ=DAILY;INTERVAL=999999999', timeZone: 'UTC', startsOn: first } });
    expect(code(outcome), said(outcome)).not.toBe('internal');
  }, 60_000);
});

describe("one Contact's bookings", () => {
  it("regression: calendars.bookings.list naming one Contact lists another Contact's booking too", async () => {
    const cal = await calendar(h, { timeZone: 'UTC', hours: allDay('UTC') });
    const day = freshDay(3);
    const [ada, bob] = await contacts(h, 2);
    if (!ada || !bob) throw new Error('two Contacts were not made');
    const hers = await book(admin(), { calendarId: cal.id, contactId: ada, start: at(day, '09:00') }, "Ada's booking");
    await book(admin(), { calendarId: cal.id, contactId: bob, start: at(day, '10:00') }, "Bob's booking");
    const listed = await admin().call('calendars.bookings.list', { filter: 'all', from: day, to: day, calendarIds: [cal.id], contactId: ada, timeZone: 'UTC' });
    expect(listed.ok ? (listed.data as { bookings: BookingOut[] }).bookings.map((b) => b.id) : said(listed)).toEqual([hers.id]);
  }, 60_000);
});

describe("visitors' tokens", () => {
  it('page slugs are random and long, and a Calendar id reaches only its own Sub-account', async () => {
    const a = await calendar(h);
    const b = await calendar(h);
    for (const c of [a, b]) expect(c.link).toMatch(/^\/book\/c-[a-z0-9]{22,}$/);
    expect(a.link).not.toBe(b.link);
    const birchCal = ok<CalendarOut>(await rest(h, 'Birch Admin', 'Birch').call('calendars.create', { name: unique('Birch'), timeZone: 'UTC', windowDays: 1500 }), 'a Birch Calendar');
    const page = await visitor(h).call('calendars.pages.get', { link: `/book/${birchCal.link.split('/').at(-1)}` });
    expect(page.ok).toBe(true);
    ok(await rest(h, 'Birch Admin', 'Birch').call('calendars.pages.update', { calendarId: birchCal.id, published: false }), 'unpublishing');
    expect(code(await visitor(h, 'Birch').call('calendars.slots.list', { calendarId: birchCal.id, from: '2027-06-15', to: '2027-06-15' }))).toBe('not_found');
    expect(code(await visitor(h, 'Birch').call('calendars.bookings.create', { calendarId: birchCal.id, start: at(freshDay(1), '10:00'), person: { firstName: 'U' } }))).toBe('not_found');
  }, 60_000);

  it("a visitor cannot read, move, cancel or change any booking, even naming another booking's id", async () => {
    const { cal } = await roomCalendar(h);
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(freshDay(2), '10:00', 'Europe/London') });
    for (const [tool, input] of [
      ['calendars.bookings.get', { id: made.id }],
      ['calendars.bookings.reschedule', { id: made.id, start: at(freshDay(2), '12:00', 'Europe/London'), token: cal.id }],
      ['calendars.bookings.cancel', { id: made.id, token: cal.id }],
      ['calendars.bookings.update', { id: made.id, status: 'showed' }],
      ['calendars.bookings.list', {}],
    ] as const) {
      const outcome = await visitor(h).call(tool, input);
      expect(outcome.ok, `${tool}: ${said(outcome)}`).toBe(false);
    }
    expect((await getBooking(h, made.id)).status).toBe('booked');
  }, 60_000);

  it('regression: a visitor cannot book from a published booking page: the nested contacts.upsert refuses visitors', async () => {
    const { cal } = await roomCalendar(h);
    const outcome = await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, person: { firstName: 'Ada', email: email('page') }, start: at(freshDay(3), '10:00', 'Europe/London') });
    expect(code(outcome), said(outcome)).toBe('ok');
  }, 60_000);

  it("a visitor naming a Contact's id is answered as for an id that is no Contact, and nothing is booked", async () => {
    const { cal, room } = await roomCalendar(h);
    const ada = await contact(h, { firstName: 'Ada' });
    const start = at(freshDay(3), '12:00', 'Europe/London');
    const named = await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, contactId: ada, start });
    const missing = await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, contactId: '01890000-0000-7000-8000-000000000000', start });
    expect(named.ok, said(named)).toBe(false);
    expect(named.ok ? null : { code: named.error.code, message: named.error.message }).toEqual(missing.ok ? null : { code: missing.error.code, message: missing.error.message });
    expect(await liveRowsHolding(h, { resourceIds: [room] }, start, plus(start, 30))).toEqual([]);
  }, 60_000);

  it('a one-time link used twice at once books once', async () => {
    const { cal } = await roomCalendar(h);
    const linkToken = await linkFor(h, cal.id);
    const day = freshDay(3);
    const outcomes = await Promise.all(['14:00', '15:00', '16:00'].map((t) => visitor(h).call('calendars.bookings.create', { calendarId: cal.id, linkToken, person: { firstName: 'Twice' }, start: at(day, t, 'Europe/London') })));
    expect(outcomes.filter((o) => o.ok).length, outcomes.map(said).join(' | ')).toBe(1);
  }, 60_000);

  it('regression: a one-time link to an unpublished Calendar opens as available, but its slots and booking are not found', async () => {
    const { cal } = await roomCalendar(h);
    ok(await admin().call('calendars.pages.update', { calendarId: cal.id, published: false }), 'unpublishing');
    const link = ok<{ token: string; url: string }>(await admin().call('calendars.links.create', { calendarId: cal.id }), 'a one-time link');
    const page = ok<{ available: boolean }>(await visitor(h).call('calendars.pages.get', { link: link.url }), 'opening the link');
    const slots = await visitor(h).call('calendars.slots.list', { calendarId: cal.id, from: freshDay(1), to: freshDay(1), linkToken: link.token });
    expect([page.available, code(slots)], said(slots)).toEqual([true, 'ok']);
  }, 60_000);
});

describe('round robin', () => {
  it('stays fair under load: 20 bookings at once at different times split 10 and 10', async () => {
    const cal = await calendar(h, { timeZone: 'UTC', assignment: pool('round-robin', ['Sam', 'Kim']) });
    const day = freshDay(5);
    const links: string[] = [];
    for (let i = 0; i < 20; i++) links.push(await linkFor(h, cal.id));
    const outcomes = await Promise.all(links.map((linkToken, i) => visitor(h).call('calendars.bookings.create', { calendarId: cal.id, linkToken, person: { firstName: 'F' }, start: at(day, `${String(i).padStart(2, '0')}:00`) })));
    const ids = outcomes.map((o) => (o.ok ? ((o.data as BookingOut).userIds[0] ?? '') : said(o)));
    const sam = ids.filter((i) => i === userId(h, 'Sam')).length;
    const kim = ids.filter((i) => i === userId(h, 'Kim')).length;
    expect([sam, kim], ids.join(' ')).toEqual([10, 10]);
  }, 120_000);

  it('regression: a round-robin tie goes to the first User in the pool, not to the lowest id as the rule says', async () => {
    const [low, high] = [userId(h, 'Sam'), userId(h, 'Kim')].sort();
    const cal = await calendar(h, { timeZone: 'UTC', assignment: { mode: 'round-robin', userIds: [high, low], bookerPicks: false } });
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(freshDay(5), '20:00') });
    expect(made.userIds).toEqual([low]);
  }, 60_000);
});

describe('reminders', () => {
  it('a reminder due outside the send window moves to its opening, or is dropped when that is after the start', async () => {
    const zone = 'America/Los_Angeles';
    const { cal } = await roomCalendar(h, { hours: allDay(zone) }, zone);
    ok(await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 1440, channel: 'sms', body: 'Hi {{contact.firstName}}, {{booking.start}}' }, { minutesBefore: 120, channel: 'sms', body: 'Soon' }], window: { opens: '08:00', closes: '20:00' } }), 'reminders');
    const day = freshDay(2);
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h, { firstName: 'Ada' }), local: { date: day, time: '07:30' }, timeZone: zone });
    const [day1, hour2] = made.reminders;
    expect(day1?.runsAt).toBe(at(addDay(day, -1), '08:00', zone));
    expect(day1?.text).toMatch(/^Hi Ada, /);
    expect(hour2?.status).toBe('dropped');
    expect(hour2?.runsAt).toBeNull();
  }, 60_000);

  it("regression: a moved booking's new reminders lose the Contact's first name", async () => {
    const { cal } = await roomCalendar(h);
    ok(await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 60, channel: 'sms', body: 'Hi {{contact.firstName}}' }], window: null }), 'reminders');
    const day = freshDay(2);
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h, { firstName: 'Ada' }), start: at(day, '10:00', 'Europe/London') });
    expect(made.reminders[0]?.text).toBe('Hi Ada');
    const moved = ok<BookingOut>(await admin().call('calendars.bookings.reschedule', { id: made.id, start: at(day, '12:00', 'Europe/London') }), 'moving it');
    expect(moved.reminders.filter((r) => r.status === 'queued').map((r) => r.text)).toEqual(['Hi Ada']);
  }, 60_000);
});

describe('other tenants and "assigned to me only"', () => {
  it('bookings and Calendars of Acme are missing to Birch and Juniper on every booking tool and surface', async () => {
    await otherTenantsSeeNothing(h);
  }, 120_000);

  it('"assigned to me only" sees, moves and books only the Contacts assigned to the User', async () => {
    await assignedOnlySeesOwn(h, (who, fn) => asAssigned(h, who, fn));
  }, 120_000);

  it('"assigned to me only" booking a typed person whose email a hidden Contact holds never books that Contact or shows it', async () => {
    const birch = rest(h, 'Birch Admin', 'Birch');
    const room = await resource(h, 'UTC', allDay('UTC'), birch);
    const cal = ok<CalendarOut>(await birch.call('calendars.create', { name: unique('Birch'), timeZone: 'UTC', windowDays: 1500, resources: { pick: 'all', resourceIds: [room] } }), 'a Birch Calendar');
    const known = email('hidden');
    const hidden = await contact(h, { firstName: 'Hid', email: known }, 'Birch');
    ok(await birch.call('records.owner.set', { recordId: hidden, ownerId: userId(h, 'Birch Admin') }), 'assigning the Contact away from Lee');
    const outcome = await asAssigned(h, 'Lee', () => rest(h, 'Lee', 'Birch').call('calendars.bookings.create', { calendarId: cal.id, start: at(freshDay(4), '09:00'), person: { firstName: 'Typed', email: known } }));
    expect(outcome.ok && (outcome.data as BookingOut).contactId === hidden, `Lee booked the hidden Contact: ${said(outcome)}`).toBe(false);
    expect(JSON.stringify(outcome.ok ? outcome.data : outcome.error)).not.toContain(hidden);
  }, 60_000);
});

describe('undo', () => {
  it("undoing a status change after the booking was cancelled is a conflict, and the booking stays cancelled", async () => {
    const { cal } = await roomCalendar(h);
    const made = await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(freshDay(3), '10:00', 'Europe/London') });
    ok(await admin().call('calendars.bookings.update', { id: made.id, status: 'confirmed' }), 'confirming');
    const entry = await entryOf(h, 'calendars.bookings.update', made.id);
    ok(await admin().call('calendars.bookings.cancel', { id: made.id }), 'cancelling');
    const undone = await admin().call('activity-log.undo', { entryId: entry });
    expect(undone.ok && (undone.data as { conflicts: unknown[] }).conflicts.length === 0, said(undone)).toBe(false);
    expect((await getBooking(h, made.id)).status).toBe('cancelled');
  }, 60_000);

  it('regression: a Calendar with future bookings goes to the trash by undoing its creation', async () => {
    const { cal } = await roomCalendar(h);
    await book(admin(), { calendarId: cal.id, contactId: await contact(h), start: at(freshDay(3), '11:00', 'Europe/London') });
    const entry = await entryOf(h, 'calendars.create', cal.id);
    expect(code(await admin().call('activity-log.undo', { entryId: entry })), 'undoing its creation').toBe('ok');
  }, 60_000);
});

describe('replays', () => {
  it('the same operation id books once, sent twice in a row or twice at once, and with other input it is refused', async () => {
    const { cal, room } = await roomCalendar(h);
    const contactId = await contact(h);
    const start = at(freshDay(4), '10:00', 'Europe/London');
    const operationId = crypto.randomUUID();
    const first = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start }, { operationId });
    const again = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start }, { operationId });
    expect([code(first), code(again)]).toEqual(['ok', 'ok']);
    expect(again.ok ? (again.data as BookingOut).id : '').toBe(first.ok ? (first.data as BookingOut).id : 'x');
    const other = await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start: plus(start, 60) }, { operationId });
    expect(code(other)).toBe('operation_conflict');
    const op2 = crypto.randomUUID();
    const s2 = plus(start, 120);
    const both = await Promise.all([1, 2, 3].map(() => admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start: s2 }, { operationId: op2 })));
    const ids = new Set(both.filter((o) => o.ok).map((o) => (o.data as BookingOut).id));
    expect(ids.size, both.map(said).join(' | ')).toBeLessThanOrEqual(1);
    expect((await liveRowsHolding(h, { resourceIds: [room] }, start, plus(start, 180))).length).toBe(2);
  }, 60_000);
});

function addDay(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
