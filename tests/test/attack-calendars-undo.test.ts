// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, BRAND, OWNER, allDay, code, daily, freshDay, instant, must, ok, rest, said, userId, entryOf as loggedEntry, type BookingOut } from './attack-calendars.ts';
import { fund } from './attack-email.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 4 * 60_000;
const MIN = 60_000;
const TAG = newId().slice(-5).toLowerCase();
const admin = (): Driver => rest(h, ADMIN);
const visitorOn = (): Driver => h.anonymous(BRAND, 'Acme').driver('rest');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (at: number | string) => new Date(at).toISOString();
const at = (day: string, time: string) => `${day}T${time}:00.000Z`;
const plus = (when: string, minutes: number) => iso(Date.parse(when) + minutes * MIN);
const saidOf = (o: Outcome) => (o.ok ? '' : `${o.error.message} ${JSON.stringify(o.error)}`);
const entryOf = (o: Outcome, what: string): string => {
  const id = o.ok ? o.operation?.entryId : undefined;
  if (!id) throw new Error(`${what} answered no Activity log entry: ${said(o)}`);
  return id;
};
const undo = (entryId: string, d: Driver = admin()) => d.call('activity-log.undo', { entryId });

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Daniel', 'Park'],
  ['Amara', 'Osei'],
  ['Felix', 'Brandt'],
  ['Nora', 'Lindqvist'],
];
let met = 0;

interface Patient {
  id: string;
  first: string;
  email: string;
}

async function patient(): Promise<Patient> {
  const n = met++;
  const [first, last] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${first}.${last}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: first, lastName: last, email }), `adding ${first} ${last}`);
  return { id: made.id, first, email };
}

async function chair(name: string, options: Record<string, unknown> = {}, reminder = true): Promise<string> {
  const room = ok<{ id: string }>(await admin().call('calendars.resources.create', { name: `${name} room`, timeZone: 'UTC', hours: allDay('UTC') }), 'adding a treatment room').id;
  const cal = ok<{ id: string }>(
    await admin().call('calendars.create', {
      name,
      timeZone: 'UTC',
      durationMinutes: 60,
      slotIntervalMinutes: 60,
      noticeMinutes: 0,
      windowDays: 1500,
      hours: allDay('UTC'),
      resources: { pick: 'all', resourceIds: [room] },
      ...options,
    }),
    `adding the Calendar ${name}`,
  ).id;
  if (reminder) ok(await admin().call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'See you tomorrow at Bayside Dental.' }], window: null }), 'setting a reminder');
  return cal;
}

async function bookFor(calendarId: string, who: Patient, start: string, extra: Record<string, unknown> = {}): Promise<Full> {
  return ok<Full>(await admin().call('calendars.bookings.create', { calendarId, contactId: who.id, start, ...extra }), `booking ${who.first} at ${start}`);
}

interface Reminder {
  offsetMinutes: number;
  dueAt: string;
  status: string;
}

interface Occ {
  originalDate: string;
  state: string;
  start: string;
  end: string;
  status: string;
}

interface Full extends Omit<BookingOut, 'reminders' | 'occurrences'> {
  reminders: Reminder[];
  occurrences: Occ[];
  payment: { status: string; paymentIds: string[] };
  selfService: { token: string } | null;
  visit?: BookingOut[];
  checkout?: { id: string } | null;
}

const get = async (id: string): Promise<Full> => ok<Full>(await admin().call('calendars.bookings.get', { id }), `reading booking ${id}`);
const queued = (b: Full) => b.reminders.filter((r) => r.status === 'queued').map((r) => r.dueAt);

async function settle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await sleep(400);
  }
}

const recipients = (m: EmailMessage) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase());
const wording = (m: EmailMessage) => `${m.subject}\n${m.text ?? ''}\n${m.html ?? ''}`;
const mailsTo = (mark: number, to: string) => h.fakes.email.sent.slice(mark).filter((m) => recipients(m).includes(to.toLowerCase()));
const mailMark = () => h.fakes.email.sent.length;

async function seq(): Promise<string> {
  const { rows } = await h.pools.admin.query<{ seq: string }>('SELECT coalesce(max(seq), 0)::text AS seq FROM outbox_events');
  return rows[0]?.seq ?? '0';
}

async function eventsSince(mark: string, ids: readonly string[]): Promise<Record<string, number>> {
  const { rows } = await h.pools.admin.query<{ event_type: string; n: number }>(
    "SELECT event_type, count(*)::int AS n FROM outbox_events WHERE seq > $1::bigint AND record_id::text = ANY($2::text[]) AND event_type LIKE 'calendars.booking.%' AND event_type <> 'calendars.booking.saved' GROUP BY event_type ORDER BY event_type",
    [mark, ids],
  );
  return Object.fromEntries(rows.map((r) => [r.event_type, r.n]));
}

async function stateOf(ids: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ s: string }>(
    `SELECT concat_ws(' | ', b.id, b.status, b.start_at, b.end_at, b.series_end_at, b.recurrence::text, b.exceptions::text, b.reminders::text, b.hold_expires_at, r.version) AS s
       FROM bookings b JOIN records r ON r.id = b.id WHERE b.id = ANY($1::uuid[]) ORDER BY b.id`,
    [ids],
  );
  return rows.map((r) => r.s);
}

const money = () => ({ refunds: h.fakes.payments.refunds.length, charges: h.fakes.payments.sent.length });

async function asRole<T>(spec: { rights: Record<string, readonly string[]>; onlyAssigned?: boolean }, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  const roleId = (await h.roles.create(owner, { name: `Front desk ${TAG} ${newId().slice(-4)}`, ...spec })).id;
  if (!roleId) throw new Error('the Role has no id');
  await h.roles.assign(owner, userId(h, 'Sam'), { roleId });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), userId(h, 'Sam'), { builtIn: 'user' });
  }
}

