// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  K, OWNER, USER, WEEKDAYS, ada, allDay, bob, calendar, call, done, freshDay, hours, local, oneUser, refused, release, rest, same, sameAt,
  slotsOn, visitor, workHours,
} from '../_support/calendars.ts';
import { bookAt, times } from './helpers-setup.ts';
import { scopedKey } from '../_support/platform.ts';
import { MISSING } from '../_support/steps.ts';

const KOLKATA = 'Asia/Kolkata';
const NEW_YORK = 'America/New_York';
const LONDON = 'Europe/London';
const MON_TO_SAT = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export const uses: BindingFile['uses'] = {
  'calendars.slots.list.ac1': ['calendars.create', 'calendars.schedules.set'],
  'calendars.slots.list.ac2': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'],
  'calendars.slots.list.ac3': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'],
  'calendars.slots.list.ac4': ['calendars.create', 'calendars.schedules.set', 'calendars.update'],
  'calendars.slots.list.ac5': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'],
  'calendars.slots.list.ac6': ['calendars.create'],
  'calendars.slots.list.ac7': ['calendars.create'],
  'calendars.slots.list.ac8': ['calendars.create', 'keys.create'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'calendars.slots.list.ac1': async ({ h, expect }) => {
    await workHours(h, expect, USER, allDay(KOLKATA));
    const cal = await calendar(h, expect, 'Tax review', {
      timeZone: KOLKATA,
      assignment: oneUser(h, USER),
      hours: hours(KOLKATA, MON_TO_SAT, [['09:30', '13:00'], ['14:00', '18:00']]),
    });
    const slots = await slotsOn(h, expect, cal.id, '2027-01-11', { timeZone: NEW_YORK }, visitor(h));
    const last = slots.slice(-2);
    expect.equal(last.map((s) => s.local.time), ['23:00', '23:30'], 'the New York day ends with 23:00 and 23:30 EST');
    expect.ok(last.every((s) => s.local.date === '2027-01-11' && s.local.offset === '-05:00'), 'shown on Monday 11 January in EST');
    sameAt(expect, last[0]?.start, '2027-01-12T04:00:00Z', '23:00 EST is 04:00 UTC');
    expect.ok(last.every((s) => local(s.start, KOLKATA).date === '2027-01-12'), "both are Tuesday morning in the Calendar's zone");
  },

  'calendars.slots.list.ac2': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, allDay(NEW_YORK));
      const cal = await calendar(h, expect, 'Van hire', { timeZone: NEW_YORK, durationMinutes: 60, slotIntervalMinutes: 60, assignment: oneUser(h, USER), hours: allDay(NEW_YORK) });
      const slots = await slotsOn(h, expect, cal.id, '2027-03-14', { timeZone: NEW_YORK });
      const t = times(slots, NEW_YORK);
      const expected = ['00:00', '01:00', ...Array.from({ length: 21 }, (_, i) => `${String(i + 3).padStart(2, '0')}:00`)];
      expect.equal(t, expected, '23 slots: 00:00, 01:00, then 03:00 to 23:00');
      const a = await ada(h, expect);
      refused(
        expect,
        await call(rest(h, USER), K.BookingCreate, { calendarId: cal.id, contactId: a.id, local: { date: '2027-03-14', time: '02:30' }, timeZone: NEW_YORK }),
        'invalid_input',
        'booking 02:30, a time that does not exist',
        'local',
      );
    } finally {
      await release(h);
    }
  },

  'calendars.slots.list.ac3': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, allDay(NEW_YORK));
      const cal = await calendar(h, expect, 'Van hire', { timeZone: NEW_YORK, durationMinutes: 60, slotIntervalMinutes: 60, assignment: oneUser(h, USER), hours: allDay(NEW_YORK) });
      const slots = await slotsOn(h, expect, cal.id, '2027-11-07', { timeZone: NEW_YORK });
      expect.equal(slots.length, 25, '25 slots are offered');
      const ones = slots.filter((s) => s.local.time === '01:00');
      expect.equal(ones.length, 2, '01:00 is listed twice');
      expect.ok(ones.some((s) => same(s.start, '2027-11-07T05:00:00Z') && s.local.offset === '-04:00'), '01:00 EDT is 05:00 UTC');
      expect.ok(ones.some((s) => same(s.start, '2027-11-07T06:00:00Z') && s.local.offset === '-05:00'), '01:00 EST is 06:00 UTC');
      expect.ok(ones[0]?.label !== ones[1]?.label, 'each is labelled with its offset');
      const half = await calendar(h, expect, 'Van hire half hours', { timeZone: NEW_YORK, durationMinutes: 30, slotIntervalMinutes: 30, assignment: oneUser(h, USER), hours: allDay(NEW_YORK) });
      const b = await bob(h, expect);
      const booked = await bookAt(h, expect, half.id, { contactId: b.id }, '2027-11-07', '01:30', NEW_YORK);
      sameAt(expect, booked.start, '2027-11-07T05:30:00Z', '01:30 with no offset means 05:30 UTC');
    } finally {
      await release(h);
    }
  },

  'calendars.slots.list.ac4': async ({ h, expect }) => {
    const kathmandu = 'Asia/Kathmandu';
    await workHours(h, expect, USER, allDay(kathmandu));
    const cal = await calendar(h, expect, 'Tax review', { timeZone: KOLKATA, assignment: oneUser(h, USER), hours: hours(KOLKATA, MON_TO_SAT, [['09:30', '18:00']]) });
    await done(
      expect,
      rest(h, 'Acme Admin'),
      K.CalendarUpdate,
      { id: cal.id, timeZone: kathmandu, hours: hours(kathmandu, MON_TO_SAT, [['10:00', '18:00']]) },
      "moving Tax review to 'Asia/Kathmandu', opening at 10:00",
    );
    const slots = await slotsOn(h, expect, cal.id, '2027-01-12', { timeZone: kathmandu });
    sameAt(expect, slots[0]?.start, '2027-01-12T04:15:00Z', 'the first slot is 04:15 UTC');
    expect.ok(slots.every((s) => ['00', '30'].includes(s.local.time.slice(3))), `slots stay on the local half hour, got ${times(slots, kathmandu).join(' ')}`);
  },

  'calendars.slots.list.ac5': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      await workHours(h, expect, USER, hours(LONDON, WEEKDAYS, [['09:00', '17:00']]));
      const cal = await calendar(h, expect, 'Consultation', { timeZone: LONDON, durationMinutes: 30, durations: [30, 60], slotIntervalMinutes: 30, assignment: oneUser(h, USER) });
      const b = await bob(h, expect);
      await bookAt(h, expect, cal.id, { contactId: b.id }, day, '10:30', LONDON);
      const t = times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON, durationMinutes: 60 }, visitor(h)), LONDON);
      expect.ok(!t.includes('10:00'), `10:00 is not offered for 60 minutes, got ${t.join(' ')}`);
      expect.ok(t.includes('11:00'), '11:00 is');
    } finally {
      await release(h);
    }
  },

  'calendars.slots.list.ac6': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const assistant = h.assistant(OWNER, { subAccount: 'Birch' });
    const outcome = await call(assistant.driver('mcp'), K.SlotsList, { calendarId: cal.id, from: freshDay(1), to: freshDay(1) });
    refused(expect, outcome, 'not_found', "an assistant on a Birch Grant listing Acme's slots; nothing about Acme's Calendar is returned");
  },

  'calendars.slots.list.ac7': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const outcome = await call(rest(h, USER), K.SlotsList, { calendarId: cal.id, from: freshDay(1), to: freshDay(1), timeZone: 'Mars/Base' });
    refused(expect, outcome, 'invalid_input', "slots in the zone 'Mars/Base'", 'timeZone');
  },
  'calendars.slots.list.ac8': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const app = await scopedKey(h, expect, { calendars: ['view'] }, { subAccount: 'Birch' });
    const range = { from: freshDay(1), to: freshDay(1) };
    const theirs = await call(app.driver, K.SlotsList, { calendarId: cal.id, ...range });
    const never = await call(app.driver, K.SlotsList, { calendarId: MISSING, ...range });
    expect.refused(theirs, 'not_found', "Birch's App listing slots for Acme's 'Intro call'");
    const shape = (o: typeof theirs) => (o.ok ? o : { status: o.status, code: o.error.code, message: o.error.message.replaceAll(cal.id, 'ID').replaceAll(MISSING, 'ID') });
    expect.equal(shape(theirs), shape(never), 'exactly as for an id that never existed');
  },
} satisfies Bindings;
