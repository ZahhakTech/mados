// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { K, ada, done, forbidden, freshDay, release, rest, withRole } from '../_support/calendars.ts';
import { BOOKING_TOOLS, KIM, USER, bookAt, bookingCalendar, bookingsOf, row, settles, utcDays, withoutReporting } from '../reporting/helpers.ts';

const tools = [...BOOKING_TOOLS, 'metrics.query', 'calendars.bookings.cancel'];
export const uses: BindingFile['uses'] = {
  'calendars.metrics.show-rate.ac1': [...tools, 'calendars.bookings.update'],
  'calendars.metrics.show-rate.ac2': [...tools, 'calendars.bookings.update'],
  'calendars.metrics.show-rate.ac3': tools,
  'calendars.metrics.show-rate.ac4': [...tools, 'calendars.bookings.update'],
};

type Context = Parameters<Bindings[string]>[0];
const showRate = 'calendars.show-rate';
const noShowRate = 'calendars.no-show-rate';

async function week({ h, expect }: Context) {
  const calendar = await bookingCalendar(h, expect, 'Intro call');
  const contact = await ada(h, expect);
  const day = freshDay();
  const period = utcDays(day, 7);
  const sam = rest(h, USER);
  const read = (metric: string) => bookingsOf(expect, sam, calendar.id, period, { metric, dateBy: 'appointment' });
  return {
    calendarId: calendar.id, period,
    book: (hour: number) => bookAt(h, expect, calendar.id, contact.id, day, String(hour).padStart(2, '0') + ':00'),
    mark: (id: string, status: 'showed' | 'no-show') => done(expect, sam, K.BookingUpdate, { id, status }, 'marking the appointment ' + status),
    cancel: (id: string) => done(expect, sam, K.BookingCancel, { id }, 'cancelling the appointment'),
    async waitForStatus(status: string, count: number) {
      await settles(async () => row(await bookingsOf(expect, sam, calendar.id, period, { dateBy: 'appointment', breakdowns: ['status'] }), 'status', status),
        n => n === count, `the appointments report to show ${count} ${status}`);
    },
    async rates() {
      return [(await read(showRate)).total.value, (await read(noShowRate)).total.value];
    },
  };
}

export default {
  'calendars.metrics.show-rate.ac1': async context => {
    const { h, expect } = context;
    try {
      const appointments = await week(context);
      for (let hour = 9; hour <= 18; hour++) {
        const booked = await appointments.book(hour);
        if (hour === 18) await appointments.cancel(booked.id);
        else await appointments.mark(booked.id, hour < 16 ? 'showed' : 'no-show');
      }
      await appointments.waitForStatus('cancelled', 1);
      expect.equal(await appointments.rates(), [7 / 9, 2 / 9], 'only the nine decided appointments count toward attendance');
    } finally { await release(h); }
  },
  'calendars.metrics.show-rate.ac2': async context => {
    const { h, expect } = context;
    try {
      const appointments = await week(context);
      const booked = await appointments.book(9);
      await appointments.mark(booked.id, 'no-show');
      await appointments.waitForStatus('no-show', 1);
      expect.equal(await appointments.rates(), [0, 1], 'the recorded absence counts');
      await appointments.mark(booked.id, 'showed');
      await appointments.waitForStatus('showed', 1);
      expect.equal(await appointments.rates(), [1, 0], 'the corrected appointment counts once, as attended');
    } finally { await release(h); }
  },
  'calendars.metrics.show-rate.ac3': async context => {
    const { h, expect } = context;
    try {
      const appointments = await week(context);
      await appointments.book(9);
      await appointments.waitForStatus('booked', 1);
      await withRole(h, KIM, withoutReporting(['view']), async () => {
        forbidden(expect, await rest(h, KIM).call('metrics.query', {
          metric: showRate, period: appointments.period, dateBy: 'appointment',
          filter: { field: 'calendarId', op: 'is', value: appointments.calendarId },
        }), 'asking for the calendar attendance rate without view in Reporting');
      });
    } finally { await release(h); }
  },
  'calendars.metrics.show-rate.ac4': async context => {
    const { h, expect } = context;
    try {
      const appointments = await week(context);
      const booked = await appointments.book(9);
      await appointments.waitForStatus('booked', 1);
      expect.equal(await appointments.rates(), [null, null], 'an undecided booking gives no attendance figure');
      await appointments.mark(booked.id, 'no-show');
      await appointments.waitForStatus('no-show', 1);
      expect.equal(await appointments.rates(), [0, 1], 'zero attendance is a measured rate once the absence is recorded');
    } finally { await release(h); }
  },
} satisfies Bindings;