describe('1. one booking: a move and a cancel undone', () => {
  it('a move undone a while later (its notice sent, the engine run) puts the booking back at its old time with its reminder queued again, frees the time it left, raises one rescheduled event and tells the Contact once', async () => {
    const cal = await chair('Bayside Dental check-up');
    const rosa = await patient();
    const day = freshDay(0);
    const b = await bookFor(cal, rosa, at(day, '10:00'));
    const moved = await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '14:00') });
    const entry = entryOf(moved, 'the move');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const after = await get(b.id);
    const marcus = await patient();
    const freed = await admin().call('calendars.bookings.create', { calendarId: cal, contactId: marcus.id, start: at(day, '14:00') });
    const kept = await admin().call('calendars.bookings.create', { calendarId: cal, contactId: marcus.id, start: at(day, '10:00') });
    expect(
      {
        undo: code(out),
        conflicts: out.ok ? (out.data as { conflicts: unknown[] }).conflicts : null,
        start: after.start,
        status: after.status,
        reminders: queued(after),
        events: await eventsSince(mark, [b.id]),
        toRosa: mailsTo(mail, rosa.email).length,
        freed: code(freed),
        oldTimeHeld: code(kept),
      },
      said(out),
    ).toEqual({
      undo: 'ok',
      conflicts: [],
      start: at(day, '10:00'),
      status: 'booked',
      reminders: [plus(at(day, '10:00'), -1440)],
      events: { 'calendars.booking.rescheduled': 1 },
      toRosa: 1,
      freed: 'ok',
      oldTimeHeld: 'invalid_input',
    });
  }, LONG);

  it('a move undone once another patient took its old time is refused naming that time, and changes nothing (row, version, events, mail); once the time is free again the same entry undoes', async () => {
    const cal = await chair('Bayside Dental filling');
    const rosa = await patient();
    const marcus = await patient();
    const day = freshDay(1);
    const b = await bookFor(cal, rosa, at(day, '10:00'));
    const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '14:00') }), 'the move');
    const taker = await bookFor(cal, marcus, at(day, '10:00'));
    await settle();
    const before = await stateOf([b.id, taker.id]);
    const mark = await seq();
    const mail = mailMark();
    const refused = await undo(entry);
    await settle();
    const seen = {
      refused: code(refused),
      namesTime: saidOf(refused).includes(spokenDay(at(day, '10:00'))),
      unchanged: (await stateOf([b.id, taker.id])).join('\n') === before.join('\n'),
      events: await eventsSince(mark, [b.id, taker.id]),
      mails: mailsTo(mail, rosa.email).length + mailsTo(mail, marcus.email).length,
      later: '',
      start: '',
    };
    ok(await admin().call('calendars.bookings.cancel', { id: taker.id }), "cancelling Marcus's filling");
    const later = await undo(entry);
    seen.later = code(later);
    seen.start = (await get(b.id)).start;
    expect(seen, `${said(refused)} | ${said(later)}`).toEqual({ refused: 'invalid_input', namesTime: true, unchanged: true, events: {}, mails: 0, later: 'ok', start: at(day, '10:00') });
  }, LONG);

  it("a move undone after the booking's status changed, or after a second move, is the platform's stale rule: refused as edited since, nothing changed", async () => {
    const cal = await chair('Bayside Dental crown fitting');
    const day = freshDay(2);
    const rosa = await patient();
    const a = await bookFor(cal, rosa, at(day, '09:00'));
    const first = entryOf(await admin().call('calendars.bookings.reschedule', { id: a.id, start: at(day, '11:00') }), 'the first move');
    ok(await admin().call('calendars.bookings.update', { id: a.id, status: 'confirmed' }), 'confirming it');
    const beforeA = await stateOf([a.id]);
    const byStatus = await undo(first);
    const marcus = await patient();
    const b = await bookFor(cal, marcus, at(day, '15:00'));
    const firstB = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '16:00') }), "Marcus's first move");
    ok(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '17:00') }), "Marcus's second move");
    const beforeB = await stateOf([b.id]);
    const byMove = await undo(firstB);
    expect(
      {
        byStatus: code(byStatus),
        statusStale: saidOf(byStatus).includes('edited since'),
        aUnchanged: (await stateOf([a.id])).join() === beforeA.join(),
        byMove: code(byMove),
        moveStale: saidOf(byMove).includes('edited since'),
        bUnchanged: (await stateOf([b.id])).join() === beforeB.join(),
      },
      `${said(byStatus)} | ${said(byMove)}`,
    ).toEqual({ byStatus: 'invalid_input', statusStale: true, aUnchanged: true, byMove: 'invalid_input', moveStale: true, bUnchanged: true });
  }, LONG);

  it("a cancel undone books it again at its old time: its reminder queued again, one status-changed event, the Calendar's confirmation sent to the Contact once, the time held again, no money", async () => {
    const cal = await chair('Bayside Dental hygiene visit');
    const rosa = await patient();
    const day = freshDay(3);
    const b = await bookFor(cal, rosa, at(day, '10:00'));
    await settle();
    const confirmation = mailsTo(0, rosa.email).map((m) => m.subject);
    const cancelled = await admin().call('calendars.bookings.cancel', { id: b.id, reason: 'Rosa is unwell.' });
    const entry = entryOf(cancelled, 'the cancel');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const cash = money();
    const out = await undo(entry);
    await settle();
    const after = await get(b.id);
    const marcus = await patient();
    const taken = await admin().call('calendars.bookings.create', { calendarId: cal, contactId: marcus.id, start: at(day, '10:00') });
    const toRosa = mailsTo(mail, rosa.email);
    expect(
      {
        undo: code(out),
        status: after.status,
        start: after.start,
        reminders: queued(after),
        events: await eventsSince(mark, [b.id]),
        toRosa: toRosa.length,
        sameSubject: toRosa.length === 1 && confirmation.includes(toRosa[0]?.subject ?? '?'),
        oldTimeHeld: code(taken),
        money: money(),
      },
      `${said(out)} | first: ${confirmation.join(' // ')} | now: ${toRosa.map(wording).join(' // ').slice(0, 400)}`,
    ).toEqual({
      undo: 'ok',
      status: 'booked',
      start: at(day, '10:00'),
      reminders: [plus(at(day, '10:00'), -1440)],
      events: { 'calendars.booking.status-changed': 1 },
      toRosa: 1,
      sameSubject: true,
      oldTimeHeld: 'invalid_input',
      money: cash,
    });
  }, LONG);

  it('a cancel undone once another patient booked its time is refused naming the time and changes nothing; freed, the same entry undoes', async () => {
    const cal = await chair('Bayside Dental root canal');
    const rosa = await patient();
    const marcus = await patient();
    const day = freshDay(4);
    const b = await bookFor(cal, rosa, at(day, '13:00'));
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the cancel');
    const taker = await bookFor(cal, marcus, at(day, '13:00'));
    await settle();
    const before = await stateOf([b.id, taker.id]);
    const mark = await seq();
    const mail = mailMark();
    const refused = await undo(entry);
    await settle();
    const seen = {
      refused: code(refused),
      namesTime: saidOf(refused).includes(spokenDay(at(day, '13:00'))),
      unchanged: (await stateOf([b.id, taker.id])).join('\n') === before.join('\n'),
      events: await eventsSince(mark, [b.id, taker.id]),
      mails: mailsTo(mail, rosa.email).length + mailsTo(mail, marcus.email).length,
      later: '',
      status: '',
    };
    ok(await admin().call('calendars.bookings.cancel', { id: taker.id }), "cancelling Marcus's appointment");
    seen.later = code(await undo(entry));
    seen.status = (await get(b.id)).status;
    expect(seen, said(refused)).toEqual({ refused: 'invalid_input', namesTime: true, unchanged: true, events: {}, mails: 0, later: 'ok', status: 'booked' });
  }, LONG);
});

describe('8. rights', () => {
  it("a User without edit in Calendars, or without activity-log.undo's own right (edit in Contacts), or who cannot see the Contact, is refused the undo of a move and of a cancel, and nothing changes; with all three the same entries undo", async () => {
    const cal = await chair('Bayside Dental whitening review');
    const rosa = await patient();
    const day = freshDay(5);
    const a = await bookFor(cal, rosa, at(day, '10:00'));
    const b = await bookFor(cal, rosa, at(day, '15:00'));
    const move = entryOf(await admin().call('calendars.bookings.reschedule', { id: a.id, start: at(day, '12:00') }), 'the move');
    const cancel = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the cancel');
    const before = await stateOf([a.id, b.id]);
    const tryBoth = async () => {
      const sam = rest(h, 'Sam');
      return { move: code(await undo(move, sam)), cancel: code(await undo(cancel, sam)) };
    };
    const noCalendarsEdit = await asRole({ rights: { contacts: ['view', 'create', 'edit'], calendars: ['view'] } }, tryBoth);
    const noContactsEdit = await asRole({ rights: { contacts: ['view'], calendars: ['view', 'create', 'edit'] } }, tryBoth);
    const notSeen = await asRole({ rights: { contacts: ['view', 'create', 'edit'], calendars: ['view', 'create', 'edit'] }, onlyAssigned: true }, tryBoth);
    const unchanged = (await stateOf([a.id, b.id])).join('\n') === before.join('\n');
    const allowed = await asRole({ rights: { contacts: ['view', 'create', 'edit'], calendars: ['view', 'create', 'edit'] } }, tryBoth);
    const refusedCode = (c: string) => (c === 'forbidden' || c === 'not_found' ? 'refused' : c);
    const r = (x: { move: string; cancel: string }) => ({ move: refusedCode(x.move), cancel: refusedCode(x.cancel) });
    expect({ noCalendarsEdit: r(noCalendarsEdit), noContactsEdit: r(noContactsEdit), notSeen: r(notSeen), unchanged, allowed, a: (await get(a.id)).start, b: (await get(b.id)).status }).toEqual({
      noCalendarsEdit: { move: 'refused', cancel: 'refused' },
      noContactsEdit: { move: 'refused', cancel: 'refused' },
      notSeen: { move: 'refused', cancel: 'refused' },
      unchanged: true,
      allowed: { move: 'ok', cancel: 'ok' },
      a: at(day, '10:00'),
      b: 'booked',
    });
  }, LONG);
});

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const dateOf = (when: number | string) => iso(when).slice(0, 10);

