// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import {
  K, R, WEEKDAYS, addDays, ada, approvalOf, approved, bob, calendar, call, cast, done, freshDay, hours, mentions, oneUser, refused, release, rest, track, userId, withRole, workHours,
} from '../_support/calendars.ts';
import { FAKE_CALENDAR, fakeOf } from '../_support/fakes-workflows.ts';
import { assistantOf, zoneOf } from './helpers-booking.ts';
import { scopedKey } from '../_support/platform.ts';

const ZONE = 'Europe/London';
const BASE = ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'] as const;

export const uses = {
  'calendars.booking.list.ac1': [...BASE],
  'calendars.booking.list.ac2': [...BASE, 'users.preferences.set'],
  'calendars.booking.list.ac3': [...BASE, 'calendars.bookings.get'],
  'calendars.booking.list.ac4': [...BASE],
  'calendars.booking.list.ac5': [...BASE, 'keys.create'],
  'calendars.booking.list.ac6': [...BASE, 'calendars.connections.approval', 'calendars.connections.connect', 'calendars.connections.update', 'calendars.connections.disconnect'],
  'calendars.booking.list.ac7': [...BASE, 'approvals.get'],
};


type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function introCall(h: H, expect: E, zone = ZONE) {
  await workHours(h, expect, 'Sam', hours(zone, WEEKDAYS, [['08:00', '18:00']]));
  return calendar(h, expect, 'Intro call', { timeZone: zone, assignment: oneUser(h, 'Sam') });
}

async function bookAt(h: H, expect: E, calendarId: string, contactId: string, date: string, time: string, zone = ZONE) {
  return track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId, contactId, local: { date, time }, timeZone: zone }, `booking ${date} ${time}`));
}

