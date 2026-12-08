// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, K, KIM, NO_CREATE, NO_SETTINGS, USER, WEEKDAYS, ada, bob, busyWith, calendar, call, cast, done, forbidden, freshDay, getBooking, getCalendar,
  hours, local, oneUser, refused, release, resource, rest, sameAt, shaped, slotsOn, userId, visitor, withRole, workHours,
} from '../_support/calendars.ts';
import { bookAt, requestAt, times } from './helpers-setup.ts';
import { ident } from '../_support/steps.ts';

const LONDON = 'Europe/London';
const BERLIN = 'Europe/Berlin';
const CHICAGO = 'America/Chicago';
const RR_DAY = '2027-06-15';
const COLOUR_DAY = '2027-07-20';

export const uses: BindingFile['uses'] = {
  'calendars.round-robin.assign.ac1': ['calendars.create', 'calendars.schedules.set', 'calendars.bookings.cancel'],
  'calendars.round-robin.assign.ac2': ['calendars.create', 'calendars.schedules.set', 'calendars.slots.list'],
  'calendars.round-robin.assign.ac3': ['calendars.create', 'calendars.get'],
  'calendars.round-robin.assign.ac4': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.round-robin.assign.ac5': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.get', 'calendars.bookings.cancel'],
  'calendars.round-robin.assign.ac6': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.collective.book.ac1': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.collective.book.ac2': ['calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.collective.book.ac3': [
    'calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel',
  ],
  'calendars.collective.book.ac4': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.collective.book.ac5': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list'],
};

const local9to5 = (zone: string) => hours(zone, WEEKDAYS, [['09:00', '17:00']]);

async function discovery(h: Harness, expect: Expect, options: { adminDays?: typeof WEEKDAYS; bookerPicks?: boolean; zones?: boolean } = {}) {
  const zones = options.zones ?? true;
  await workHours(h, expect, USER, local9to5(zones ? 'America/New_York' : LONDON));
  await workHours(h, expect, KIM, local9to5(LONDON));
  await workHours(h, expect, ADMIN, hours(zones ? 'Asia/Kolkata' : LONDON, options.adminDays ?? WEEKDAYS, [['09:00', '17:00']]));
  return calendar(h, expect, 'Discovery call', {
    timeZone: LONDON,
    assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM), userId(h, ADMIN)], bookerPicks: options.bookerPicks ?? false },
  });
}

async function colourDay(h: Harness, expect: Expect, rooms: boolean) {
  await workHours(h, expect, USER, local9to5(CHICAGO));
  await workHours(h, expect, KIM, hours(CHICAGO, WEEKDAYS, [['09:00', '15:00']]));
  const other = await calendar(h, expect, 'Site visit', { timeZone: CHICAGO, durationMinutes: 60, slotIntervalMinutes: 60, assignment: oneUser(h, USER) });
  const b = await bob(h, expect);
  await bookAt(h, expect, other.id, { contactId: b.id }, COLOUR_DAY, '10:00', CHICAGO);
  let room1: string | null = null;
  let room2: string | null = null;
  if (rooms) {
    room1 = (await resource(h, expect, 'Room 1', CHICAGO, hours(CHICAGO, WEEKDAYS, [['08:00', '18:00']]))).id;
    room2 = (await resource(h, expect, 'Room 2', CHICAGO, hours(CHICAGO, WEEKDAYS, [['08:00', '18:00']], [{ date: COLOUR_DAY, windows: [{ opens: '13:00', closes: '18:00' }] }]))).id;
    const hire = await calendar(h, expect, 'Room hire', { timeZone: CHICAGO, durationMinutes: 60, slotIntervalMinutes: 60, resources: { pick: 'all', resourceIds: [room1] } });
    const cy = await cast(h, expect, 'Cy');
    await bookAt(h, expect, hire.id, { contactId: cy.id }, COLOUR_DAY, '11:00', CHICAGO);
  }
  const colour = await calendar(h, expect, 'Colour consultation', {
    timeZone: CHICAGO,
    durationMinutes: 60,
    slotIntervalMinutes: 60,
    assignment: { mode: 'collective', userIds: [userId(h, USER), userId(h, KIM)] },
    resources: rooms && room1 && room2 ? { pick: 'one-of', resourceIds: [room1, room2] } : null,
  });
  return { colour, room1, room2 };
}

const ada_ = (h: Harness) => ({ person: { firstName: 'Ada', email: ident(h, 'ada@example.com') } });