async function series(calendarId: string, who: Patient, first: string, count: number | null): Promise<Full> {
  return ok<Full>(
    await admin().call('calendars.bookings.create', {
      calendarId,
      contactId: who.id,
      start: first,
      durationMinutes: 60,
      recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: dateOf(first), ...(count === null ? {} : { count }) },
    }),
    `booking ${who.first}'s series`,
  );
}

const shape = (b: Full) => b.occurrences.map((o) => `${o.originalDate} ${o.start} ${o.state} ${o.status}`);
const ruleOf = async (id: string) => (await h.pools.admin.query<{ r: string }>('SELECT concat_ws(\' | \', recurrence::text, exceptions::text, start_at, series_end_at) AS r FROM bookings WHERE id = $1', [id])).rows[0]?.r ?? '';
function spokenDay(when: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).formatToParts(new Date(when)).map((p) => [p.type, p.value]));
  return `${parts['weekday'] ?? ''} ${parts['day'] ?? ''} ${parts['month'] ?? ''} ${parts['year'] ?? ''}`;
}

describe('2. a series', () => {
  it("an occurrence's move undone puts that occurrence alone back, with one rescheduled event and one notice", async () => {
    const cal = await chair('Bayside Dental orthodontic adjustment');
    const rosa = await patient();
    const b = await series(cal, rosa, at(freshDay(0), '10:00'), 4);
    const d1 = b.occurrences[1]?.originalDate ?? '';
    const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: d1, start: at(d1, '15:00') }), 'the move');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const after = await get(b.id);
    expect({ undo: code(out), occurrences: shape(after), events: await eventsSince(mark, [b.id]), toRosa: mailsTo(mail, rosa.email).length }, said(out)).toEqual({
      undo: 'ok',
      occurrences: shape(b),
      events: { 'calendars.booking.rescheduled': 1 },
      toRosa: 1,
    });
  }, LONG);

  it("a 'following' move and a move of the series' start time, each undone, put the rule, its segments and every occurrence back as they were", async () => {
    const cal = await chair('Bayside Dental implant review');
    const rosa = await patient();
    const b = await series(cal, rosa, at(freshDay(1), '10:00'), 5);
    const rule = await ruleOf(b.id);
    const d1 = b.occurrences[1]?.originalDate ?? '';
    const following = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: d1, scope: 'following', start: at(d1, '13:00') }), 'the following move');
    const movedShape = shape(await get(b.id));
    const one = await undo(following);
    const afterFollowing = { occurrences: shape(await get(b.id)), rule: await ruleOf(b.id) };
    const all = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, seriesStartsAt: '16:00' }), 'the start time move');
    const two = await undo(all);
    const afterAll = { occurrences: shape(await get(b.id)), rule: await ruleOf(b.id) };
    expect({ moved: movedShape.join() !== shape(b).join(), one: code(one), afterFollowing, two: code(two), afterAll }, `${said(one)} | ${said(two)}`).toEqual({
      moved: true,
      one: 'ok',
      afterFollowing: { occurrences: shape(b), rule },
      two: 'ok',
      afterAll: { occurrences: shape(b), rule },
    });
  }, LONG);

  it("a 'following' move undone once another patient took a later occurrence's old time is refused naming it, and changes nothing", async () => {
    const cal = await chair('Bayside Dental braces tightening');
    const rosa = await patient();
    const marcus = await patient();
    const b = await series(cal, rosa, at(freshDay(2), '10:00'), 4);
    const [d1, d3] = [b.occurrences[1]?.originalDate ?? '', b.occurrences[3]?.originalDate ?? ''];
    const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: d1, scope: 'following', start: at(d1, '14:00') }), 'the following move');
    const taker = await bookFor(cal, marcus, at(d3, '10:00'));
    await settle();
    const before = await stateOf([b.id, taker.id]);
    const mark = await seq();
    const mail = mailMark();
    const refused = await undo(entry);
    await settle();
    expect(
      {
        refused: code(refused),
        namesDay: saidOf(refused).includes(spokenDay(at(d3, '10:00')).split(' ').slice(1).join(' ')) || saidOf(refused).includes(d3),
        unchanged: (await stateOf([b.id, taker.id])).join('\n') === before.join('\n'),
        events: await eventsSince(mark, [b.id, taker.id]),
        mails: mailsTo(mail, rosa.email).length,
      },
      said(refused),
    ).toEqual({ refused: 'invalid_input', namesDay: true, unchanged: true, events: {}, mails: 0 });
  }, LONG);

  it("a whole series' cancel undone with two occurrences past and one begun: every occurrence back as it was, the ones to come held again, one status-changed event, one confirmation", async () => {
    const cal = await chair('Bayside Dental periodontal maintenance');
    const rosa = await patient();
    const marcus = await patient();
    const first = Math.floor(h.clock.now() / HOUR) * HOUR - 14 * DAY;
    const b = await series(cal, rosa, iso(first), 5);
    await settle();
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the whole cancel');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const after = await get(b.id);
    const last = b.occurrences[4]?.start ?? '';
    const taken = await admin().call('calendars.bookings.create', { calendarId: cal, contactId: marcus.id, start: last });
    expect(
      { undo: code(out), status: after.status, occurrences: shape(after), events: await eventsSince(mark, [b.id]), toRosa: mailsTo(mail, rosa.email).length, lastHeld: code(taken) },
      `${said(out)} | ${mailsTo(mail, rosa.email).map(wording).join(' // ').slice(0, 500)}`,
    ).toEqual({ undo: 'ok', status: 'booked', occurrences: shape(b), events: { 'calendars.booking.status-changed': 1 }, toRosa: 1, lastHeld: 'invalid_input' });
  }, LONG);

  it("an occurrence's cancel undone brings that occurrence back, and its confirmation names that occurrence's day, not the series' first", async () => {
    const cal = await chair('Bayside Dental fluoride varnish');
    const rosa = await patient();
    const b = await series(cal, rosa, at(freshDay(3), '10:00'), 4);
    const o2 = b.occurrences[2];
    must(o2 !== undefined, 'the series has a third occurrence');
    await settle();
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id, occurrenceDate: o2.originalDate }), 'the occurrence cancel');
    await settle();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const told = mailsTo(mail, rosa.email).map(wording);
    expect(
      { undo: code(out), occurrences: shape(await get(b.id)), told: told.length, namesIt: told.some((t) => t.includes(spokenDay(o2.start))), namesFirst: told.some((t) => t.includes(spokenDay(b.occurrences[0]?.start ?? ''))) },
      told.join(' // ').slice(0, 600),
    ).toEqual({ undo: 'ok', occurrences: shape(b), told: 1, namesIt: true, namesFirst: false });
  }, LONG);

  it('regression: staff book a weekly series with no end on a Calendar with a reminder; the answer lists the first 10 reminders, get reads all 200', async () => {
    const cal = await chair('Bayside Dental weekly retainer check');
    const rosa = await patient();
    const day = freshDay(4);
    const made = await admin().call('calendars.bookings.create', { calendarId: cal, contactId: rosa.id, start: at(day, '10:00'), durationMinutes: 60, recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day } });
    const answered = made.ok ? (made.data as Full) : null;
    const read = answered ? await get(answered.id) : null;
    expect(
      { made: code(made), occurrences: answered?.occurrences.length ?? 0, answeredReminders: answered?.reminders.length ?? 0, readReminders: read?.reminders.length ?? 0, firstTen: (answered?.reminders ?? []).map((r) => plus(r.dueAt, r.offsetMinutes)).join() === (answered?.occurrences ?? []).slice(0, 10).map((o) => o.start).join() },
      said(made),
    ).toEqual({ made: 'ok', occurrences: 200, answeredReminders: 10, readReminders: 200, firstTen: true });
  }, LONG);

  it("a 'following' cancel of a series with no end, undone, brings its whole tail back: as many occurrences to the same last one, the last held again, one notice", async () => {
    const cal = await chair('Bayside Dental weekly aligner check', {}, false);
    const rosa = await patient();
    const marcus = await patient();
    const b = await series(cal, rosa, at(freshDay(4), '10:00'), null);
    const d2 = b.occurrences[2]?.originalDate ?? '';
    const lastStart = b.occurrences[b.occurrences.length - 1]?.start ?? '';
    await settle();
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id, occurrenceDate: d2, scope: 'following' }), 'the following cancel');
    const cut = (await get(b.id)).occurrences.length;
    await settle();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const after = await get(b.id);
    const taken = await admin().call('calendars.bookings.create', { calendarId: cal, contactId: marcus.id, start: lastStart });
    expect(
      { cut: cut < b.occurrences.length, undo: code(out), count: after.occurrences.length, last: after.occurrences[after.occurrences.length - 1]?.start, lastHeld: code(taken), toRosa: mailsTo(mail, rosa.email).length },
      said(out),
    ).toEqual({ cut: true, undo: 'ok', count: b.occurrences.length, last: lastStart, lastHeld: 'invalid_input', toRosa: 1 });
  }, LONG);
});

