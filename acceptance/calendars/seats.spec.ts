// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  EVERY_DAY, K, NO_CREATE, USER, ada, addDays, calendar, done, forbidden, freshDay, hours, instant, mentions, oneUser, refused, release, rest,
  sameAt, shaped, slotsOn, track, visitor, withRole, workHours,
} from '../_support/calendars.ts';
import { fill, requestAt } from './helpers-setup.ts';

const LONDON = 'Europe/London';
const CLASS_DAY = '2027-09-04';
const START = '2027-09-04T09:00:00Z';

function freshSaturday(): string {
  for (;;) {
    const date = addDays(freshDay(), 5);
    if (date !== CLASS_DAY) return date;
  }
}

export const uses: BindingFile['uses'] = {
  'calendars.seats.book.ac1': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list', 'calendars.bookings.cancel'],
  'calendars.seats.book.ac2': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.seats.book.ac3': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list', 'calendars.bookings.cancel'],
  'calendars.seats.book.ac4': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list', 'calendars.bookings.cancel'],
  'calendars.seats.book.ac5': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list', 'calendars.bookings.cancel'],
};

async function spin(h: Harness, expect: Expect, seats = 12) {
  await workHours(h, expect, USER, hours(LONDON, EVERY_DAY, [['09:00', '17:00']]));
  return calendar(h, expect, 'Spin class', { timeZone: LONDON, preset: 'class', seats, durationMinutes: 45, slotIntervalMinutes: 60, assignment: oneUser(h, USER) });
}

async function seatsLeft(h: Harness, expect: Expect, calendarId: string, date: string, start: string): Promise<number | null> {
  const slot = (await slotsOn(h, expect, calendarId, date, { timeZone: LONDON }, visitor(h))).find((s) => Date.parse(s.start) === Date.parse(start));
  return slot?.seatsLeft ?? null;
}

async function seatsBooked(h: Harness, expect: Expect, calendarId: string, date: string): Promise<number> {
  const list = await done(expect, rest(h, 'Acme Admin'), K.BookingList, { filter: 'upcoming', calendarIds: [calendarId], from: date, to: date, timeZone: LONDON }, 'listing the class');
  return list.bookings.filter((b) => b.status !== 'cancelled').reduce((n, b) => n + b.seats, 0);
}

const person = (name: string) => ({ person: { firstName: name, email: `${name.toLowerCase()}@example.com` } });

export default {
  'calendars.seats.book.ac1': async ({ h, expect }) => {
    try {
      const cal = await spin(h, expect);
      await fill(h, expect, cal.id, START, 10);
      const a = await ada(h, expect);
      const booked = track(shaped(expect, K.BookingCreate, await requestAt(rest(h, USER), cal.id, { contactId: a.id }, CLASS_DAY, '10:00', LONDON), 'booking Ada'));
      sameAt(expect, booked.start, START, 'into the 10:00 BST class');
      expect.equal(await seatsBooked(h, expect, cal.id, CLASS_DAY), 11, '11 seats are booked');
      expect.equal(await seatsLeft(h, expect, cal.id, CLASS_DAY, START), 1, 'the booking page shows 1 seat left');
    } finally {
      await release(h);
    }
  },

  'calendars.seats.book.ac2': async ({ h, expect }) => {
    try {
      const race = async (calendarId: string, date: string, round: string) => {
        const [p, q] = await Promise.all([
          requestAt(visitor(h), calendarId, person('Ada'), date, '10:00', LONDON),
          requestAt(visitor(h), calendarId, person('Bob'), date, '10:00', LONDON),
        ]);
        for (const o of [p, q]) if (o.ok) track(o.data as { id: string });
        expect.equal([p, q].filter((o) => o.ok).length, 1, `${round}: exactly one is booked`);
        const told = p.ok ? q : p;
        refused(expect, told, 'invalid_input', `${round}: the other is told the class is full`);
      };
      const cal = await spin(h, expect);
      await fill(h, expect, cal.id, START, 11);
      await race(cal.id, CLASS_DAY, 'the last seat of Spin class');
      expect.equal(await seatsBooked(h, expect, cal.id, CLASS_DAY), 12, '13 seats are never booked');
      const small = await spin(h, expect, 2);
      for (let round = 1; round <= 20; round++) {
        const date = freshSaturday();
        const start = instant(date, '10:00', LONDON);
        await fill(h, expect, small.id, start, 1);
        await race(small.id, date, `round ${round}`);
        expect.equal(await seatsBooked(h, expect, small.id, date), 2, `round ${round}: never more seats than the class holds`);
      }
    } finally {
      await release(h);
    }
  },

  'calendars.seats.book.ac3': async ({ h, expect }) => {
    try {
      const cal = await spin(h, expect);
      await fill(h, expect, cal.id, START, 11);
      const text = refused(
        expect,
        await requestAt(visitor(h), cal.id, person('Cy'), CLASS_DAY, '10:00', LONDON, { seats: 2 }),
        'invalid_input',
        'Cy asking for two seats',
        'seats',
      );
      mentions(expect, text, ['1'], 'saying 1 seat is left');
      expect.equal(await seatsBooked(h, expect, cal.id, CLASS_DAY), 11, 'no seat is booked');
    } finally {
      await release(h);
    }
  },

  'calendars.seats.book.ac4': async ({ h, expect }) => {
    try {
      const date = freshSaturday();
      const start = instant(date, '10:00', LONDON);
      const cal = await spin(h, expect);
      await fill(h, expect, cal.id, start, 3);
      const before = await seatsLeft(h, expect, cal.id, date, start);
      const a = await ada(h, expect);
      await withRole(h, USER, NO_CREATE, async () => {
        forbidden(expect, await requestAt(rest(h, USER), cal.id, { contactId: a.id }, date, '10:00', LONDON), 'booking without create in Calendars');
      });
      expect.equal(await seatsLeft(h, expect, cal.id, date, start), before, 'the seat count is unchanged');
    } finally {
      await release(h);
    }
  },

  'calendars.seats.book.ac5': async ({ h, expect }) => {
    try {
      const date = freshSaturday();
      const start = instant(date, '10:00', LONDON);
      const cal = await spin(h, expect);
      await fill(h, expect, cal.id, start, 8);
      const guests = [
        { name: 'Grace Hopper', email: 'grace@example.com' },
        { name: 'Alan Turing', email: 'alan@example.com' },
      ];
      const booked = track(
        shaped(
          expect,
          K.BookingCreate,
          await requestAt(visitor(h), cal.id, person('Ada'), date, '10:00', LONDON, { seats: 3, guests }),
          'Ada booking with two guests',
        ),
      );
      expect.equal(booked.seats, 3, 'one booking holds 3 seats');
      expect.equal(booked.guests.map((g) => g.email).sort(), ['alan@example.com', 'grace@example.com'], 'with both guests on it');
      expect.equal(await seatsLeft(h, expect, cal.id, date, start), 1, '1 seat is left');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
