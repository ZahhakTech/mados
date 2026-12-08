// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';

export { OWNER, code, ok, rest };

export const ADMIN = 'Acme Admin';
export const BRAND = 'Harbor Digital';

export interface CalendarOut {
  id: string;
  link: string;
  timeZone: string;
  seats: number;
  slotIntervalMinutes: number;
  deletedAt: string | null;
}

export interface BookingOut {
  id: string;
  calendarId: string;
  contactId: string;
  status: string;
  start: string;
  end: string;
  timeZone: string;
  seats: number;
  guests: { name: string; email: string }[];
  userIds: string[];
  resourceIds: string[];
  lines: { kind: string; name: string; amount: { amountMicros: number; currency: string } }[];
  total: { amountMicros: number; currency: string } | null;
  reminders: { offsetMinutes: number; dueAt: string; runsAt: string | null; status: string; detail: string | null; text: string }[];
  occurrences?: { originalDate: string; state: string; start: string | null; end: string | null }[];
}

export interface SlotOut {
  start: string;
  end: string;
  local: { date: string; time: string; offset: string };
  label: string;
  seatsLeft: number | null;
  userIds: string[];
  resourceIds: string[];
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : JSON.stringify(outcome.error));

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const RUN = newId().slice(-6);
let counter = 0;
export const unique = (word: string) => `${word} ${RUN}-${++counter}`;
export const email = (word = 'v') => `${word}-${RUN}-${++counter}@example.com`;

const DAY = 86_400_000;
const BASE = (() => {
  const start = Math.floor(Date.now() / DAY) * DAY + 100 * DAY;
  const toMonday = (8 - new Date(start).getUTCDay()) % 7;
  return start + toMonday * DAY + Math.floor(Math.random() * 50) * 7 * DAY;
})();
let weeks = 0;
export function freshDay(weekday = 0): string {
  return new Date(BASE + (++weeks * 7 + weekday) * DAY).toISOString().slice(0, 10);
}

export function instant(date: string, time: string, timeZone: string): string {
  const wall = Date.parse(`${date}T${time}:00Z`);
  const offsetAt = (at: number) => {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    const m = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(part);
    return m?.[1] ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  };
  let guess = wall - offsetAt(wall) * 60_000;
  guess = wall - offsetAt(guess) * 60_000;
  return new Date(guess).toISOString();
}

export const iso = (at: string | number) => new Date(at).toISOString();

export const userId = (h: Harness, who: string) => h.world.user(who).id;

export function allDay(timeZone: string) {
  return { timeZone, weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })), exceptions: [] };
}

export function daily(timeZone: string, opens: string, closes: string) {
  return { timeZone, weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens, closes }] })), exceptions: [] };
}

export async function calendar(h: Harness, options: Record<string, unknown> = {}, d: Driver = rest(h, ADMIN)): Promise<CalendarOut> {
  const input = { name: unique('Cal'), timeZone: 'Europe/London', durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 1500, ...options };
  return ok<CalendarOut>(await d.call('calendars.create', input), `creating a Calendar ${JSON.stringify(options).slice(0, 200)}`);
}

export async function resource(h: Harness, timeZone = 'Europe/London', hours: unknown = allDay(timeZone), d: Driver = rest(h, ADMIN)): Promise<string> {
  return ok<{ id: string }>(await d.call('calendars.resources.create', { name: unique('Room'), timeZone, hours }), 'adding a Resource').id;
}

export async function roomCalendar(h: Harness, options: Record<string, unknown> = {}, timeZone = 'Europe/London'): Promise<{ cal: CalendarOut; room: string }> {
  const room = await resource(h, timeZone);
  const cal = await calendar(h, { timeZone, resources: { pick: 'all', resourceIds: [room] }, ...options });
  return { cal, room };
}

export async function contact(h: Harness, input: Record<string, unknown> = {}, subAccount = 'Acme', who = OWNER): Promise<string> {
  return ok<{ id: string }>(await rest(h, who, subAccount).call('contacts.create', { firstName: 'Ada', email: email('c'), ...input }), 'adding a Contact').id;
}

export async function contacts(h: Harness, n: number, subAccount = 'Acme'): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(await contact(h, {}, subAccount));
  return out;
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous(BRAND, subAccount).driver('rest');
}

export async function linkFor(h: Harness, calendarId: string, d: Driver = rest(h, ADMIN), subAccount = 'Acme'): Promise<string> {
  const contactId = await contact(h, { firstName: 'Vis' }, subAccount);
  return ok<{ token: string }>(await d.call('calendars.links.create', { calendarId, contactId }), 'a one-time link').token;
}