const CLEANING = 'Bayside Dental cleaning';
const WHITENING = 'Bayside Dental whitening';
const XRAY = 'Bayside Dental x-ray';
const SERVICES = [CLEANING, WHITENING, XRAY] as const;
const usd = (dollars: number) => ({ amountMicros: dollars * 1_000_000, currency: 'USD' });

interface Menu {
  clean: string;
  white: string;
  xray: string;
}

async function menuRoom(name: string, minutes: number): Promise<string> {
  const room = ok<{ id: string }>(await admin().call('calendars.resources.create', { name: `${name} room`, timeZone: 'UTC', hours: allDay('UTC') }), 'adding a room').id;
  return ok<{ id: string }>(
    await admin().call('calendars.create', { name, timeZone: 'UTC', durationMinutes: minutes, slotIntervalMinutes: 15, noticeMinutes: 0, windowDays: 1500, hours: daily('UTC', '09:00', '17:00'), resources: { pick: 'all', resourceIds: [room] } }),
    `adding ${name}`,
  ).id;
}

async function menuOf3(): Promise<Menu> {
  const clean = await menuRoom(CLEANING, 30);
  const white = ok<{ id: string }>(
    await admin().call('calendars.create', { name: WHITENING, timeZone: 'UTC', durationMinutes: 60, slotIntervalMinutes: 15, noticeMinutes: 0, windowDays: 1500, hours: daily('UTC', '09:00', '17:00'), assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } }),
    'adding whitening',
  ).id;
  const xray = await menuRoom(XRAY, 15);
  ok(
    await admin().call('calendars.menus.update', {
      categories: [{ name: 'Dental care', services: [{ calendarId: clean, price: usd(80), addOns: [] }, { calendarId: white, price: usd(200), addOns: [] }, { calendarId: xray, price: usd(40), addOns: [] }] }],
    }),
    'setting the service menu',
  );
  return { clean, white, xray };
}

async function bookVisit(m: Menu, who: Patient, start: string): Promise<string[]> {
  const made = ok<Full & { visit: BookingOut[] }>(
    await admin().call('calendars.bookings.create', { calendarId: m.clean, contactId: who.id, start, services: [{ calendarId: m.clean, addOnIds: [] }, { calendarId: m.white, addOnIds: [] }, { calendarId: m.xray, addOnIds: [] }] }),
    `${who.first} books the visit`,
  );
  const ids = [made.id, ...made.visit.map((b) => b.id)];
  must(ids.length === 3, `the visit has ${ids.length} bookings`);
  return ids;
}

async function startsOf(ids: readonly string[]): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ id: string; start_at: Date }>('SELECT id, start_at FROM bookings WHERE id = ANY($1::uuid[])', [ids]);
  return ids.map((id) => new Date(rows.find((r) => r.id === id)?.start_at ?? 0).getTime());
}
const shiftsOf = (before: readonly number[], after: readonly number[]) => after.map((a, i) => (a - (before[i] ?? Number.NaN)) / MIN);
const statusesOf = async (ids: readonly string[]) => {
  const { rows } = await h.pools.admin.query<{ id: string; status: string }>('SELECT id, status FROM bookings WHERE id = ANY($1::uuid[])', [ids]);
  return ids.map((id) => rows.find((r) => r.id === id)?.status ?? '?');
};
const named = (m: EmailMessage) => SERVICES.filter((s) => wording(m).includes(s));

describe('3. a visit', () => {
  it('a visit moved through its cleaning, undone, puts all three bookings back, one rescheduled event each, and Rosa hears once naming each service', async () => {
    const m = await menuOf3();
    const rosa = await patient();
    const day = freshDay(0);
    const ids = await bookVisit(m, rosa, at(day, '10:00'));
    const before = await startsOf(ids);
    const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: ids[0] ?? '', start: at(day, '13:00') }), 'the visit move');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const told = mailsTo(mail, rosa.email);
    const ev = await eventsSince(mark, ids);
    expect({ undo: code(out), shifts: shiftsOf(before, await startsOf(ids)), events: ev, told: told.length, services: told.map(named) }, said(out)).toEqual({
      undo: 'ok',
      shifts: [0, 0, 0],
      events: { 'calendars.booking.rescheduled': 3 },
      told: 1,
      services: [[...SERVICES]],
    });
  }, LONG);

  it("a visit's cancel undone books all three again at their times, one status-changed event each, and Rosa gets the visit's confirmation once naming each service", async () => {
    const m = await menuOf3();
    const rosa = await patient();
    const day = freshDay(1);
    const ids = await bookVisit(m, rosa, at(day, '10:00'));
    const before = await startsOf(ids);
    await settle();
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: ids[1] ?? '' }), 'the visit cancel');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const told = mailsTo(mail, rosa.email);
    expect(
      { undo: code(out), statuses: await statusesOf(ids), shifts: shiftsOf(before, await startsOf(ids)), events: await eventsSince(mark, ids), told: told.length, services: told.map(named) },
      `${said(out)} | ${told.map(wording).join(' // ').slice(0, 500)}`,
    ).toEqual({ undo: 'ok', statuses: ['booked', 'booked', 'booked'], shifts: [0, 0, 0], events: { 'calendars.booking.status-changed': 3 }, told: 1, services: [[...SERVICES]] });
  }, LONG);

  it("a visit's move undone once another patient took the x-ray's old time is refused naming the x-ray, and nothing moves", async () => {
    const m = await menuOf3();
    const rosa = await patient();
    const marcus = await patient();
    const day = freshDay(2);
    const ids = await bookVisit(m, rosa, at(day, '10:00'));
    const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: ids[0] ?? '', start: at(day, '13:00') }), 'the visit move');
    const taker = await bookFor(m.xray, marcus, at(day, '11:30'));
    await settle();
    const before = await stateOf([...ids, taker.id]);
    const mark = await seq();
    const refused = await undo(entry);
    expect(
      { refused: code(refused), namesXray: saidOf(refused).includes(XRAY), unchanged: (await stateOf([...ids, taker.id])).join('\n') === before.join('\n'), events: await eventsSince(mark, [...ids, taker.id]) },
      said(refused),
    ).toEqual({ refused: 'invalid_input', namesXray: true, unchanged: true, events: {} });
  }, LONG);

  it('regression: a visit moved 30 minutes earlier, then its whitening confirmed alone, then the move undone: refused as edited since naming the whitening, the visit left whole where the move put it', async () => {
    const m = await menuOf3();
    const rosa = await patient();
    const day = freshDay(3);
    const ids = await bookVisit(m, rosa, at(day, '10:00'));
    const before = await startsOf(ids);
    const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: ids[0] ?? '', start: at(day, '09:30') }), 'the visit move');
    ok(await admin().call('calendars.bookings.update', { id: ids[1] ?? '', status: 'confirmed' }), 'confirming the whitening');
    const moved = await stateOf(ids);
    const out = await undo(entry);
    const shifts = shiftsOf(before, await startsOf(ids));
    expect(
      { undo: code(out), stale: saidOf(out).includes('edited since'), namesWhitening: saidOf(out).includes(WHITENING), shifts, unchanged: (await stateOf(ids)).join('\n') === moved.join('\n') },
      said(out),
    ).toEqual({ undo: 'invalid_input', stale: true, namesWhitening: true, shifts: [-30, -30, -30], unchanged: true });
  }, LONG);
});

