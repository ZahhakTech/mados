// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import {
  K, NO_EDIT, R, WEEKDAYS, ada, calendar, call, done, forbidden, freshDay, getBooking, hours, loggedBy, mentions, oneUser, refused, release, rest, track, undoLast, withRole, workHours,
} from '../_support/calendars.ts';
import { W, addTag, chain, enrolled, enrollmentsOf, live, trigger } from '../_support/workflows.ts';
import { sleep } from './helpers-booking.ts';

const ZONE = 'Europe/London';
const BASE = ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel'] as const;

export const uses = {
  'calendars.booking.status.ac1': [...BASE, 'calendars.bookings.get'],
  'calendars.booking.status.ac2': [...BASE, 'calendars.bookings.list'],
  'calendars.booking.status.ac3': [...BASE, 'calendars.bookings.get'],
  'calendars.booking.status.ac4': [...BASE, 'calendars.bookings.get'],
  'calendars.booking.status.ac5': [...BASE],
  'calendars.booking.status.ac6': [...BASE, 'calendars.bookings.get', 'activity-log.undo'],
  'calendars.booking.status.ac7': [...BASE, 'workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list'],
  'calendars.booking.note.ac1': [...BASE, 'records.timeline.list'],
  'calendars.booking.note.ac2': [...BASE],
  'calendars.booking.note.ac3': [...BASE],
  'calendars.booking.note.ac4': [...BASE, 'records.timeline.list'],
};

type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function adaBooked(h: H, expect: E, extra = 0) {
  await workHours(h, expect, 'Sam', hours(ZONE, WEEKDAYS, [['09:00', '17:00']]));
  const cal = await calendar(h, expect, 'Intro call', { timeZone: ZONE, assignment: oneUser(h, 'Sam') });
  const contact = await ada(h, expect);
  const day = freshDay(1);
  const booking = track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: contact.id, local: { date: day, time: '10:00' }, timeZone: ZONE }, 'booking Ada'));
  const more = [];
  for (let i = 0; i < extra; i++) {
    const other = await ada(h, expect);
    more.push(track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: other.id, local: { date: day, time: `1${i + 1}:00` }, timeZone: ZONE }, `booking another Contact ${i + 1}`)));
  }
  return { cal, contact, booking, more, day };
}

async function dropStatus(h: H, expect: E, statusId: string, bookingIds: readonly string[]) {
  for (const id of bookingIds) await call(rest(h, 'Sam'), K.BookingUpdate, { id, status: 'booked' });
  await call(rest(h, 'Acme Admin'), K.StatusDelete, { id: statusId });
  void expect;
}

async function timelineHas(h: H, expect: E, contactId: string, noteId: string): Promise<boolean> {
  const t = await done(expect, rest(h, 'Sam'), R.TimelineList, { recordId: contactId }, "reading Ada's timeline");
  return t.entries.some((e) => e.refId === noteId);
}