export default {
  'calendars.booking.list.ac1': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const monday = freshDay(0);
      const a = await ada(h, expect);
      const b = await bob(h, expect);
      const c = await cast(h, expect, 'Cy');
      const cyBooking = await bookAt(h, expect, cal.id, c.id, monday, '10:00');
      const adaBooking = await bookAt(h, expect, cal.id, a.id, addDays(monday, 1), '10:00');
      const bobBooking = await bookAt(h, expect, cal.id, b.id, addDays(monday, 2), '10:00');
      await done(expect, rest(h, 'Sam'), K.BookingCancel, { id: cyBooking.id }, "cancelling Cy's Monday booking");
      const upcoming = await done(expect, rest(h, 'Sam'), K.BookingList, { filter: 'upcoming', calendarIds: [cal.id] }, 'the upcoming list');
      expect.equal(upcoming.bookings.map((x) => x.id), [adaBooking.id, bobBooking.id], 'Ada then Bob, in time order');
      const cancelled = await done(expect, rest(h, 'Sam'), K.BookingList, { filter: 'cancelled', calendarIds: [cal.id] }, 'the cancelled list');
      expect.equal(cancelled.bookings.map((x) => x.id), [cyBooking.id], 'Cy shows only under cancelled');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.list.ac2': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const a = await ada(h, expect);
      const date = '2027-06-15';
      const booking = await bookAt(h, expect, cal.id, a.id, date, '13:00');
      await zoneOf(h, expect, 'Kim', 'Asia/Kolkata');
      try {
        const day = await done(expect, rest(h, 'Kim'), K.BookingList, { filter: 'all', view: 'day', from: date, to: date, userIds: [userId(h, 'Sam')] }, "Kim opens Sam's day");
        const row = day.bookings.find((x) => x.id === booking.id);
        expect.equal(row?.display.timeZone, 'Asia/Kolkata', 'Kim sees her own zone');
        expect.equal(row?.display.start.time, '17:30', 'the booking shows at 17:30 IST');
      } finally {
        await zoneOf(h, expect, 'Kim', 'Europe/London');
      }
    } finally {
      await release(h);
    }
  },

  'calendars.booking.list.ac3': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const day = freshDay(1);
      const who = 'Kim';
      const a = await ada(h, expect, { ownerId: userId(h, who) });
      const b = await bob(h, expect, { ownerId: userId(h, 'Sam') });
      const adaBooking = await bookAt(h, expect, cal.id, a.id, day, '10:00');
      const bobBooking = await bookAt(h, expect, cal.id, b.id, day, '11:00');
      await withRole(h, who, 'assigned', async () => {
        const list = await done(expect, rest(h, who), K.BookingList, { filter: 'all', calendarIds: [cal.id], from: day, to: day }, 'they list bookings');
        expect.equal(list.bookings.map((x) => x.id), [adaBooking.id], "only Ada's booking shows");
        refused(expect, await call(rest(h, who), K.BookingGet, { id: bobBooking.id }), 'not_found', "Bob's booking by id");
      });
    } finally {
      await release(h);
    }
  },

  'calendars.booking.list.ac4': async ({ h, expect }) => {
    const text = refused(expect, await call(rest(h, 'Sam'), K.BookingList, { filter: 'all', from: '2027-05-10', to: '2027-05-01' }), 'invalid_input', 'a range ending before it starts', 'to');
    mentions(expect, text, ['before'], 'the error says the range ends before it starts');
  },

  'calendars.booking.list.ac5': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const a = await ada(h, expect);
      const acme = await bookAt(h, expect, cal.id, a.id, freshDay(3), '11:00');
      const key = await scopedKey(h, expect, { calendars: ['view'] }, { subAccount: 'Birch' });
      const listed = await done(expect, key.driver, K.BookingList, { filter: 'all' }, "the Birch key listing bookings over REST");
      expect.ok(!listed.bookings.some((x) => x.id === acme.id || x.calendarId === cal.id), "none of Acme's bookings is returned");
    } finally {
      await release(h);
    }
  },

  'calendars.booking.list.ac6': async ({ h, expect }) => {
    const madrid = 'Europe/Madrid';
    await workHours(h, expect, 'Sam', hours(madrid, WEEKDAYS, [['09:00', '19:00']]));
    const fake = fakeOf(h, 'calendar');
    const { code, state } = await approved(expect, rest(h, 'Sam'), FAKE_CALENDAR, 'calendar');
    const connection = await done(expect, rest(h, 'Sam'), K.ConnectionConnect, { provider: FAKE_CALENDAR, kind: 'calendar', code, state }, 'Sam connects the fake outside calendar');
    try {
      await done(expect, rest(h, 'Sam'), K.ConnectionUpdate, { id: connection.id, calendars: connection.calendars.map((c, i) => ({ id: c.id, blocks: true, receivesBookings: i === 0 })) }, 'it blocks his time');
      await fake.addEvent(userId(h, 'Sam'), { title: 'Dentist', start: '2027-05-12T13:00:00Z', end: '2027-05-12T14:00:00Z', busy: true });
      const day = await done(expect, rest(h, 'Kim'), K.BookingList, { filter: 'all', view: 'day', from: '2027-05-12', to: '2027-05-12', userIds: [userId(h, 'Sam')], timeZone: madrid }, "Kim opens Sam's day");
      const block = day.busy.find((x) => Date.parse(x.start) === Date.parse('2027-05-12T13:00:00Z'));
      expect.ok(block, '15:00 shows as busy');
      expect.equal(block?.title ?? null, null, 'with no title or details');
      expect.ok(!JSON.stringify(day).includes('Dentist'), 'nothing of the event shows to Kim');
    } finally {
      await call(rest(h, 'Sam'), K.ConnectionDisconnect, { id: connection.id });
    }
  },

  'calendars.booking.list.ac7': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const day = freshDay(2);
      const a = await ada(h, expect);
      await bookAt(h, expect, cal.id, a.id, day, '10:00');
      const { d } = assistantOf(h, 'Sam');
      const approvalId = approvalOf(expect, await call(d, K.BookingExport, { filter: 'all', columns: [] }), 'the assistant exports every booking');
      const approval = await done(expect, rest(h, 'Acme Admin'), R.ApprovalGet, { id: approvalId }, 'reading the approval');
      expect.equal(approval.status, 'waiting', 'the export waits for a person, and no file exists until someone approves');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