const check = <T = void>(name: string, given: Record<string, string> = {}) => attackCheck<T>('calendars-top-tier.ts', name, { h, expect: acceptanceExpect, given });
let visitors = 0;
const visitorEmail = (first: string) => `${first}.${TAG}v${++visitors}@baysidedental.example`.toLowerCase();

async function paidChair(given: Record<string, string>): Promise<{ id: string; paymentAccountId: string }> {
  const out = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', given);
  return { id: out.calendarId, paymentAccountId: out.paymentAccountId };
}

async function hold(calendarId: string, start: string, first: string): Promise<{ b: Full; email: string }> {
  const email = visitorEmail(first);
  return { b: ok<Full>(await visitorOn().call('calendars.bookings.create', { calendarId, start, person: { firstName: first, lastName: 'Okafor', email } }), `${first} holds a time`), email };
}

async function payFor(paymentAccountId: string, b: Full): Promise<Full> {
  const checkoutId = b.checkout?.id ?? '';
  const { tool, card } = await check<{ tool: string; card: unknown }>('checkout-call');
  const charged = h.fakes.payments.sent.length;
  ok(await visitorOn().call(tool, { id: checkoutId, card }), 'paying the checkout');
  const c = h.fakes.payments.sent[charged];
  must(c !== undefined, 'no charge captured');
  await check('deliver', { paymentAccountId, event: JSON.stringify({ type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId } }) });
  for (let i = 0; i < 80; i++) {
    const now = await get(b.id);
    if (now.status === 'booked') return now;
    await sleep(250);
  }
  throw new Error(`booking ${b.id} never read booked after its payment`);
}

async function attention(kind: string, id: string): Promise<number> {
  const out = ok<{ items: { kind: string; about: { kind: string; id: string } | null }[] }>(await admin().call('needs-attention.list', {}), "reading Acme's Needs attention");
  return out.items.filter((i) => i.kind === kind && i.about?.id === id).length;
}
async function attentionUntil(kind: string, id: string, want: number): Promise<number> {
  let n = await attention(kind, id);
  for (let i = 0; i < 40 && n !== want; i++) {
    await settle();
    n = await attention(kind, id);
  }
  return n;
}
async function moneySince(mark: { refunds: number; charges: number }): Promise<{ refunds: number; charges: number }> {
  for (let i = 0; i < 6; i++) {
    await h.engine?.settle();
    await sleep(250);
  }
  const now = money();
  return { refunds: now.refunds - mark.refunds, charges: now.charges - mark.charges };
}

describe('4. money', () => {
  async function refundingCancelUndone(name: string, day: string) {
    const cal = await paidChair({ name, refundFullHoursBefore: '48' });
    const { b } = await hold(cal.id, instant(day, '14:00', 'Europe/London'), 'Hannah');
    await payFor(cal.paymentAccountId, b);
    const cash = money();
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the refunding cancel');
    const refunded = await moneySince(cash);
    const before = await stateOf([b.id]);
    const cash2 = money();
    const out = await undo(entry);
    return { refunded, out, unchanged: (await stateOf([b.id])).join() === before.join(), money: await moneySince(cash2) };
  }

  it('a staff cancel that refunded the payment cannot be undone: refused, nothing changes, nothing more is refunded', async () => {
    const r = await refundingCancelUndone('Bayside Dental deep clean', freshDay(0));
    expect({ refunded: r.refunded, refused: code(r.out), unchanged: r.unchanged, money: r.money }, said(r.out)).toEqual({ refunded: { refunds: 1, charges: 0 }, refused: 'invalid_input', unchanged: true, money: { refunds: 0, charges: 0 } });
  }, LONG);

  it("the refusal of a refunding cancel's undo is the platform's message for an entry that cannot be taken back", async () => {
    const r = await refundingCancelUndone('Bayside Dental air polish', freshDay(5));
    expect({ refused: code(r.out), message: r.out.ok ? '' : r.out.error.message }, said(r.out)).toEqual({
      refused: 'invalid_input',
      message:
        'This change cannot be undone: it was a send, an export, an erasure or another change that cannot be taken back. Undo the changes it made through their own Activity log entries. Money that moved is corrected by a new action, such as a refund or a void.',
    });
  }, LONG);

  it("Hannah's own cancel of her paid appointment (a refund due, none made), undone by staff, books it again and closes the refund-due item, moving no money; the undo of that undo cancels it again, raises the refund-due item again and still refunds nothing", async () => {
    const cal = await paidChair({ name: 'Bayside Dental scale and polish', refundFullHoursBefore: '48' });
    const { b, email } = await hold(cal.id, instant(freshDay(1), '14:00', 'Europe/London'), 'Hannah');
    await payFor(cal.paymentAccountId, b);
    const token = (await get(b.id)).selfService?.token ?? '';
    const cash = money();
    const own = await visitorOn().call('calendars.bookings.cancel', { id: b.id, token });
    const entry = await loggedEntry(h, 'calendars.bookings.cancel', b.id);
    const due = await attentionUntil('refund-due', b.id, 1);
    const mail = mailMark();
    const back = await undo(entry);
    await settle();
    const afterBack = await get(b.id);
    const closed = await attentionUntil('refund-due', b.id, 0);
    const again = back.ok ? await undo(entryOf(back, 'the undo')) : back;
    await settle();
    const afterAgain = await get(b.id);
    const reopened = await attentionUntil('refund-due', b.id, 1);
    expect(
      {
        own: code(own),
        due,
        back: code(back),
        status: afterBack.status,
        payment: afterBack.payment.status,
        closed,
        toldHannah: mailsTo(mail, email).length > 0,
        again: code(again),
        againStatus: afterAgain.status,
        againPayment: afterAgain.payment.status,
        reopened,
        money: await moneySince(cash),
      },
      `${said(back)} | ${said(again)}`,
    ).toEqual({ own: 'ok', due: 1, back: 'ok', status: 'booked', payment: 'paid', closed: 0, toldHannah: true, again: 'ok', againStatus: 'cancelled', againPayment: 'paid', reopened: 1, money: { refunds: 0, charges: 0 } });
  }, LONG);

  it("regression: Hannah's own cancel, then staff refunding her in Payments, then the cancel undone: refused as its payment was refunded, the booking reading refunded, nothing changes", async () => {
    const cal = await paidChair({ name: 'Bayside Dental whitening trays', refundFullHoursBefore: '48' });
    const { b } = await hold(cal.id, instant(freshDay(4), '14:00', 'Europe/London'), 'Hannah');
    const paid = await payFor(cal.paymentAccountId, b);
    const token = paid.selfService?.token ?? '';
    ok(await visitorOn().call('calendars.bookings.cancel', { id: b.id, token }), "Hannah's cancel");
    const entry = await loggedEntry(h, 'calendars.bookings.cancel', b.id);
    const paymentId = paid.payment.paymentIds[0] ?? '';
    const cash = money();
    ok(await admin().call('payments.refunds.create', { paymentId, reason: 'Hannah cancelled two days ahead.' }), 'refunding Hannah');
    const refunded = (await moneySince(cash)).refunds;
    await settle();
    const before = await stateOf([b.id]);
    const out = await undo(entry);
    const after = await get(b.id);
    const why = out.ok ? '' : out.error.message;
    expect({ refunded, undo: code(out), refusal: why === 'Nothing could be undone: It was edited since.' || why === 'It cannot come back: its payment was refunded. Book it again.', status: after.status, payment: after.payment.status, unchanged: (await stateOf([b.id])).join() === before.join() }, said(out)).toEqual({
      refunded: 1,
      undo: 'invalid_input',
      refusal: true,
      status: 'cancelled',
      payment: 'refunded',
      unchanged: true,
    });
  }, LONG);

  it('regression: a held booking (not yet paid) cancelled by staff and undone while its hold still runs comes back held, sends no confirmation, and is confirmed once when paid', async () => {
    const cal = await paidChair({ name: 'Bayside Dental veneer consult', holdSeconds: '600' });
    const { b, email } = await hold(cal.id, instant(freshDay(2), '14:00', 'Europe/London'), 'Daniel');
    await settle();
    const cancel = await admin().call('calendars.bookings.cancel', { id: b.id });
    const entry = entryOf(cancel, 'the cancel of the held booking');
    await settle();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    const held = { status: (await get(b.id)).status, toDaniel: mailsTo(mail, email).length };
    const paid = await payFor(cal.paymentAccountId, b);
    await settle();
    const confirmations = mailsTo(mail, email).filter((m) => m.subject.startsWith('Booked:')).length;
    expect({ undo: code(out), held, paid: paid.status, confirmations }, `${said(out)} | ${mailsTo(mail, email).map(wording).join(' // ').slice(0, 400)}`).toEqual({
      undo: 'ok',
      held: { status: 'held', toDaniel: 0 },
      paid: 'booked',
      confirmations: 1,
    });
  }, LONG);

  it('a held booking cancelled by staff and undone once its hold ran out is refused, and stays cancelled', async () => {
    const cal = await paidChair({ name: 'Bayside Dental bridge consult', holdSeconds: '2' });
    const { b } = await hold(cal.id, instant(freshDay(3), '14:00', 'Europe/London'), 'Amara');
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the cancel of the held booking');
    await sleep(3_000);
    const before = await stateOf([b.id]);
    const out = await undo(entry);
    expect({ refused: code(out), hold: saidOf(out).includes('hold'), unchanged: (await stateOf([b.id])).join() === before.join(), status: (await get(b.id)).status }, said(out)).toEqual({
      refused: 'invalid_input',
      hold: true,
      unchanged: true,
      status: 'cancelled',
    });
  }, LONG);
});

