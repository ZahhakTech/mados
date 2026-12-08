// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, BIRCH_USER, K, MISSING, NO_CREATE, NO_SETTINGS, USER, WEEKDAYS, ada, bob, calendar, call, done, entries, forbidden, freshDay, hours, loggedBy,
  many, oneUser, refused, release, resource, rest, sameAt, shaped, slotsOn, undoLast, userId, visitor, withRole, workHours,
} from '../_support/calendars.ts';
import { bookAt, requestAt, times } from './helpers-setup.ts';

const CHICAGO = 'America/Chicago';
const DUBAI = 'Asia/Dubai';
const SALON_DAY = '2027-02-10';
const BIRCH_ADMIN_ = 'Birch Admin';

export const uses: BindingFile['uses'] = {
  'calendars.resource.manage.ac1': ['calendars.create'],
  'calendars.resource.manage.ac2': ['calendars.resources.list'],
  'calendars.resource.manage.ac3': ['calendars.resources.list'],
  'calendars.resource.manage.ac4': ['calendars.resources.get'],
  'calendars.resource.manage.ac5': ['calendars.create', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'],
  'calendars.resource.manage.ac6': ['calendars.resources.list', 'activity-log.undo'],
  'calendars.resource.book.ac1': ['calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.resource.book.ac2': ['calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.resource.book.ac3': [
    'calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel',
  ],
  'calendars.resource.book.ac4': ['calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.resource.book.ac5': ['calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.cancel'],
  'calendars.resource.book.ac6': [
    'calendars.create', 'calendars.schedules.set', 'calendars.resources.create', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel',
  ],
};

const WORK = (zone: string) => hours(zone, WEEKDAYS, [['09:00', '18:00']]);
const OPEN = (zone: string) => hours(zone, WEEKDAYS, [['08:00', '20:00']]);

async function resourcesNamed(h: Harness, expect: Expect, name: string) {
  return (await done(expect, rest(h, ADMIN), K.ResourceList, {}, 'listing Resources')).resources.filter((r) => r.name === name && r.deletedAt === null);
}

async function salon(h: Harness, expect: Expect, withHaircut: boolean) {
  const birch = { subAccount: 'Birch' };
  await workHours(h, expect, 'Lee', WORK(DUBAI), 'Birch');
  await workHours(h, expect, BIRCH_ADMIN_, WORK(DUBAI), 'Birch');
  const chair1 = await resource(h, expect, 'Chair 1', DUBAI, OPEN(DUBAI), { who: BIRCH_ADMIN_, ...birch });
  const chair2 = await resource(h, expect, 'Chair 2', DUBAI, OPEN(DUBAI), { who: BIRCH_ADMIN_, ...birch });
  const chairs = { pick: 'one-of' as const, resourceIds: [chair1.id, chair2.id] };
  const haircut = await calendar(
    h,
    expect,
    'Haircut',
    { timeZone: DUBAI, durationMinutes: 45, slotIntervalMinutes: 15, assignment: { mode: 'round-robin', userIds: [userId(h, 'Lee'), userId(h, BIRCH_ADMIN_)] }, resources: chairs },
    birch,
  );
  const rental = await calendar(h, expect, 'Chair rental', { timeZone: DUBAI, durationMinutes: 60, slotIntervalMinutes: 30, resources: chairs }, birch);
  const [renter = ''] = await many(h, expect, 1, () => ({}), 'Birch');
  const rented = await bookAt(h, expect, rental.id, { contactId: renter }, SALON_DAY, '10:00', DUBAI, { who: BIRCH_USER, subAccount: 'Birch' }, { durationMinutes: 240 });
  expect.equal(rented.resourceIds, [chair1.id], "'Chair 1' is rented 10:00 to 14:00");
  const [zygmunt = ''] = await many(h, expect, 1, () => ({ firstName: 'Zygmunt' }), 'Birch');
  const cut = withHaircut ? await bookAt(h, expect, haircut.id, { contactId: zygmunt }, SALON_DAY, '10:00', DUBAI, { who: BIRCH_USER, subAccount: 'Birch' }) : null;
  return { chair1, chair2, haircut, rental, zygmunt, cut };
}

const birchUser = (h: Harness) => rest(h, BIRCH_USER, 'Birch');

export default {
  'calendars.resource.manage.ac1': async ({ h, expect }) => {
    const room = await resource(h, expect, 'Room 1', CHICAGO, WORK(CHICAGO));
    expect.equal([room.name, room.timeZone, room.hours.weekly.map((d) => d.day)], ['Room 1', CHICAGO, WEEKDAYS], 'the Resource exists with those hours');
    const cal = await calendar(h, expect, 'Colour consultation', { timeZone: CHICAGO, resources: { pick: 'one-of', resourceIds: [room.id] } });
    expect.equal(cal.resources?.resourceIds, [room.id], 'it can be named on an Acme Calendar');
    await loggedBy(h, expect, room.id, ADMIN, 'adding Room 1');
    expect.equal((await entries(h, room.id)).length, 1, 'in one Activity log entry');
  },

  'calendars.resource.manage.ac2': async ({ h, expect }) => {
    const name = `Room ${freshDay()}`;
    await withRole(h, USER, NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, USER), K.ResourceCreate, { name, timeZone: CHICAGO, hours: WORK(CHICAGO) }), 'adding a Resource without manage settings');
    });
    expect.equal((await resourcesNamed(h, expect, name)).length, 0, 'nothing is written');
  },

  'calendars.resource.manage.ac3': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, ADMIN), K.ResourceList, {}, 'listing Resources')).resources.length;
    refused(expect, await call(rest(h, ADMIN), K.ResourceCreate, { name: '', timeZone: CHICAGO, hours: WORK(CHICAGO) }), 'invalid_input', 'a Resource with no name', 'name');
    expect.equal((await done(expect, rest(h, ADMIN), K.ResourceList, {}, 'listing Resources')).resources.length, before, 'nothing is written');
  },

  'calendars.resource.manage.ac4': async ({ h, expect }) => {
    const room = await resource(h, expect, 'Room 1', CHICAGO, WORK(CHICAGO));
    const lee = rest(h, 'Lee', 'Birch');
    const theirs = await call(lee, K.ResourceGet, { id: room.id });
    const none = await call(lee, K.ResourceGet, { id: MISSING });
    refused(expect, theirs, 'not_found', "Lee fetching Acme's Room 1");
    refused(expect, none, 'not_found', 'an id that never existed');
    expect.equal(theirs.ok ? null : theirs.error.message, none.ok ? null : none.error.message, 'exactly as for an id that never existed');
  },

  'calendars.resource.manage.ac5': async ({ h, expect }) => {
    try {
      const room = await resource(h, expect, 'Room 1', CHICAGO, WORK(CHICAGO));
      const hire = await calendar(h, expect, 'Room hire', { timeZone: CHICAGO, durationMinutes: 60, slotIntervalMinutes: 60, resources: { pick: 'all', resourceIds: [room.id] } });
      const a = await ada(h, expect);
      await bookAt(h, expect, hire.id, { contactId: a.id }, freshDay(1), '10:00', CHICAGO, { who: ADMIN });
      await done(expect, rest(h, ADMIN), K.ResourceDelete, { id: room.id }, 'deleting a Resource with a booking next week');
      expect.equal((await resourcesNamed(h, expect, 'Room 1')).some((r) => r.id === room.id), false, 'Room 1 goes to the trash');
    } finally {
      await release(h);
    }
  },

  'calendars.resource.manage.ac6': async ({ h, expect }) => {
    const room = await resource(h, expect, 'Room 1', CHICAGO, WORK(CHICAGO));
    await done(expect, rest(h, ADMIN), K.ResourceUpdate, { id: room.id, name: 'Studio' }, "renaming it 'Studio'");
    await undoLast(h, expect, rest(h, ADMIN), room.id, 'undoing the rename');
    const now = (await done(expect, rest(h, ADMIN), K.ResourceList, {}, 'listing Resources')).resources.find((r) => r.id === room.id);
    expect.equal(now?.name, 'Room 1', "it is called 'Room 1' again");
  },

  'calendars.resource.book.ac1': async ({ h, expect }) => {
    try {
      const { chair2, cut } = await salon(h, expect, true);
      expect.ok(cut, 'the haircut is booked');
      sameAt(expect, cut?.start, '2027-02-10T06:00:00Z', 'from 06:00 UTC');
      sameAt(expect, cut?.end, '2027-02-10T06:45:00Z', 'to 06:45 UTC');
      expect.equal(cut?.userIds.length, 1, 'with one stylist');
      expect.ok([userId(h, 'Lee'), userId(h, BIRCH_ADMIN_)].includes(cut?.userIds[0] ?? ''), 'Lee or the Admin of Birch');
      expect.equal(cut?.resourceIds, [chair2.id], "and 'Chair 2'");
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },

  'calendars.resource.book.ac2': async ({ h, expect }) => {
    try {
      const { haircut } = await salon(h, expect, true);
      const t = times(await slotsOn(h, expect, haircut.id, SALON_DAY, { timeZone: DUBAI }, visitor(h, 'Birch')), DUBAI);
      expect.ok(!t.includes('10:00'), `10:00 is not offered because no chair is left, got ${t.join(' ')}`);
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },

  'calendars.resource.book.ac3': async ({ h, expect }) => {
    try {
      const { rental, zygmunt } = await salon(h, expect, true);
      refused(expect, await requestAt(birchUser(h), rental.id, { contactId: zygmunt }, SALON_DAY, '10:30', DUBAI, { durationMinutes: 60 }), 'invalid_input', "renting 'Chair 2' from 10:30 to 11:30");
      const list = await done(expect, rest(h, BIRCH_ADMIN_, 'Birch'), K.BookingList, { filter: 'upcoming', calendarIds: [rental.id], from: SALON_DAY, to: SALON_DAY, timeZone: DUBAI }, 'listing the rentals');
      expect.equal(list.bookings.filter((b) => b.status !== 'cancelled').length, 1, 'nothing is written');
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },

  'calendars.resource.book.ac4': async ({ h, expect }) => {
    try {
      const { haircut, rental, cut } = await salon(h, expect, true);
      if (!cut) throw new Error('the haircut was not booked');
      await done(expect, birchUser(h), K.BookingCancel, { id: cut.id }, "cancelling Zygmunt's haircut");
      const cuts = times(await slotsOn(h, expect, haircut.id, SALON_DAY, { timeZone: DUBAI }, visitor(h, 'Birch')), DUBAI);
      const rents = times(await slotsOn(h, expect, rental.id, SALON_DAY, { timeZone: DUBAI, durationMinutes: 60 }, visitor(h, 'Birch')), DUBAI);
      expect.ok(cuts.includes('10:00'), "'Haircut' offers 10:00 again: the stylist and 'Chair 2' are freed together");
      expect.ok(rents.includes('10:00'), "'Chair rental' offers 10:00 again");
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },

  'calendars.resource.book.ac5': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      await workHours(h, expect, USER, WORK(CHICAGO));
      const room1 = await resource(h, expect, 'Room 1', CHICAGO, OPEN(CHICAGO));
      const room2 = await resource(h, expect, 'Room 2', CHICAGO, OPEN(CHICAGO));
      const colour = await calendar(h, expect, 'Colour consultation', {
        timeZone: CHICAGO,
        durationMinutes: 60,
        slotIntervalMinutes: 60,
        assignment: oneUser(h, USER),
        resources: { pick: 'one-of', resourceIds: [room1.id, room2.id] },
      });
      const hire = await calendar(h, expect, 'Room hire', { timeZone: CHICAGO, durationMinutes: 60, slotIntervalMinutes: 60, resources: { pick: 'all', resourceIds: [room1.id] } });
      const a = await ada(h, expect);
      const b = await bob(h, expect);
      const [rent, consult] = await Promise.all([
        requestAt(rest(h, ADMIN), hire.id, { contactId: b.id }, day, '14:00', CHICAGO),
        requestAt(rest(h, USER), colour.id, { contactId: a.id }, day, '14:00', CHICAGO),
      ]);
      const rooms = [rent, consult].flatMap((o) => (o.ok ? shaped(expect, K.BookingCreate, o, 'a booking').resourceIds : []));
      expect.equal(rooms.filter((r) => r === room1.id).length <= 1, true, "neither books 'Room 1' twice");
      if (rent.ok) {
        const c = shaped(expect, K.BookingCreate, consult, 'the consultation, booked although the hire won Room 1');
        expect.equal(c.resourceIds, [room2.id], "the hire won, so the consultation gets 'Room 2'");
      }
    } finally {
      await release(h);
    }
  },

  'calendars.resource.book.ac6': async ({ h, expect }) => {
    try {
      const { rental, zygmunt } = await salon(h, expect, false);
      await withRole(h, 'Lee', NO_CREATE, async () => {
        forbidden(expect, await requestAt(rest(h, 'Lee', 'Birch'), rental.id, { contactId: zygmunt }, SALON_DAY, '15:00', DUBAI), "renting 'Chair 2' without create in Calendars");
      });
      const list = await done(expect, rest(h, BIRCH_ADMIN_, 'Birch'), K.BookingList, { filter: 'all', calendarIds: [rental.id] }, 'listing the rentals');
      expect.equal(list.bookings.length, 1, 'nothing is written beyond the existing rental');
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },
} satisfies Bindings;
