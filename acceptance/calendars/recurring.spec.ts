// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import { K, NO_CREATE, WEEKDAYS, ada, bob, calendar, call, done, forbidden, hours, offers, oneUser, refused, release, rest, same, sameAt, slotsOn, track, withRole, workHours } from '../_support/calendars.ts';

const ZONE = 'Europe/London';
const SERIES = { rule: 'FREQ=WEEKLY;BYDAY=TU', timeZone: ZONE, startsOn: '2027-03-02', startsAt: '17:00', count: 6 };
const EXPECTED: [string, string][] = [
  ['2027-03-02', '2027-03-02T17:00:00Z'],
  ['2027-03-09', '2027-03-09T17:00:00Z'],
  ['2027-03-16', '2027-03-16T17:00:00Z'],
  ['2027-03-23', '2027-03-23T17:00:00Z'],
  ['2027-03-30', '2027-03-30T16:00:00Z'],
  ['2027-04-06', '2027-04-06T16:00:00Z'],
];
const BASE = ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.get'] as const;

export const uses = {
  'calendars.booking.recurring.ac1': [...BASE],
  'calendars.booking.recurring.ac2': [...BASE, 'calendars.slots.list'],
  'calendars.booking.recurring.ac3': [...BASE, 'calendars.bookings.list'],
  'calendars.booking.recurring.ac4': [...BASE],
  'calendars.booking.recurring.ac5': [...BASE, 'calendars.reminders.set'],
  'calendars.booking.recurring.ac6': [...BASE, 'calendars.bookings.list'],
};

type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function piano(h: H, expect: E) {
  await workHours(h, expect, 'Sam', hours(ZONE, WEEKDAYS, [['09:00', '19:00']]));
  return calendar(h, expect, 'Piano lesson', { timeZone: ZONE, durationMinutes: 45, slotIntervalMinutes: 15, assignment: oneUser(h, 'Sam') });
}

async function series(h: H, expect: E, calendarId: string) {
  const contact = await ada(h, expect);
  return track(
    await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId, contactId: contact.id, local: { date: '2027-03-02', time: '17:00' }, timeZone: ZONE, durationMinutes: 45, recurrence: SERIES }, "booking Ada's weekly series"),
  );
}

async function withExceptions(h: H, expect: E, calendarId: string) {
  const made = await series(h, expect, calendarId);
  await done(expect, rest(h, 'Sam'), K.BookingReschedule, { id: made.id, occurrenceDate: '2027-03-16', local: { date: '2027-03-18', time: '18:00' }, timeZone: ZONE }, 'moving 16 March to 18 March at 18:00');
  await done(expect, rest(h, 'Sam'), K.BookingCancel, { id: made.id, occurrenceDate: '2027-03-30' }, 'cancelling 30 March');
  return made;
}