export default {
  'calendars.booking.status.ac1': async ({ h, expect }) => {
    try {
      const { booking } = await adaBooked(h, expect);
      const marked = await done(expect, rest(h, 'Sam'), K.BookingUpdate, { id: booking.id, status: 'showed' }, 'marking it showed');
      expect.equal(marked.status, 'showed', 'the status is showed');
      const last = await loggedBy(h, expect, booking.id, 'Sam', 'the status change');
      expect.ok(last.lines.some((l) => JSON.stringify(l.before).includes('booked') && JSON.stringify(l.after).includes('showed')), 'the Activity log has before and after');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.status.ac2': async ({ h, expect }) => {
    const { cal, booking, day } = await adaBooked(h, expect);
    const status = await done(expect, rest(h, 'Acme Admin'), K.StatusCreate, { name: 'Arrived late', color: 'orange' }, "adding 'Arrived late'");
    try {
      expect.equal([status.name, status.builtIn], ['Arrived late', false], 'the status exists');
      const set = await done(expect, rest(h, 'Sam'), K.BookingUpdate, { id: booking.id, status: 'Arrived late' }, 'setting it on a booking');
      expect.equal(set.status, 'Arrived late', 'it can be set on an Acme booking');
      const list = await done(expect, rest(h, 'Sam'), K.BookingList, { filter: 'all', from: day, to: day, calendarIds: [cal.id], status: 'Arrived late', timeZone: ZONE }, 'filtering by it');
      expect.equal(list.bookings.map((b) => b.id), [booking.id], 'it can be filtered in the list');
    } finally {
      await dropStatus(h, expect, status.id, [booking.id]);
      await release(h);
    }
  },

  'calendars.booking.status.ac3': async ({ h, expect }) => {
    try {
      const { booking } = await adaBooked(h, expect);
      await withRole(h, 'Kim', NO_EDIT, async () => {
        forbidden(expect, await call(rest(h, 'Kim'), K.BookingUpdate, { id: booking.id, status: 'no-show' }), 'marking no-show without edit in Calendars');
      });
      expect.equal((await getBooking(h, expect, booking.id)).status, 'booked', 'the status is unchanged');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.status.ac4': async ({ h, expect }) => {
    try {
      const { booking } = await adaBooked(h, expect);
      const text = refused(expect, await call(rest(h, 'Sam'), K.BookingUpdate, { id: booking.id, status: 'gone fishing' }), 'invalid_input', "setting 'gone fishing' through REST", 'status');
      mentions(expect, text, ['showed', 'no-show', 'confirmed'], 'the error lists the allowed statuses');
      expect.equal((await getBooking(h, expect, booking.id)).status, 'booked', 'nothing changes');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.status.ac5': async ({ h, expect }) => {
    const { booking, more } = await adaBooked(h, expect, 3);
    const ids = [booking.id, ...more.map((b) => b.id)];
    const status = await done(expect, rest(h, 'Acme Admin'), K.StatusCreate, { name: 'Arrived late', color: 'orange' }, "adding 'Arrived late'");
    try {
      for (const id of ids) await done(expect, rest(h, 'Sam'), K.BookingUpdate, { id, status: 'Arrived late' }, 'setting the status');
      await done(expect, rest(h, 'Acme Admin'), K.StatusDelete, { id: status.id }, 'removing a status 4 bookings use');
      expect.equal((await getBooking(h, expect, booking.id)).status, 'Arrived late', 'the bookings keep it');
    } finally {
      await dropStatus(h, expect, status.id, ids);
      await release(h);
    }
  },

  'calendars.booking.status.ac6': async ({ h, expect }) => {
    try {
      const { booking } = await adaBooked(h, expect);
      await done(expect, rest(h, 'Sam'), K.BookingUpdate, { id: booking.id, status: 'no-show' }, 'marking Ada no-show');
      await undoLast(h, expect, rest(h, 'Sam'), booking.id, 'undoing the no-show');
      expect.equal((await getBooking(h, expect, booking.id)).status, 'booked', 'the status is booked again');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.status.ac7': async ({ h, expect }) => {
    try {
      const { cal, booking, contact } = await adaBooked(h, expect);
      const wf = await live(h, expect, 'No-show follow-up', chain([trigger(W.TRIGGERS.appointmentStatus, { calendarId: cal.id, status: 'no-show' })], [addTag('no-show')]));
      await done(expect, rest(h, 'Sam'), K.BookingUpdate, { id: booking.id, status: 'no-show' }, 'marking Ada no-show');
      await call(rest(h, 'Sam'), K.BookingUpdate, { id: booking.id, status: 'no-show' });
      await enrolled(h, expect, wf.id, contact.id, 'Ada is enrolled');
      await sleep(3_000);
      expect.equal((await enrollmentsOf(h, expect, wf.id, contact.id)).length, 1, 'Ada is enrolled once');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.note.ac1': async ({ h, expect }) => {
    try {
      const { booking, contact } = await adaBooked(h, expect);
      const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [contact.id, booking.id], body: 'wants the longer plan' }, 'Sam adds a note on the booking');
      expect.ok((await getBooking(h, expect, booking.id)).noteIds.includes(note.id), 'the note shows on the booking');
      expect.ok(await timelineHas(h, expect, contact.id, note.id), "the note shows on Ada's timeline");
    } finally {
      await release(h);
    }
  },

  'calendars.booking.note.ac2': async ({ h, expect }) => {
    try {
      const { booking, contact } = await adaBooked(h, expect);
      await withRole(h, 'Kim', NO_EDIT, async () => {
        forbidden(expect, await call(rest(h, 'Kim'), R.NoteCreate, { recordIds: [contact.id, booking.id], body: 'a note' }), 'a note without edit in Calendars');
      });
      expect.equal((await getBooking(h, expect, booking.id)).noteIds.length, 0, 'no note is written');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.note.ac3': async ({ h, expect }) => {
    try {
      const { booking, contact } = await adaBooked(h, expect);
      const text = refused(expect, await call(rest(h, 'Sam'), R.NoteCreate, { recordIds: [contact.id, booking.id], body: '' }), 'invalid_input', 'an empty note', 'body');
      mentions(expect, text, ['empty'], 'the error says the note is empty');
      expect.equal((await getBooking(h, expect, booking.id)).noteIds.length, 0, 'nothing is written');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.note.ac4': async ({ h, expect }) => {
    try {
      const { booking, contact } = await adaBooked(h, expect);
      const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [contact.id, booking.id], body: 'wants the longer plan' }, 'a note on the booking');
      await done(expect, rest(h, 'Sam'), K.BookingCancel, { id: booking.id }, 'cancelling the booking');
      const after = await getBooking(h, expect, booking.id);
      expect.equal(after.status, 'cancelled', 'the booking is cancelled');
      expect.ok(after.noteIds.includes(note.id), 'the note stays on the cancelled booking');
      expect.ok(await timelineHas(h, expect, contact.id, note.id), "the note stays on Ada's timeline");
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