export async function asVisitor(h: Harness, calendarId: string, input: Record<string, unknown>, subAccount = 'Acme'): Promise<Outcome> {
  const linkToken = await linkFor(h, calendarId, rest(h, subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount), subAccount);
  return visitor(h, subAccount).call('calendars.bookings.create', { calendarId, linkToken, person: { firstName: 'Vee' }, ...input });
}

export async function book(d: Driver, input: Record<string, unknown>, what = 'booking'): Promise<BookingOut> {
  return ok<BookingOut>(await d.call('calendars.bookings.create', input), what);
}

export async function slotsOn(d: Driver, calendarId: string, from: string, to = from, extra: Record<string, unknown> = {}): Promise<SlotOut[]> {
  return ok<{ slots: SlotOut[] }>(await d.call('calendars.slots.list', { calendarId, from, to, ...extra }), `listing slots ${from}..${to}`).slots;
}

export async function getBooking(h: Harness, id: string, d: Driver = rest(h, ADMIN)): Promise<BookingOut> {
  return ok<BookingOut>(await d.call('calendars.bookings.get', { id }), `reading booking ${id}`);
}

export async function liveRowsHolding(h: Harness, who: { userIds?: string[]; resourceIds?: string[]; calendarId?: string }, start: string, end: string): Promise<{ id: string; seats: number; user_ids: string[]; resource_ids: string[] }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; seats: number; user_ids: string[]; resource_ids: string[] }>(
    `SELECT id, seats, user_ids, resource_ids FROM bookings
     WHERE status <> 'cancelled' AND (status <> 'held' OR hold_expires_at > now())
       AND (user_ids && $1::uuid[] OR resource_ids && $2::uuid[] OR calendar_id = $5::uuid)
       AND start_at < $4 AND end_at > $3`,
    [who.userIds ?? [], who.resourceIds ?? [], start, end, who.calendarId ?? null],
  );
  return rows;
}

export async function entryOf(h: Harness, action: string, objectId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, objectId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${objectId}`);
  return id;
}

export async function lastSlotOnce(h: Harness, rounds = 3, askers = 8): Promise<void> {
  const { cal, room } = await roomCalendar(h);
  const people = await contacts(h, askers);
  for (let round = 0; round < rounds; round++) {
    const day = freshDay(1);
    const start = instant(day, '10:00', 'Europe/London');
    const drivers: Driver[] = [rest(h, 'Sam'), h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp'), visitor(h), visitor(h)];
    const links: (string | null)[] = [];
    for (let i = 0; i < people.length; i++) links.push(i % drivers.length >= 2 ? await linkFor(h, cal.id) : null);
    const outcomes = await Promise.all(
      people.map((contactId, i) => {
        const d = drivers[i % drivers.length] as Driver;
        const link = links[i];
        const who = link ? { linkToken: link, person: { firstName: 'Vee' } } : { contactId };
        return d.call('calendars.bookings.create', { calendarId: cal.id, start, ...who });
      }),
    );
    const won = outcomes.filter((o) => o.ok).length;
    const refused = outcomes.filter((o) => !o.ok && o.error.code === 'invalid_input').length;
    must(won === 1, `round ${round}: ${won} of ${askers} bookers got the last slot (${outcomes.map(said).join(' | ').slice(0, 600)})`);
    must(refused === askers - 1, `round ${round}: the losers were not all told the time is taken: ${outcomes.filter((o) => !o.ok).map(said).join(' | ')}`);
    const rows = await liveRowsHolding(h, { resourceIds: [room] }, start, iso(Date.parse(start) + 30 * 60_000));
    must(rows.length === 1, `round ${round}: the Resource holds ${rows.length} live bookings at once`);
  }
}

export async function lastSeatOnce(h: Harness, capacity = 5, taken = 4, askers = 8): Promise<void> {
  const cal = await calendar(h, { seats: capacity, assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false }, timeZone: 'UTC', hours: allDay('UTC') });
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
  const day = freshDay(2);
  const start = instant(day, '11:00', 'UTC');
  for (const contactId of await contacts(h, taken)) await book(rest(h, ADMIN), { calendarId: cal.id, contactId, start }, 'filling a seat');
  const asks: Record<string, unknown>[] = [];
  for (let i = 0; i < askers; i++) asks.push(i % 2 ? { linkToken: await linkFor(h, cal.id), person: { firstName: 'Seat' } } : { contactId: await contact(h) });
  const outcomes = await Promise.all(asks.map((who, i) => (i % 2 ? visitor(h) : rest(h, 'Sam')).call('calendars.bookings.create', { calendarId: cal.id, start, ...who })));
  const won = outcomes.filter((o) => o.ok).length;
  const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT coalesce(sum(seats), 0) AS n FROM bookings WHERE calendar_id = $1 AND status <> 'cancelled' AND start_at = $2`, [cal.id, start]);
  const seats = Number(rows[0]?.n ?? 0);
  must(seats <= capacity, `${seats} seats are booked in a class of ${capacity}`);
  must(won === capacity - taken, `${won} askers got a seat where ${capacity - taken} was left: ${outcomes.map(said).join(' | ').slice(0, 500)}`);
}