export default {
  'calendars.booking.recurring.ac1': async ({ h, expect }) => {
    try {
      const cal = await piano(h, expect);
      const made = await series(h, expect, cal.id);
      expect.equal(made.occurrences.length, 6, 'six occurrences');
      for (const [date, at] of EXPECTED) {
        const o = made.occurrences.find((x) => x.originalDate === date);
        expect.ok(o && o.state === 'booked' && same(o.start, at), `${date} is at ${at}, 17:00 local; got ${JSON.stringify(o)}`);
      }
    } finally {
      await release(h);
    }
  },

  'calendars.booking.recurring.ac2': async ({ h, expect }) => {
    try {
      const cal = await piano(h, expect);
      const made = await withExceptions(h, expect, cal.id);
      const read = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: made.id }, 'reading the series');
      const exceptions = read.occurrences.filter((o) => o.state !== 'booked');
      expect.equal(exceptions.map((o) => [o.originalDate, o.state]).sort(), [['2027-03-16', 'moved'], ['2027-03-30', 'cancelled']], 'one series and two exception rows');
      const moved = read.occurrences.find((o) => o.originalDate === '2027-03-16');
      sameAt(expect, moved?.start, '2027-03-18T18:00:00Z', 'the moved occurrence');
      expect.ok(offers(await slotsOn(h, expect, cal.id, '2027-03-16'), '2027-03-16T17:00:00Z'), 'Sam is free on 16 March at 17:00');
      expect.ok(offers(await slotsOn(h, expect, cal.id, '2027-03-30'), '2027-03-30T16:00:00Z'), 'Sam is free on 30 March at 17:00 BST');
      expect.ok(!offers(await slotsOn(h, expect, cal.id, '2027-03-18'), '2027-03-18T18:00:00Z'), 'Sam is busy on 18 March from 18:00');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.recurring.ac3': async ({ h, expect }) => {
    try {
      const cal = await piano(h, expect);
      const b = await bob(h, expect);
      track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: b.id, local: { date: '2027-03-23', time: '17:00' }, timeZone: ZONE, durationMinutes: 45 }, 'Bob has 23 March at 17:00'));
      const contact = await ada(h, expect);
      const text = refused(
        expect,
        await call(rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: contact.id, local: { date: '2027-03-02', time: '17:00' }, timeZone: ZONE, durationMinutes: 45, recurrence: SERIES }),
        'invalid_input',
        "Ada's series clashes",
        'recurrence',
      );
      expect.ok(/2027-03-23|23 March/.test(text), `the error lists 23 March, got: ${text}`);
      const list = await done(expect, rest(h, 'Sam'), K.BookingList, { filter: 'upcoming', from: '2027-03-01', to: '2027-04-07', calendarIds: [cal.id], timeZone: ZONE }, 'listing the Calendar');
      expect.ok(list.bookings.every((x) => x.contactId !== contact.id), 'nothing is written for Ada');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.recurring.ac4': async ({ h, expect }) => {
    try {
      const cal = await piano(h, expect);
      const made = await withExceptions(h, expect, cal.id);
      const changed = await done(expect, rest(h, 'Sam'), K.BookingReschedule, { id: made.id, seriesStartsAt: '17:30' }, 'moving the whole series to 17:30');
      for (const [date, at] of EXPECTED) {
        const o = changed.occurrences.find((x) => x.originalDate === date);
        if (date === '2027-03-16') expect.ok(o?.state === 'moved' && same(o.start, '2027-03-18T18:00:00Z'), `the moved exception stays: ${JSON.stringify(o)}`);
        else if (date === '2027-03-30') expect.equal(o?.state, 'cancelled', 'the cancelled exception stays');
        else expect.ok(o?.state === 'booked' && same(o.start, new Date(Date.parse(at) + 30 * 60_000).toISOString()), `${date} moves to 17:30 local: ${JSON.stringify(o)}`);
      }
    } finally {
      await release(h);
    }
  },

  'calendars.booking.recurring.ac5': async ({ h, expect }) => {
    try {
      const cal = await piano(h, expect);
      await done(expect, rest(h, 'Acme Admin'), K.RemindersSet, { calendarId: cal.id, reminders: [{ minutesBefore: 1440, channel: 'sms', body: 'See you at your lesson' }], window: null }, 'a reminder a day before');
      const made = await series(h, expect, cal.id);
      const before = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: made.id }, 'reading the reminders');
      expect.equal(before.reminders.filter((r) => r.status === 'queued').length, 6, 'every occurrence has its reminder queued');
      await done(expect, rest(h, 'Sam'), K.BookingCancel, { id: made.id, occurrenceDate: '2027-03-30' }, 'cancelling 30 March');
      const after = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: made.id }, 'reading the reminders again');
      const queued = after.reminders.filter((r) => r.status === 'queued');
      expect.equal(queued.length, 5, "only that occurrence's reminder is removed");
      expect.ok(!queued.some((r) => same(r.dueAt, '2027-03-29T16:00:00Z')), "30 March's reminder is no longer queued");
    } finally {
      await release(h);
    }
  },

  'calendars.booking.recurring.ac6': async ({ h, expect }) => {
    const cal = await piano(h, expect);
    const contact = await ada(h, expect);
    await withRole(h, 'Sam', NO_CREATE, async () => {
      forbidden(
        expect,
        await call(rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: contact.id, local: { date: '2027-03-02', time: '17:00' }, timeZone: ZONE, durationMinutes: 45, recurrence: SERIES }),
        'a series without create in Calendars',
      );
    });
    const list = await done(expect, rest(h, 'Sam'), K.BookingList, { filter: 'all', from: '2027-03-01', to: '2027-04-07', calendarIds: [cal.id], timeZone: ZONE }, 'listing the Calendar');
    expect.equal(list.bookings.length, 0, 'nothing is written');
  },
} satisfies Bindings;