const gbp = (pounds: number) => ({ amountMicros: pounds * 1_000_000, currency: 'GBP' });
interface Paid extends Full {
  payment: { status: string; paymentIds: string[]; paid: { amountMicros: number } | null; refunded: { amountMicros: number } | null };
}
const getPaid = async (id: string) => (await get(id)) as Paid;
async function followEntries(ids: readonly string[]): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `SELECT count(DISTINCT e.id)::int AS n FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.action = 'calendars.bookings.payment.follow' AND l.record_id::text = ANY($1::text[])`,
    [ids],
  );
  return rows[0]?.n ?? 0;
}
async function paidUntil(id: string, done: (b: Paid) => boolean): Promise<Paid> {
  let b = await getPaid(id);
  for (let i = 0; i < 30 && !done(b); i++) {
    await settle();
    b = await getPaid(id);
  }
  return b;
}

async function paidVisit(day: string): Promise<string[]> {
  const one = await paidChair({ name: 'Bayside Dental deep clean', refundFullHoursBefore: '48' });
  const two = await paidChair({ name: 'Bayside Dental polish', refundFullHoursBefore: '48' });
  ok(await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: one.id, price: gbp(60), addOns: [] }, { calendarId: two.id, price: gbp(40), addOns: [] }] }] }), 'setting the paid menu');
  const held = ok<Full & { visit: BookingOut[] }>(
    await visitorOn().call('calendars.bookings.create', {
      calendarId: one.id,
      start: instant(day, '14:00', 'Europe/London'),
      person: { firstName: 'Nora', lastName: 'Lindqvist', email: visitorEmail('Nora') },
      services: [{ calendarId: one.id, addOnIds: [] }, { calendarId: two.id, addOnIds: [] }],
    }),
    'Nora holds the paid visit',
  );
  await payFor(one.paymentAccountId, held);
  const ids = [held.id, ...held.visit.map((b) => b.id)];
  for (const id of ids) must((await paidUntil(id, (b) => b.status === 'booked')).status === 'booked', `booking ${id} is not booked after the payment`);
  return ids;
}

describe('4b. a refund made in Payments shows on the booking it paid for', () => {
  it("a full refund in Payments sets the booking refunded, with one entry; the relay telling the refund again changes nothing and writes no entry", async () => {
    const engine = h.engine;
    if (!engine) throw new Error('the engine runs in this harness');
    const cal = await paidChair({ name: 'Bayside Dental crown prep' });
    const { b } = await hold(cal.id, instant(freshDay(0), '15:00', 'Europe/London'), 'Felix');
    const paid = (await payFor(cal.paymentAccountId, b)) as Paid;
    const paymentId = paid.payment.paymentIds[0] ?? '';
    const mark = await engine.relay.mark();
    ok(await admin().call('payments.refunds.create', { paymentId, reason: 'Felix moved away.' }), 'refunding Felix in Payments');
    const after = await paidUntil(b.id, (x) => x.payment.status === 'refunded');
    const once = { entries: await followEntries([b.id]), state: await stateOf([b.id]) };
    await engine.relay.rewind(mark);
    await settle();
    await settle();
    expect(
      { status: after.status, payment: after.payment.status, refunded: after.payment.refunded?.amountMicros, entries: once.entries, replayEntries: await followEntries([b.id]), replayUnchanged: (await stateOf([b.id])).join() === once.state.join() },
      JSON.stringify(after.payment),
    ).toEqual({ status: 'booked', payment: 'refunded', refunded: paid.payment.paid?.amountMicros, entries: 1, replayEntries: 1, replayUnchanged: true });
  }, LONG);

  it('a partial refund in Payments keeps the booking paid and shows what was refunded', async () => {
    const cal = await paidChair({ name: 'Bayside Dental onlay' });
    const { b } = await hold(cal.id, instant(freshDay(1), '15:00', 'Europe/London'), 'Felix');
    const paid = (await payFor(cal.paymentAccountId, b)) as Paid;
    const half = Math.round((paid.payment.paid?.amountMicros ?? 0) / 2);
    ok(await admin().call('payments.refunds.create', { paymentId: paid.payment.paymentIds[0] ?? '', amount: { amountMicros: half, currency: 'GBP' }, reason: 'Half the fee back as a courtesy.' }), 'refunding half');
    const after = await paidUntil(b.id, (x) => x.payment.refunded !== null);
    expect({ status: after.status, payment: after.payment.status, refunded: after.payment.refunded?.amountMicros ?? null }, JSON.stringify(after.payment)).toEqual({ status: 'booked', payment: 'paid', refunded: half });
  }, LONG);

  it("a full refund of a paid visit in Payments sets both of the visit's bookings refunded", async () => {
    const ids = await paidVisit(freshDay(2));
    const payer = await getPaid(ids[0] ?? '');
    ok(await admin().call('payments.refunds.create', { paymentId: payer.payment.paymentIds[0] ?? '', reason: 'The visit was not needed.' }), 'refunding the visit');
    await paidUntil(ids[0] ?? '', (x) => x.payment.status === 'refunded');
    const after = await Promise.all(ids.map((id) => paidUntil(id, (x) => x.payment.status === 'refunded')));
    expect(after.map((x) => x.payment.status)).toEqual(['refunded', 'refunded']);
  }, LONG);

  it('a refund of a payment no booking holds (a paid invoice) changes no booking and writes no entry', async () => {
    await paidChair({ name: 'Bayside Dental account set-up' });
    const tom = await patient();
    const made = ok<{ id: string }>(await admin().call('payments.invoices.create', { contactId: tom.id, lines: [{ description: 'Night guard', unitAmount: { amountMicros: 45_000_000, currency: 'USD' }, quantity: 1 }] }), 'drafting the invoice');
    const sentOut = ok<{ invoices: { invoice: { id: string; payUrl: string } }[] }>(await admin().call('payments.invoices.send', { ids: [made.id], channels: ['email'] }), 'sending the invoice');
    const payUrl = sentOut.invoices[0]?.invoice.payUrl ?? '';
    ok(await visitorOn().call('payments.invoices.pay', { token: new URL(payUrl).pathname.split('/').filter(Boolean).at(-1) ?? '', card: 'tok_fake_visa' }), 'Tom pays the invoice');
    let paymentId = '';
    for (let i = 0; i < 20 && paymentId === ''; i++) {
      paymentId = (await h.pools.admin.query<{ id: string }>("SELECT id::text FROM payments.payments WHERE invoice_id = $1 AND status = 'succeeded'", [made.id])).rows[0]?.id ?? '';
      if (paymentId === '') await settle();
    }
    const before = (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM activity_log WHERE action = 'calendars.bookings.payment.follow'")).rows[0]?.n ?? -1;
    const errors = h.unexpectedErrors.length;
    const refund = await admin().call('payments.refunds.create', { paymentId, reason: 'Tom returned the night guard.' });
    await settle();
    await settle();
    const after = (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM activity_log WHERE action = 'calendars.bookings.payment.follow'")).rows[0]?.n ?? -1;
    expect({ paid: paymentId !== '', refund: code(refund), entries: after - before, errors: h.unexpectedErrors.slice(errors).map((e) => e.tool) }, said(refund)).toEqual({ paid: true, refund: 'ok', entries: 0, errors: [] });
  }, LONG);
});

describe('5. the undo of an undo', () => {
  it("a move's undo, undone, moves it again and is checked again: refused while another patient has that time, then done; Rosa hears once per change", async () => {
    const cal = await chair('Bayside Dental extraction');
    const rosa = await patient();
    const marcus = await patient();
    const day = freshDay(0);
    const b = await bookFor(cal, rosa, at(day, '10:00'));
    await settle();
    const mail = mailMark();
    const move = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '14:00') }), 'the move');
    await settle();
    const back = await undo(move);
    await settle();
    const backEntry = entryOf(back, 'the undo');
    const taker = await bookFor(cal, marcus, at(day, '14:00'));
    const before = await stateOf([b.id]);
    const refused = await undo(backEntry);
    const unchanged = (await stateOf([b.id])).join() === before.join();
    ok(await admin().call('calendars.bookings.cancel', { id: taker.id }), "cancelling Marcus's extraction");
    const again = await undo(backEntry);
    await settle();
    expect({ back: code(back), refused: code(refused), unchanged, again: code(again), start: (await get(b.id)).start, toRosa: mailsTo(mail, rosa.email).length }, `${said(refused)} | ${said(again)}`).toEqual({
      back: 'ok',
      refused: 'invalid_input',
      unchanged: true,
      again: 'ok',
      start: at(day, '14:00'),
      toRosa: 3,
    });
  }, LONG);

  it('cancel, its undo, the undo of that, and the undo of that: each step goes, Rosa hears once per step, nothing is ever refunded', async () => {
    const cal = await chair('Bayside Dental sealant');
    const rosa = await patient();
    const b = await bookFor(cal, rosa, at(freshDay(1), '10:00'));
    await settle();
    const cash = money();
    const counts: number[] = [];
    const statuses: string[] = [];
    let entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the cancel');
    for (let step = 0; step < 4; step++) {
      const mail = mailMark();
      if (step > 0) {
        const out = await undo(entry);
        entry = entryOf(out, `undo ${step}`);
      }
      await settle();
      counts.push(mailsTo(mail, rosa.email).length);
      statuses.push((await get(b.id)).status);
    }
    expect({ counts: counts.slice(1), statuses, money: await moneySince(cash) }).toEqual({ counts: [1, 1, 1], statuses: ['cancelled', 'booked', 'cancelled', 'booked'], money: { refunds: 0, charges: 0 } });
  }, LONG);
});

