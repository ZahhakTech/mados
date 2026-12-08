// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN as CAL_ADMIN, K, WEEKDAYS, addDays, book, calendar, freshDay, hours, instant, oneUser, release, same, workHours } from '../_support/calendars.ts';
import { ACCOUNT_TOOLS, channelAccount, freshPhone } from '../_support/messaging.ts';
import { KIM, USER, W, ada, done, enrolled, key, rest, settle, sms, trigger } from '../_support/workflows.ts';
import { handed, listening, publishRefusedAfter, viewOnlyAddsTrigger } from './helpers-triggers.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];
const BOOK = ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'];
const ZONE = 'Europe/London';

async function consultation(h: Harness, expect: Expect) {
  await workHours(h, expect, USER, hours(ZONE, WEEKDAYS, [['09:00', '17:00']]));
  return calendar(h, expect, 'Consultation', { timeZone: ZONE, assignment: oneUser(h, USER) });
}

export const uses: BindingFile['uses'] = {
  'workflows.trigger.appointment.ac1': [...LISTEN, ...BOOK],
  'workflows.trigger.appointment.ac2': ['workflows.create', 'workflows.get', 'calendars.create', 'calendars.schedules.set'],
  'workflows.trigger.appointment.ac3': ['workflows.create', 'workflows.get', 'workflows.publish', 'calendars.create', 'calendars.schedules.set', 'calendars.delete'],
  'workflows.trigger.appointment.ac4': [...LISTEN, ...BOOK, ...ACCOUNT_TOOLS, 'calendars.bookings.reschedule'],
  'workflows.trigger.appointment.ac5': [...LISTEN, ...BOOK, ...ACCOUNT_TOOLS],
  'workflows.trigger.appointment.ac6': [...LISTEN, ...BOOK, 'calendars.bookings.update'],
};

export default {
  'workflows.trigger.appointment.ac1': async ({ h, expect }) => {
    try {
      const cal = await consultation(h, expect);
      const wf = await listening(h, expect, 'Booking confirmation', trigger(T.appointmentBooked, { calendarId: cal.id }));
      const a = await ada(h, expect);
      const booking = await book(h, expect, { calendarId: cal.id, contactId: a.id, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, 'Ada books a consultation');
      const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her booking');
      await handed(h, expect, e.id, [booking.id], 'the appointment');
    } finally {
      await release(h);
    }
  },

  'workflows.trigger.appointment.ac2': async ({ h, expect }) => {
    const cal = await consultation(h, expect);
    await viewOnlyAddsTrigger(h, expect, 'Booking confirmation', trigger(T.appointmentBooked, { calendarId: cal.id }));
  },

  'workflows.trigger.appointment.ac3': async ({ h, expect }) => {
    const cal = await consultation(h, expect);
    await publishRefusedAfter(h, expect, 'Booking confirmation', trigger(T.appointmentBooked, { calendarId: cal.id }), async () => {
      await done(expect, rest(h, CAL_ADMIN), K.CalendarDelete, { id: cal.id }, 'deleting the Calendar');
    });
  },

  'workflows.trigger.appointment.ac4': async ({ h, expect }) => {
    try {
      const main = await channelAccount(h, expect, 'Acme main number');
      const cal = await consultation(h, expect);
      const reminder = sms(`See you soon ${key('r')}`, main.id);
      const waitStep = { id: key('wait'), kind: 'wait' as const, until: { appointment: { offsetMinutes: -60 } } };
      const wf = await listening(h, expect, 'Appointment reminder', trigger(T.appointmentBooked, { calendarId: cal.id }), [waitStep, reminder]);
      const phone = freshPhone();
      const a = await ada(h, expect, { phone });
      const tuesday = freshDay(1);
      const booking = await book(h, expect, { calendarId: cal.id, contactId: a.id, local: { date: tuesday, time: '10:00' }, timeZone: ZONE }, 'Ada books Tuesday');
      const started = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled');
      const waiting = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'her reminder to wait');
      const tuesdayStart = instant(tuesday, '10:00', ZONE);
      expect.ok(same(waiting.waitingOn?.until, new Date(Date.parse(tuesdayStart) - 3_600_000).toISOString()), `the wait ends 1 hour before Tuesday's time, got ${waiting.waitingOn?.until}`);
      const mark = h.fakes.sms.sent.length;
      const thursday = addDays(tuesday, 2);
      await done(expect, rest(h, USER), K.BookingReschedule, { id: booking.id, local: { date: thursday, time: '10:00' }, timeZone: ZONE }, 'Ada moves it to Thursday');
      const thursdayStart = instant(thursday, '10:00', ZONE);
      const moved = await settle(h, expect, started.id, (e) => same(e.waitingOn?.until, new Date(Date.parse(thursdayStart) - 3_600_000).toISOString()), 'the wait to move to Thursday');
      expect.equal(moved.status, 'active', 'the reminder still waits');
      expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone).length, 0, 'nothing goes on Tuesday');
    } finally {
      await release(h);
    }
  },

  'workflows.trigger.appointment.ac5': async ({ h, expect }) => {
    try {
      const main = await channelAccount(h, expect, 'Acme main number');
      const cal = await consultation(h, expect);
      const waitStep = { id: key('wait'), kind: 'wait' as const, until: { appointment: { offsetMinutes: -60 } } };
      const wf = await listening(h, expect, 'Appointment reminder', trigger(T.appointmentBooked, { calendarId: cal.id }), [waitStep, sms(`See you soon ${key('r')}`, main.id)]);
      const phone = freshPhone();
      const a = await ada(h, expect, { phone });
      const booking = await book(h, expect, { calendarId: cal.id, contactId: a.id, local: { date: freshDay(1), time: '11:00' }, timeZone: ZONE }, 'Ada books');
      const started = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled');
      await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'her reminder to wait');
      const mark = h.fakes.sms.sent.length;
      await done(expect, rest(h, USER), K.BookingCancel, { id: booking.id }, 'Ada cancels the appointment');
      const ended = await settle(h, expect, started.id, (e) => e.status !== 'active', 'her Enrollment to stop');
      expect.equal(ended.status, 'ended', 'her Enrollment stops');
      expect.ok(/appointment cancelled/i.test(ended.endReason ?? ''), `with the reason 'appointment cancelled', got ${ended.endReason}`);
      expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone).length, 0, 'no reminder goes');
    } finally {
      await release(h);
    }
  },

  'workflows.trigger.appointment.ac6': async ({ h, expect }) => {
    try {
      const cal = await consultation(h, expect);
      const wf = await listening(h, expect, 'No-show follow-up', trigger(T.appointmentStatus, { calendarId: cal.id, status: 'no-show' }));
      const a = await ada(h, expect);
      const booking = await book(h, expect, { calendarId: cal.id, contactId: a.id, local: { date: freshDay(1), time: '14:00' }, timeZone: ZONE }, 'Ada books');
      await done(expect, rest(h, KIM), K.BookingUpdate, { id: booking.id, status: 'no-show' }, "Kim marks Ada's appointment no-show");
      await enrolled(h, expect, wf.id, a.id, "Ada enrolled in 'No-show follow-up'");
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