export default {
  'calendars.round-robin.assign.ac1': async ({ h, expect }) => {
    try {
      const cal = await discovery(h, expect);
      const order: [string, string][] = [['14:00', KIM], ['16:00', USER], ['11:00', ADMIN], ['15:30', KIM]];
      const made = [];
      for (const [time, who] of order) {
        const booked = await bookAt(h, expect, cal.id, ada_(h), RR_DAY, time, BERLIN, { d: visitor(h) });
        expect.equal(booked.userIds, [userId(h, who)], `${time} CEST goes to ${who}`);
        expect.equal(booked.timeZone, BERLIN, `${time} CEST stores 'Europe/Berlin'`);
        made.push(booked);
      }
      const second = made[1];
      expect.equal(second ? local(second.start, 'America/New_York').time : null, '10:00', 'Sam sees the second at 10:00 EDT');
      sameAt(expect, second?.start, '2027-06-15T14:00:00Z', 'which is 14:00 UTC');
    } finally {
      await release(h);
    }
  },

  'calendars.round-robin.assign.ac2': async ({ h, expect }) => {
    const cal = await discovery(h, expect);
    const t = times(await slotsOn(h, expect, cal.id, RR_DAY, { timeZone: BERLIN }, visitor(h)), BERLIN);
    const expected = Array.from({ length: 35 }, (_, i) => {
      const minutes = 5 * 60 + 30 + i * 30;
      return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    });
    expect.equal(t, expected, 'slots run every half hour from 05:30 to 22:30 CEST');
  },

  'calendars.round-robin.assign.ac3': async ({ h, expect }) => {
    await workHours(h, expect, USER, local9to5(LONDON));
    await workHours(h, expect, KIM, local9to5(LONDON));
    const cal = await calendar(h, expect, 'Discovery call', { timeZone: LONDON, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM)] } });
    await withRole(h, USER, NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, USER), K.CalendarUpdate, { id: cal.id, assignment: { mode: 'round-robin', userIds: [userId(h, USER)] } }), 'removing Kim from the pool');
    });
    expect.equal((await getCalendar(h, expect, cal.id)).assignment.userIds.length, 2, 'the pool is unchanged');
  },

  'calendars.round-robin.assign.ac4': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      const cal = await discovery(h, expect, { adminDays: ['mon', 'wed', 'thu', 'fri'], zones: false });
      const b = await bob(h, expect);
      const cy = await cast(h, expect, 'Cy');
      const first = await bookAt(h, expect, cal.id, { contactId: b.id }, day, '10:00', LONDON);
      const second = await bookAt(h, expect, cal.id, { contactId: cy.id }, day, '10:00', LONDON);
      expect.equal([...first.userIds, ...second.userIds].sort(), [userId(h, USER), userId(h, KIM)].sort(), 'Sam and Kim are both booked at 10:00');
      const a = await ada(h, expect);
      refused(expect, await requestAt(rest(h, USER), cal.id, { contactId: a.id }, day, '10:00', LONDON), 'invalid_input', 'booking 10:00 through REST with nobody free');
      const list = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'upcoming', calendarIds: [cal.id], from: day, to: day, timeZone: LONDON }, 'listing the day');
      expect.equal(list.bookings.filter((x) => x.status !== 'cancelled').length, 2, 'nothing is written');
    } finally {
      await release(h);
    }
  },

  'calendars.round-robin.assign.ac5': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      await workHours(h, expect, USER, local9to5(LONDON));
      await workHours(h, expect, KIM, local9to5(LONDON));
      await workHours(h, expect, ADMIN, local9to5(LONDON));
      const cal = await calendar(h, expect, 'Discovery call', { timeZone: LONDON, assignment: { mode: 'round-robin', userIds: [userId(h, KIM)] } });
      const kims = [];
      for (const time of ['10:00', '11:00', '12:00']) kims.push(await bookAt(h, expect, cal.id, { contactId: (await ada(h, expect)).id }, day, time, LONDON));
      expect.ok(kims.every((x) => x.userIds[0] === userId(h, KIM)), 'Kim has 3 future bookings on Discovery call');
      const admin = rest(h, ADMIN);
      await done(expect, admin, K.CalendarUpdate, { id: cal.id, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM), userId(h, ADMIN)] } }, 'adding Sam and the Admin');
      await done(expect, admin, K.CalendarUpdate, { id: cal.id, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, ADMIN)] } }, 'removing Kim from the pool');
      for (const kept of kims) {
        const now = await getBooking(h, expect, kept.id, ADMIN);
        expect.equal([now.status, now.userIds], ['booked', [userId(h, KIM)]], 'Kim keeps the booking');
      }
      const later = freshDay(2);
      for (const time of ['10:00', '11:00', '12:00']) {
        const next = await bookAt(h, expect, cal.id, { contactId: (await bob(h, expect)).id }, later, time, LONDON);
        expect.ok(!next.userIds.includes(userId(h, KIM)), `the new ${time} booking goes to Sam or the Admin`);
      }
    } finally {
      await release(h);
    }
  },

  'calendars.round-robin.assign.ac6': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, local9to5(LONDON));
      await workHours(h, expect, KIM, local9to5(LONDON));
      const cal = await calendar(h, expect, 'Discovery call', { timeZone: LONDON, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM)], bookerPicks: true } });
      const earlier = freshDay(1);
      for (const time of ['10:00', '11:00']) await bookAt(h, expect, cal.id, { contactId: (await bob(h, expect)).id }, earlier, time, LONDON, {}, { userId: userId(h, USER) });
      const day = freshDay(2);
      const picked = shaped(
        expect,
        K.BookingCreate,
        await requestAt(visitor(h), cal.id, ada_(h), day, '10:00', LONDON, { userId: userId(h, USER) }),
        'the booker picking Sam',
      );
      expect.equal(picked.userIds, [userId(h, USER)], 'Sam is booked although Kim has fewer bookings');
    } finally {
      await release(h);
    }
  },

  'calendars.collective.book.ac1': async ({ h, expect }) => {
    try {
      const { colour } = await colourDay(h, expect, false);
      const t = times(await slotsOn(h, expect, colour.id, COLOUR_DAY, { timeZone: CHICAGO }, visitor(h)), CHICAGO);
      expect.equal(t, ['09:00', '11:00', '12:00', '13:00', '14:00'], '09:00 and 11:00 to 14:00 are offered; 10:00, 15:00 and 16:00 are not');
    } finally {
      await release(h);
    }
  },

  'calendars.collective.book.ac2': async ({ h, expect }) => {
    try {
      const { colour, room1 } = await colourDay(h, expect, true);
      const slots = await slotsOn(h, expect, colour.id, COLOUR_DAY, { timeZone: CHICAGO }, visitor(h));
      expect.equal(times(slots, CHICAGO), ['09:00', '12:00', '13:00', '14:00'], '11:00 is no longer offered; 09:00 and 12:00 to 14:00 still are');
      expect.ok(slots.every((s) => s.resourceIds.length === 1 && s.resourceIds[0] === room1), "each with 'Room 1'");
    } finally {
      await release(h);
    }
  },

  'calendars.collective.book.ac3': async ({ h, expect }) => {
    try {
      const { colour, room1 } = await colourDay(h, expect, true);
      const b = await bob(h, expect);
      const a = await ada(h, expect);
      const [first, second] = await Promise.all([
        requestAt(rest(h, USER), colour.id, { contactId: a.id }, COLOUR_DAY, '13:00', CHICAGO),
        requestAt(rest(h, KIM), colour.id, { contactId: b.id }, COLOUR_DAY, '13:00', CHICAGO),
      ]);
      expect.equal([first, second].filter((o) => o.ok).length, 1, 'one request is booked and the other refused; neither deadlocks');
      const won = shaped(expect, K.BookingCreate, first.ok ? first : second, 'the booking made');
      expect.equal([[...won.userIds].sort(), won.resourceIds], [[userId(h, USER), userId(h, KIM)].sort(), [room1]], "it has Sam, Kim and 'Room 1' together");
      for (const who of [USER, KIM]) {
        const at13 = (await busyWith(h, expect, who, COLOUR_DAY)).filter((x) => Date.parse(x.start) === Date.parse('2027-07-20T18:00:00Z'));
        expect.equal(at13.length, 1, `${who} is booked once at 13:00; no partial booking exists`);
      }
    } finally {
      await release(h);
    }
  },

  'calendars.collective.book.ac4': async ({ h, expect }) => {
    try {
      const { colour } = await colourDay(h, expect, false);
      const a = await ada(h, expect);
      refused(expect, await requestAt(rest(h, USER), colour.id, { contactId: a.id }, COLOUR_DAY, '10:00', CHICAGO), 'invalid_input', 'booking 10:00 while Sam is busy');
      const kimAt10 = (await busyWith(h, expect, KIM, COLOUR_DAY)).filter((x) => Date.parse(x.start) === Date.parse('2027-07-20T15:00:00Z'));
      expect.equal(kimAt10.length, 0, 'Kim is not booked either');
    } finally {
      await release(h);
    }
  },

  'calendars.collective.book.ac5': async ({ h, expect }) => {
    try {
      const { colour } = await colourDay(h, expect, false);
      const a = await ada(h, expect);
      await withRole(h, USER, NO_CREATE, async () => {
        forbidden(expect, await requestAt(rest(h, USER), colour.id, { contactId: a.id }, COLOUR_DAY, '09:00', CHICAGO), 'booking without create in Calendars');
      });
      const list = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'all', calendarIds: [colour.id] }, 'listing the Calendar');
      expect.equal(list.bookings.length, 0, 'nothing is written');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