describe('6. who is told', () => {
  it('a Calendar that tells nobody: a move, a cancel, their undos and an undo of an undo tell Rosa nothing', async () => {
    const cal = await chair('Bayside Dental night guard fitting');
    ok(await admin().call('calendars.notifications.update', { calendarId: cal, confirmations: [], notifyStaff: false, cancellations: null, reschedules: null, notifyEmails: [] }), 'telling nobody');
    const rosa = await patient();
    const day = freshDay(2);
    const a = await bookFor(cal, rosa, at(day, '10:00'));
    const b = await bookFor(cal, rosa, at(day, '15:00'));
    await settle();
    const mail = mailMark();
    const move = entryOf(await admin().call('calendars.bookings.reschedule', { id: a.id, start: at(day, '12:00') }), 'the move');
    const cancel = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the cancel');
    const u1 = await undo(move);
    const u2 = await undo(cancel);
    const u3 = await undo(entryOf(u2, 'the cancel undone'));
    await settle();
    expect({ undos: [code(u1), code(u2), code(u3)], toRosa: mailsTo(mail, rosa.email).length }).toEqual({ undos: ['ok', 'ok', 'ok'], toRosa: 0 });
  }, LONG);

  it("a Calendar with no confirmations but a further address: a cancel's undo tells the front desk, not Rosa", async () => {
    const cal = await chair('Bayside Dental mouthguard fitting');
    const desk = `front.desk.${TAG}@baysidedental.example`;
    ok(await admin().call('calendars.notifications.update', { calendarId: cal, confirmations: [], notifyStaff: false, cancellations: null, reschedules: null, notifyEmails: [desk] }), 'telling the front desk alone');
    const rosa = await patient();
    const b = await bookFor(cal, rosa, at(freshDay(3), '10:00'));
    const entry = entryOf(await admin().call('calendars.bookings.cancel', { id: b.id }), 'the cancel');
    await settle();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    expect({ undo: code(out), toRosa: mailsTo(mail, rosa.email).length, toDesk: mailsTo(mail, desk).length }).toEqual({ undo: 'ok', toRosa: 0, toDesk: 1 });
  }, LONG);
});

describe("7. the undo of an update that booked a cancelled booking again", () => {
  it('cancelled, set back to booked, and that undone: cancelled again with one cancelled event and one cancellation notice to Rosa, no money', async () => {
    const cal = await chair('Bayside Dental gum treatment');
    const rosa = await patient();
    const b = await bookFor(cal, rosa, at(freshDay(4), '10:00'));
    ok(await admin().call('calendars.bookings.cancel', { id: b.id }), 'cancelling');
    const rebooked = await admin().call('calendars.bookings.update', { id: b.id, status: 'booked' });
    const entry = entryOf(rebooked, 'the update');
    await settle();
    const mark = await seq();
    const mail = mailMark();
    const cash = money();
    const out = await undo(entry);
    await settle();
    const told = mailsTo(mail, rosa.email);
    expect({ undo: code(out), status: (await get(b.id)).status, events: await eventsSince(mark, [b.id]), told: told.length, cancelWords: told.every((m) => /cancel/i.test(wording(m))), money: await moneySince(cash) }, told.map(wording).join(' // ').slice(0, 400)).toEqual({
      undo: 'ok',
      status: 'cancelled',
      events: { 'calendars.booking.cancelled': 1 },
      told: 1,
      cancelWords: true,
      money: { refunds: 0, charges: 0 },
    });
  }, LONG);

  it('the same on a Calendar that tells nobody tells nobody', async () => {
    const cal = await chair('Bayside Dental inlay');
    ok(await admin().call('calendars.notifications.update', { calendarId: cal, confirmations: [], notifyStaff: false, cancellations: null, reschedules: null, notifyEmails: [] }), 'telling nobody');
    const rosa = await patient();
    const b = await bookFor(cal, rosa, at(freshDay(5), '10:00'));
    ok(await admin().call('calendars.bookings.cancel', { id: b.id }), 'cancelling');
    const entry = entryOf(await admin().call('calendars.bookings.update', { id: b.id, status: 'booked' }), 'the update');
    await settle();
    const mail = mailMark();
    const out = await undo(entry);
    await settle();
    expect({ undo: code(out), status: (await get(b.id)).status, toRosa: mailsTo(mail, rosa.email).length }).toEqual({ undo: 'ok', status: 'cancelled', toRosa: 0 });
  }, LONG);
});

async function deadlocks(): Promise<number> {
  return deadlocksAtStart(h);
}
async function deadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
}
async function both(a: () => Promise<Outcome>, b: () => Promise<Outcome>, gap: number): Promise<[Outcome, Outcome]> {
  return Promise.all([a(), sleep(gap).then(b)]);
}
const GAPS = [0, 5, 15];