export async function otherTenantsSeeNothing(h: Harness): Promise<void> {
  const { cal } = await roomCalendar(h);
  const contactId = await contact(h);
  const start = instant(freshDay(3), '10:00', 'Europe/London');
  const made = await book(rest(h, ADMIN), { calendarId: cal.id, contactId, start });
  const later = instant(freshDay(3), '12:00', 'Europe/London');
  for (const [who, sub] of [['Birch Admin', 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
    for (const surface of ['rest', 'mcp'] as const) {
      const d = surface === 'rest' ? rest(h, who, sub) : h.assistant(who, { subAccount: sub }).driver('mcp');
      const tries: [string, Record<string, unknown>][] = [
        ['calendars.bookings.get', { id: made.id }],
        ['calendars.bookings.reschedule', { id: made.id, start: later }],
        ['calendars.bookings.cancel', { id: made.id }],
        ['calendars.bookings.update', { id: made.id, status: 'showed' }],
        ['calendars.get', { id: cal.id }],
        ['calendars.slots.list', { calendarId: cal.id, from: '2027-06-15', to: '2027-06-15' }],
        ['calendars.bookings.create', { calendarId: cal.id, start: later, person: { firstName: 'Eve' } }],
      ];
      for (const [tool, input] of tries) {
        const outcome = await d.call(tool, input);
        must(!outcome.ok && (outcome.error.code === 'not_found' || outcome.error.code === 'approval_required'), `${who} in ${sub} through ${surface}: ${tool} answered ${said(outcome)}`);
      }
      const listed = ok<{ bookings: { id: string }[] }>(await d.call('calendars.bookings.list', { filter: 'all' }), 'listing bookings');
      must(!listed.bookings.some((b) => b.id === made.id), `${who} lists Acme's booking`);
    }
  }
  const still = await getBooking(h, made.id);
  must(still.status === 'booked' && still.start === made.start, `the booking changed: ${JSON.stringify(still).slice(0, 200)}`);
}

export async function assignedOnlySeesOwn(h: Harness, asAssigned: <T>(who: string, fn: () => Promise<T>) => Promise<T>): Promise<void> {
  const birch = rest(h, 'Birch Admin', 'Birch');
  const room = await resource(h, 'UTC', allDay('UTC'), birch);
  const cal = ok<CalendarOut>(await birch.call('calendars.create', { name: unique('Birch cal'), timeZone: 'UTC', durationMinutes: 30, slotIntervalMinutes: 30, windowDays: 1500, resources: { pick: 'all', resourceIds: [room] } }), 'creating a Birch Calendar');
  const mine = await contact(h, {}, 'Birch');
  const theirs = await contact(h, {}, 'Birch');
  ok(await birch.call('records.owner.set', { recordId: mine, ownerId: userId(h, 'Lee') }), 'assigning a Contact to Lee');
  ok(await birch.call('records.owner.set', { recordId: theirs, ownerId: userId(h, 'Birch Admin') }), "assigning a Contact to Birch's Admin");
  const day = freshDay(4);
  const a = await book(birch, { calendarId: cal.id, contactId: mine, start: instant(day, '10:00', 'UTC') });
  const b = await book(birch, { calendarId: cal.id, contactId: theirs, start: instant(day, '11:00', 'UTC') });
  await asAssigned('Lee', async () => {
    const lee = rest(h, 'Lee', 'Birch');
    must(code(await lee.call('calendars.bookings.get', { id: a.id })) === 'ok', 'Lee cannot read the booking of his own Contact');
    for (const [tool, input] of [
      ['calendars.bookings.get', { id: b.id }],
      ['calendars.bookings.reschedule', { id: b.id, start: instant(day, '14:00', 'UTC') }],
      ['calendars.bookings.cancel', { id: b.id }],
      ['calendars.bookings.update', { id: b.id, status: 'showed' }],
    ] as const) {
      const outcome = await lee.call(tool, input);
      must(!outcome.ok && outcome.error.code === 'not_found', `Lee: ${tool} on another's booking answered ${said(outcome)}`);
    }
    const listed = ok<{ bookings: { id: string }[] }>(await lee.call('calendars.bookings.list', { filter: 'all', from: day, to: day, timeZone: 'UTC' }), 'Lee lists bookings');
    must(listed.bookings.some((x) => x.id === a.id), "Lee's list misses his own Contact's booking");
    must(!listed.bookings.some((x) => x.id === b.id), "Lee's list shows another User's Contact's booking");
    const made = await lee.call('calendars.bookings.create', { calendarId: cal.id, contactId: theirs, start: instant(day, '15:00', 'UTC') });
    must(!made.ok && made.error.code === 'not_found', `Lee books a Contact he may not see: ${said(made)}`);
  });
  const still = await getBooking(h, b.id, birch);
  must(still.status === 'booked' && still.start === b.start, 'the other booking changed');
}

export async function dstDaysHold(h: Harness): Promise<void> {
  const zone = 'America/New_York';
  const { cal } = await roomCalendar(h, { durationMinutes: 60, slotIntervalMinutes: 60, hours: allDay(zone) }, zone);
  const staff = rest(h, ADMIN);
  const spring = await slotsOn(staff, cal.id, '2027-03-14', '2027-03-14', { timeZone: zone });
  must(spring.length === 23, `the 23-hour day offers ${spring.length} starts: ${spring.map((s) => s.label).join(', ')}`);
  must(!spring.some((s) => s.local.time === '02:00'), 'the spring day offers 02:00, which does not exist');
  const fall = await slotsOn(staff, cal.id, '2027-11-07', '2027-11-07', { timeZone: zone });
  must(fall.length === 25, `the 25-hour day offers ${fall.length} starts: ${fall.map((s) => s.label).join(', ')}`);
  const ones = fall.filter((s) => s.local.time === '01:00').map((s) => s.local.offset).sort();
  must(JSON.stringify(ones) === JSON.stringify(['-04:00', '-05:00']), `01:00 on the fall day is offered with offsets ${JSON.stringify(ones)}`);
  const person = { firstName: 'Tz', email: email('tz') };
  const gap = await staff.call('calendars.bookings.create', { calendarId: cal.id, local: { date: '2027-03-14', time: '02:30' }, timeZone: zone, person });
  must(!gap.ok && gap.error.code === 'invalid_input' && JSON.stringify(gap.error).includes('local.time'), `02:30 in the gap answered ${said(gap)}`);
  const first = await book(staff, { calendarId: cal.id, local: { date: '2027-11-07', time: '01:30' }, timeZone: zone, person, durationMinutes: 30 });
  must(first.start === '2027-11-07T05:30:00.000Z', `01:30 alone booked ${first.start}, not the first 01:30 (EDT)`);
  const second = await book(staff, { calendarId: cal.id, local: { date: '2027-11-07', time: '01:30', offset: '-05:00' }, timeZone: zone, person: { firstName: 'Tz2', email: email('tz') }, durationMinutes: 30 });
  must(second.start === '2027-11-07T06:30:00.000Z', `01:30 at -05:00 booked ${second.start}, not the second 01:30 (EST)`);
  const wrong = await staff.call('calendars.bookings.create', { calendarId: cal.id, local: { date: '2027-11-08', time: '01:30', offset: '-04:00' }, timeZone: zone, person: { firstName: 'Tz3' } });
  must(!wrong.ok && wrong.error.code === 'invalid_input', `an offset the time never has answered ${said(wrong)}`);
}

export async function rentalElapsed(h: Harness): Promise<void> {
  const zone = 'America/New_York';
  const per = { amountMicros: 10_000_000, currency: 'USD' };
  const { cal } = await roomCalendar(h, { preset: 'rental', rental: { perHour: per, perDay: null, addOns: [] }, hours: allDay(zone) }, zone);
  const d = rest(h, ADMIN);
  const spring = await book(d, { calendarId: cal.id, local: { date: '2027-03-13', time: '22:00' }, endLocal: { date: '2027-03-14', time: '06:00' }, timeZone: zone, person: { firstName: 'Ren', email: email('rent') } });
  const fall = await book(d, { calendarId: cal.id, local: { date: '2027-11-06', time: '22:00' }, endLocal: { date: '2027-11-07', time: '06:00' }, timeZone: zone, person: { firstName: 'Ren', email: email('rent') } });
  must(spring.total?.amountMicros === 70_000_000, `the spring rental costs ${JSON.stringify(spring.total)} (${JSON.stringify(spring.lines)}), not 7 hours`);
  must(fall.total?.amountMicros === 90_000_000, `the fall rental costs ${JSON.stringify(fall.total)} (${JSON.stringify(fall.lines)}), not 9 hours`);
}
