// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, EVERY_DAY, K, KIM, USER, WEEKDAYS, ada, allDay, calendar, call, done, forbidden, freshDay, hours, local, mentions, oneUser, refused, release,
  rest, sameAt, slotsOn, undoLast, userId, workHours,
} from '../_support/calendars.ts';
import { bookAt, byAssistant, times } from './helpers-setup.ts';

const LONDON = 'Europe/London';
const KOLKATA = 'Asia/Kolkata';
const NEW_YORK = 'America/New_York';
const MON_TO_SAT = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export const uses: BindingFile['uses'] = {
  'calendars.availability.set.ac1': ['calendars.create', 'calendars.slots.list'],
  'calendars.availability.set.ac2': ['calendars.create', 'calendars.slots.list'],
  'calendars.availability.set.ac3': ['calendars.create', 'calendars.slots.list'],
  'calendars.availability.set.ac4': ['calendars.create', 'calendars.get'],
  'calendars.availability.set.ac5': ['calendars.create', 'calendars.slots.list'],
  'calendars.availability.set.ac6': ['calendars.create', 'calendars.slots.list'],
  'calendars.availability.set.ac7': ['calendars.create', 'calendars.slots.list', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'],
  'calendars.availability.set.ac8': ['calendars.create', 'calendars.slots.list', 'activity-log.undo'],
  'calendars.availability.set.ac9': ['calendars.create', 'calendars.slots.list'],
};

export default {
  'calendars.availability.set.ac1': async ({ h, expect }) => {
    await workHours(h, expect, USER, allDay(KOLKATA));
    const cal = await calendar(h, expect, 'Tax review', { timeZone: KOLKATA, slotIntervalMinutes: 30, durationMinutes: 30, assignment: oneUser(h, USER) });
    await done(
      expect,
      rest(h, ADMIN),
      K.AvailabilitySet,
      { calendarId: cal.id, hours: hours(KOLKATA, MON_TO_SAT, [['09:30', '13:00'], ['14:00', '18:00']]) },
      'opening Tax review Monday to Saturday with a lunch break',
    );
    const slots = await slotsOn(h, expect, cal.id, '2027-01-12', { timeZone: KOLKATA });
    expect.equal(slots.length, 15, 'Tuesday 12 January 2027 offers 15 slots');
    sameAt(expect, slots[0]?.start, '2027-01-12T04:00:00Z', 'the first is 09:30 IST');
    sameAt(expect, slots.at(-1)?.start, '2027-01-12T12:00:00Z', 'the last is 17:30 IST');
    const local_ = times(slots, KOLKATA);
    expect.ok(!local_.includes('13:00') && !local_.includes('13:30'), `none from 13:00 to 13:30, got ${local_.join(' ')}`);
    expect.ok(local_.includes('12:30') && local_.includes('14:00'), 'slots before and after the break');
  },

  'calendars.availability.set.ac2': async ({ h, expect }) => {
    const day = freshDay(1);
    await workHours(h, expect, USER, hours(LONDON, WEEKDAYS, [['09:00', '17:00']]));
    const intro = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER) });
    const visit = await calendar(h, expect, 'Site visit', { timeZone: LONDON, assignment: oneUser(h, USER) });
    await done(expect, rest(h, USER), K.ScheduleSet, { userId: userId(h, USER), hours: hours(LONDON, WEEKDAYS, [['10:00', '16:00']]) }, 'Sam setting their own weekly hours');
    for (const cal of [intro, visit]) {
      const t = times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON }), LONDON);
      expect.equal([t[0], t.at(-1)], ['10:00', '15:30'], `${cal.name} offers Sam only from 10:00 to 16:00`);
    }
  },

  'calendars.availability.set.ac3': async ({ h, expect }) => {
    const day = freshDay(1);
    await workHours(h, expect, USER, hours(LONDON, WEEKDAYS, [['09:00', '17:00']]));
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER) });
    forbidden(
      expect,
      await call(rest(h, KIM), K.ScheduleSet, { userId: userId(h, USER), hours: hours(LONDON, WEEKDAYS, [['12:00', '13:00']]) }),
      "Kim changing Sam's weekly hours",
    );
    const t = times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON }), LONDON);
    expect.equal([t[0], t.at(-1)], ['09:00', '16:30'], "Sam's hours are unchanged");
  },

  'calendars.availability.set.ac4': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON });
    const text = refused(
      expect,
      await call(rest(h, ADMIN), K.AvailabilitySet, { calendarId: cal.id, hours: hours(LONDON, ['mon'], [['17:00', '09:00']]) }),
      'invalid_input',
      "Monday's hours ending before they start",
      'hours',
    );
    mentions(expect, text, ['Monday'], 'the error names Monday');
    const after = await done(expect, rest(h, ADMIN), K.CalendarGet, { id: cal.id }, 'reading the Calendar');
    expect.equal(after.hours, cal.hours, 'nothing changes');
  },

  'calendars.availability.set.ac5': async ({ h, expect }) => {
    await workHours(h, expect, USER, allDay(LONDON));
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER), hours: hours(LONDON, WEEKDAYS, [['09:00', '17:00']]) });
    await done(
      expect,
      rest(h, ADMIN),
      K.AvailabilitySet,
      { calendarId: cal.id, hours: hours(LONDON, WEEKDAYS, [['09:00', '17:00']], [{ date: '2027-12-24', windows: [] }]) },
      'closing Friday 24 December 2027',
    );
    expect.equal((await slotsOn(h, expect, cal.id, '2027-12-24', { timeZone: LONDON })).length, 0, '24 December offers no slots');
    for (const day of ['2027-12-23', '2027-12-27']) {
      const t = times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON }), LONDON);
      expect.equal([t.length, t[0], t.at(-1)], [16, '09:00', '16:30'], `${day} is unchanged`);
    }
  },

  'calendars.availability.set.ac6': async ({ h, expect }) => {
    await workHours(h, expect, USER, allDay(NEW_YORK));
    const cal = await calendar(h, expect, 'Night line', {
      timeZone: NEW_YORK,
      assignment: oneUser(h, USER),
      hours: hours(NEW_YORK, EVERY_DAY, [['02:30', '05:00']]),
    });
    const first = async (date: string) => (await slotsOn(h, expect, cal.id, date, { timeZone: NEW_YORK }))[0]?.start;
    const sunday = await first('2027-03-14');
    sameAt(expect, sunday, '2027-03-14T07:30:00Z', 'on 14 March it opens at 03:30 EDT');
    expect.equal(sunday ? local(sunday, NEW_YORK).time : null, '03:30', 'shown as 03:30');
    sameAt(expect, await first('2027-03-13'), '2027-03-13T07:30:00Z', 'the day before it opens at 02:30 EST');
    sameAt(expect, await first('2027-03-15'), '2027-03-15T06:30:00Z', 'the day after it opens at 02:30 EDT');
  },

  'calendars.availability.set.ac7': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      await workHours(h, expect, USER, hours(LONDON, WEEKDAYS, [['09:00', '17:00']]));
      const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER), bufferAfterMinutes: 15 });
      const a = await ada(h, expect);
      await bookAt(h, expect, cal.id, { contactId: a.id }, day, '10:00', LONDON);
      const t = times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON }), LONDON);
      expect.ok(!t.includes('10:30'), `10:30 is not offered, got ${t.join(' ')}`);
      expect.ok(t.includes('11:00'), '11:00 is');
    } finally {
      await release(h);
    }
  },

  'calendars.availability.set.ac8': async ({ h, expect }) => {
    const day = freshDay(1);
    await workHours(h, expect, USER, allDay(LONDON));
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER), hours: hours(LONDON, WEEKDAYS, [['09:00', '17:00']]) });
    await done(expect, rest(h, ADMIN), K.AvailabilitySet, { calendarId: cal.id, hours: hours(LONDON, WEEKDAYS, [['13:00', '15:00']]) }, 'changing the hours');
    expect.equal(times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON }), LONDON)[0], '13:00', 'the new hours apply');
    await undoLast(h, expect, rest(h, ADMIN), cal.id, 'undoing the change');
    const t = times(await slotsOn(h, expect, cal.id, day, { timeZone: LONDON }), LONDON);
    expect.equal([t[0], t.at(-1)], ['09:00', '16:30'], 'the old hours are back and slots follow them at once');
  },

  'calendars.availability.set.ac9': async ({ h, expect }) => {
    await workHours(h, expect, USER, allDay(LONDON));
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER), noticeMinutes: 240 });
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const list = async () => (await done(expect, rest(h, USER), K.SlotsList, { calendarId: cal.id, from: today, to: tomorrow, timeZone: 'UTC' }, 'listing the next two days')).slots;
    const soon = (s: { start: string }) => Date.parse(s.start) < Date.now() + 24 * 3_600_000;
    expect.ok((await list()).some(soon), 'with 4 hours notice, slots within 24 hours are offered');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    await done(expect, assistant.driver('mcp'), K.AvailabilitySet, { calendarId: cal.id, noticeMinutes: 24 * 60 }, 'the assistant setting 24 hours notice');
    expect.ok(!(await list()).some(soon), 'slots in the next 24 hours stop being offered');
    await byAssistant(h, expect, cal.id, assistant.grant.id, ADMIN, 'the assistant changing the notice');
  },
} satisfies Bindings;