describe('9. races', () => {
  it("the undo of a move and another patient's booking of its old time at once: exactly one wins, never both", async () => {
    const cal = await chair('Bayside Dental emergency slot');
    const seen: string[] = [];
    for (const [round, gap] of GAPS.entries()) {
      const rosa = await patient();
      const marcus = await patient();
      const day = freshDay(round);
      const b = await bookFor(cal, rosa, at(day, '10:00'));
      const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '14:00') }), 'the move');
      const bookIt = () => admin().call('calendars.bookings.create', { calendarId: cal, contactId: marcus.id, start: at(day, '10:00') });
      const [u, n] = round % 2 === 0 ? await both(() => undo(entry), bookIt, gap) : await both(bookIt, () => undo(entry), gap).then(([x, y]) => [y, x] as [Outcome, Outcome]);
      const holding = (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM bookings WHERE calendar_id = $1 AND status <> 'cancelled' AND start_at = $2", [cal, at(day, '10:00')])).rows[0]?.n ?? -1;
      seen.push(`${[u, n].filter((o) => o.ok).length} ${holding} ${code(u)}/${code(n)}`);
    }
    console.log(`UNDO-ATTACK race undo vs booking: ${seen.join(' | ')}`);
    expect(seen.map((s) => s.split(' ').slice(0, 2).join(' ')), seen.join(' | ')).toEqual(GAPS.map(() => '1 1'));
  }, LONG);

  it('the undo of a move and a second move of the booking at once: one goes first and the other sees it, never half', async () => {
    const cal = await chair('Bayside Dental quick check');
    const seen: string[] = [];
    for (const [round, gap] of GAPS.entries()) {
      const rosa = await patient();
      const day = freshDay(round);
      const b = await bookFor(cal, rosa, at(day, '10:00'));
      const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '14:00') }), 'the move');
      const [u, m] = await both(() => undo(entry), () => admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '16:00') }), gap);
      const start = (await get(b.id)).start;
      const fine = m.ok ? start === at(day, '16:00') && (u.ok || code(u) === 'invalid_input') : u.ok && start === at(day, '10:00');
      seen.push(`${fine} ${code(u)}/${code(m)} ${start.slice(11, 16)}`);
    }
    console.log(`UNDO-ATTACK race undo vs second move: ${seen.join(' | ')}`);
    expect(seen.map((s) => s.split(' ')[0]), seen.join(' | ')).toEqual(GAPS.map(() => 'true'));
  }, LONG);

  it("a visit's undo and a move through its other booking at once: no deadlock, and the visit stays whole", async () => {
    const m = await menuOf3();
    const broken = await deadlocks();
    const seen: string[] = [];
    for (const [round, gap] of GAPS.entries()) {
      const rosa = await patient();
      const day = freshDay(round + 3);
      const ids = await bookVisit(m, rosa, at(day, '10:00'));
      const before = await startsOf(ids);
      const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: ids[0] ?? '', start: at(day, '13:00') }), 'the visit move');
      const [u, mv] = await both(() => undo(entry), () => admin().call('calendars.bookings.reschedule', { id: ids[2] ?? '', start: at(day, '16:00') }), gap);
      const shifts = shiftsOf(before, await startsOf(ids));
      seen.push(`${new Set(shifts).size === 1} ${code(u)}/${code(mv)} ${JSON.stringify(shifts)}`);
    }
    console.log(`UNDO-ATTACK race visit undo vs move: ${seen.join(' | ')}`);
    expect({ whole: seen.map((s) => s.split(' ')[0]), deadlocks: await deadlocksSince(broken) }, seen.join(' | ')).toEqual({ whole: GAPS.map(() => 'true'), deadlocks: 0 });
  }, LONG);

  it('two undos of one entry at once: it is undone once (one undo entry), and Rosa hears once', async () => {
    const cal = await chair('Bayside Dental consult');
    const seen: string[] = [];
    for (const [round, gap] of GAPS.entries()) {
      const rosa = await patient();
      const day = freshDay(round);
      const b = await bookFor(cal, rosa, at(day, '10:00'));
      const entry = entryOf(await admin().call('calendars.bookings.reschedule', { id: b.id, start: at(day, '14:00') }), 'the move');
      await settle();
      const mail = mailMark();
      const [x, y] = await both(() => undo(entry), () => undo(entry), gap);
      await settle();
      const undos = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM activity_log WHERE undo_of = $1', [entry])).rows[0]?.n ?? -1;
      seen.push(`${undos} ${mailsTo(mail, rosa.email).length} ${(await get(b.id)).start === at(day, '10:00')} ${code(x)}/${code(y)}`);
    }
    console.log(`UNDO-ATTACK race two undos: ${seen.join(' | ')}`);
    expect(seen.map((s) => s.split(' ').slice(0, 3).join(' ')), seen.join(' | ')).toEqual(GAPS.map(() => '1 1 true'));
  }, LONG);
});

describe('10. the web toast', () => {
  type Page = Awaited<ReturnType<HarnessBrowser['page']>>;
  const WAIT = 20_000;

  async function showWeekOf(page: Page, date: string): Promise<void> {
    const columns = page.locator('[data-testid="day-column"]');
    for (let i = 0; i < 12; i++) {
      if ((await page.locator(`[data-testid="day-column"][data-date="${date}"]`).count()) > 0) return;
      const firstShown = (await columns.first().getAttribute('data-date')) ?? '';
      await page.getByRole('button', { name: firstShown < date ? 'Next' : 'Previous' }).first().click();
      for (let j = 0; j < 80 && ((await columns.first().getAttribute('data-date')) ?? firstShown) === firstShown; j++) await page.waitForTimeout(250);
    }
    throw new Error(`the grid never showed ${date}`);
  }

  it("a staff cancel that refunded, from the appointment drawer: the toast's Undo shows the refusal, and the booking stays cancelled", async () => {
    const cal = await paidChair({ name: 'Bayside Dental hygiene clean', refundFullHoursBefore: '1' });
    const day = dateOf(Date.now() + 9 * DAY);
    const { b } = await hold(cal.id, instant(day, '14:00', 'Europe/London'), 'Grace');
    await payFor(cal.paymentAccountId, b);
    const browser = await h.browser();
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme', timezoneId: 'UTC' });
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(browser.path('Acme', 'calendars'));
    await page.getByTestId('calendar-grid').waitFor({ state: 'visible', timeout: WAIT });
    await page.locator('[data-testid="day-column"]').first().waitFor({ state: 'visible', timeout: WAIT });
    await showWeekOf(page, day);
    const event = page.locator(`[data-testid="day-column"][data-date="${day}"] [data-testid="booking-event"]`).first();
    await event.waitFor({ state: 'visible', timeout: WAIT });
    await event.click();
    await page.getByTestId('booking-sheet').getByTestId('booking-time').waitFor({ state: 'visible', timeout: WAIT });
    const cash = money();
    await page.getByTestId('booking-cancel').click({ timeout: WAIT });
    await page.getByTestId('booking-cancel-confirm').click({ timeout: WAIT });
    const toast = page.getByTestId('toast');
    await toast.waitFor({ state: 'visible', timeout: WAIT });
    const undoButton = toast.getByRole('button', { name: 'Undo' });
    const offered = (await undoButton.count()) > 0;
    let toastText = '';
    if (offered) {
      await undoButton.click({ timeout: WAIT });
      const end = Date.now() + WAIT;
      while (Date.now() < end && !/corrected|cannot be undone/i.test(toastText)) {
        toastText = await page.getByTestId('toast').innerText().catch(() => '');
        await page.waitForTimeout(250);
      }
    }
    const refunded = await moneySince(cash);
    expect({ offered, saysRefused: /cannot be undone/i.test(toastText), status: (await get(b.id)).status, refunded }, toastText).toEqual({
      offered: true,
      saysRefused: true,
      status: 'cancelled',
      refunded: { refunds: 1, charges: 0 },
    });
  }, LONG);
});
