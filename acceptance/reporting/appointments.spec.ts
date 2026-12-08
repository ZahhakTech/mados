// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { K, addDays, freshDay, release } from '../_support/calendars.ts';
import { BIRCH_ADMIN, ada, bob, clock, done, forbidden, mentions, refused, rest, userId, withRole } from '../_support/steps.ts';
import {
  ASSIGNED_REPORTING, BOOKING_TOOLS, KIM, M, USER, bookAt, bookingCalendar, bookingsOf, newContacts, row, settles, stepTag, total, utcDays, withoutReporting,
} from './helpers.ts';

const SHORT = 20_000;

export const uses: BindingFile['uses'] = {
  'reporting.appointments.report.ac1': [...BOOKING_TOOLS, 'calendars.bookings.update', 'calendars.bookings.cancel'],
  'reporting.appointments.report.ac2': [...BOOKING_TOOLS, 'calendars.bookings.reschedule', 'calendars.bookings.cancel'],
  'reporting.appointments.report.ac3': [...BOOKING_TOOLS, 'calendars.bookings.cancel'],
  'reporting.appointments.report.ac5': [...BOOKING_TOOLS, 'calendars.bookings.cancel'],
  'reporting.appointments.report.ac7': ['calendars.create', 'calendars.schedules.set'],
};

export default {
  'reporting.appointments.report.ac1': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Status week');
    const day = freshDay();
    const people = await newContacts(h, expect, 10, stepTag('appointments'));
    try {
      const booked = [];
      for (const [i, c] of people.entries()) booked.push(await bookAt(h, expect, cal.id, c.id, day, `${String(9 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`));
      const sam = rest(h, USER);
      for (const b of booked.slice(0, 7)) await done(expect, sam, K.BookingUpdate, { id: b.id, status: 'showed' }, 'marking a booking showed');
      for (const b of booked.slice(7, 9)) await done(expect, sam, K.BookingUpdate, { id: b.id, status: 'no-show' }, 'marking a booking a no-show');
      await done(expect, sam, K.BookingCancel, { id: booked[9]?.id ?? '' }, 'cancelling the tenth');
      const report = () => bookingsOf(expect, sam, cal.id, utcDays(day), { dateBy: 'appointment', breakdowns: ['status'] });
      const statuses = (result: Awaited<ReturnType<typeof report>>) => [row(result, 'status', 'showed'), row(result, 'status', 'no-show'), row(result, 'status', 'cancelled')];
      await settles(async () => (statuses(await report()).join() === '7,2,1' ? 1 : 0), (n) => n === 1, 'every status change reaches the report', SHORT).catch(() => undefined);
      expect.equal(statuses(await report()), [7, 2, 1], 'it shows 7 showed, 2 no-shows and 1 cancelled');
    } finally {
      await release(h);
    }
  },
  'reporting.appointments.report.ac2': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Moved week');
    const monday = freshDay();
    const wednesday = addDays(monday, 2);
    try {
      const a = await ada(h, expect);
      const booked = await bookAt(h, expect, cal.id, a.id, monday, '10:00');
      await done(expect, rest(h, USER), K.BookingReschedule, { id: booked.id, local: { date: wednesday, time: '10:00' }, timeZone: 'UTC' }, 'moving it to Wednesday');
      const week = () => bookingsOf(expect, rest(h, USER), cal.id, utcDays(monday, 7), { dateBy: 'appointment', interval: 'day' });
      const on = (result: Awaited<ReturnType<typeof week>>, date: string) => result.series.find((s) => s.date === date)?.value ?? 0;
      await settles(async () => { const r = await week(); return total(r) === 1 && on(r, wednesday) === 1 ? 1 : 0; }, (n) => n === 1, 'the moved booking reaches the report', SHORT).catch(() => undefined);
      const result = await week();
      expect.equal(total(result), 1, 'it counts once');
      expect.equal([on(result, monday), on(result, wednesday)], [0, 1], 'on Wednesday');
    } finally {
      await release(h);
    }
  },
  'reporting.appointments.report.ac3': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Booked ahead');
    const tuesday = freshDay(1);
    const today = new Date(clock(h)).toISOString().slice(0, 10);
    try {
      const b = await bob(h, expect);
      await bookAt(h, expect, cal.id, b.id, tuesday, '10:00');
      const count = async (dateBy: string, date: string) => total(await bookingsOf(expect, rest(h, USER), cal.id, utcDays(date), { dateBy }, `counting by ${dateBy} on ${date}`));
      await settles(() => count('booked', today), (n) => n === 1, 'the booking reaches the report', SHORT);
      expect.equal([await count('booked', today), await count('booked', tuesday)], [1, 0], 'by day booked it falls on the day it was booked');
      expect.equal([await count('appointment', today), await count('appointment', tuesday)], [0, 1], 'by day of appointment it falls on Tuesday');
    } finally {
      await release(h);
    }
  },
  'reporting.appointments.report.ac5': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Owned week', KIM);
    const day = freshDay();
    const tag = stepTag('owned');
    const people = [...(await newContacts(h, expect, 2, tag, { ownerId: userId(h, USER) })), ...(await newContacts(h, expect, 8, tag))];
    try {
      for (const [i, c] of people.entries()) await bookAt(h, expect, cal.id, c.id, day, `${String(9 + i).padStart(2, '0')}:00`, KIM);
      await settles(async () => total(await bookingsOf(expect, rest(h, KIM), cal.id, utcDays(day), { dateBy: 'appointment' })), (n) => n === 10, 'the 10 reach the report', SHORT);
      await withRole(h, USER, ASSIGNED_REPORTING, async () => {
        expect.equal(total(await bookingsOf(expect, rest(h, USER), cal.id, utcDays(day), { dateBy: 'appointment' }, 'Sam opens the report')), 2, 'it counts those 2');
      });
    } finally {
      await release(h);
    }
  },
  'reporting.appointments.report.ac7': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Acme only');
    const outcome = await rest(h, BIRCH_ADMIN, 'Birch').call(M.MetricQuery.name, {
      metric: M.METRICS.bookings,
      period: { preset: 'last-week' },
      filter: { field: 'calendarId', op: 'is', value: cal.id },
    });
    const message = refused(expect, outcome, 'invalid_input', "filtering Birch's report by Acme's Calendar", 'filter');
    mentions(expect, message, ['not found'], 'the error says the Calendar is not found');
  },
  'reporting.appointments.report.ac4': async ({ h, expect }) => {
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      const outcome = await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.bookings, period: { preset: 'last-week' }, breakdowns: ['status'] });
      forbidden(expect, outcome, 'opening the appointment report without view in Reporting');
    });
  },
  'reporting.appointments.report.ac6': async ({ h, expect }) => {
    const outcome = await rest(h, USER).call(M.MetricQuery.name, { metric: M.METRICS.bookings, period: { preset: 'last-week' }, filter: { field: 'status', op: 'is', value: 'rained-off' } });
    const message = refused(expect, outcome, 'invalid_input', 'filtering by a status that does not exist', 'filter');
    mentions(expect, message, M.BOOKING_STATUSES, 'the error lists the statuses');
  },
} satisfies Bindings;
