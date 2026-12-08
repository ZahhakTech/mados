// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, BIRCH_ADMIN, K, KIM, NO_CREATE, USER, WEEKDAYS, ada, bob, busyWith, calendar, done, forbidden, freshDay, hours,
  instant, loggedBy, oneUser, refused, release, rest, sameAt, shaped, slotsOn, track, userId, withRole, workHours,
} from '../_support/calendars.ts';
import { bookAt, requestAt, times } from './helpers-setup.ts';
import { lastEntry } from '../_support/steps.ts';
import { IMPORT_TOOLS, historyImport, sendMarks, sentSince } from '../_support/imports.ts';
import * as R from '../contracts/records.ts';
import { W, notEnrolled, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, listening } from '../workflows/helpers-triggers.ts';

const LONDON = 'Europe/London';
const SYDNEY = 'Australia/Sydney';
const WORKDAY = hours(LONDON, WEEKDAYS, [['09:00', '17:00']]);

export const uses: BindingFile['uses'] = {
  'calendars.book.ac1': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list', 'calendars.bookings.cancel'],
  'calendars.book.ac2': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list'],
  'calendars.book.ac3': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.book.ac4': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.book.ac5': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.book.ac6': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.book.ac7': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.book.ac8': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.book.ac9': ['calendars.create', 'calendars.schedules.set', 'contacts.create'],
  'calendars.book.ac10': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.slots.list'],
  'calendars.book.ac11': ['calendars.create', 'contacts.create', ...IMPORT_TOOLS, 'records.timeline.list', 'calendars.bookings.get', ...LISTEN_TOOLS],
};

async function sydneyIntro(h: Parameters<typeof calendar>[0], expect: Parameters<typeof calendar>[1]) {
  const workday = hours(SYDNEY, WEEKDAYS, [['09:00', '17:00']]);
  await workHours(h, expect, USER, workday);
  await workHours(h, expect, KIM, workday);
  return calendar(h, expect, 'Intro call', { timeZone: SYDNEY, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM)] } });
}

async function bookingsOn(h: Parameters<typeof calendar>[0], expect: Parameters<typeof calendar>[1], calendarId: string, date: string, timeZone: string) {
  const list = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'upcoming', calendarIds: [calendarId], from: date, to: date, timeZone }, 'listing the bookings');
  return list.bookings.filter((b) => b.status !== 'cancelled');
}

export default {
  'calendars.book.ac1': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, WORKDAY);
      const intro = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER) });
      const visit = await calendar(h, expect, 'Site visit', { timeZone: LONDON, assignment: oneUser(h, USER) });
      const a = await ada(h, expect);
      const booked = await bookAt(h, expect, intro.id, { contactId: a.id }, '2027-06-15', '14:00', LONDON);
      expect.equal(booked.status, 'booked', 'the booking is booked');
      sameAt(expect, booked.start, '2027-06-15T13:00:00Z', 'from 13:00 UTC');
      sameAt(expect, booked.end, '2027-06-15T13:30:00Z', 'to 13:30 UTC');
      expect.equal([booked.timeZone, booked.userIds], [LONDON, [userId(h, USER)]], "with zone 'Europe/London' and Sam");
      expect.ok(!times(await slotsOn(h, expect, visit.id, '2027-06-15', { timeZone: LONDON }), LONDON).includes('14:00'), 'Sam is busy then on every Calendar');
      await loggedBy(h, expect, booked.id, USER, 'booking Ada');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac10': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, WORKDAY);
      const intro = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER) });
      const a = await ada(h, expect);
      const agent = h.liveAgent('Acme', { tools: [K.SlotsList.name, K.BookingCreate.name] });
      const tuesday = freshDay(1);
      const booked = track(
        await done(expect, agent.driver('internal'), K.BookingCreate, { calendarId: intro.id, contactId: a.id, local: { date: tuesday, time: '10:00' }, timeZone: LONDON }, 'the Live AI agent booking Ada for Tuesday at 10:00'),
      );
      expect.equal(booked.status, 'booked', 'Ada is booked');
      sameAt(expect, booked.start, instant(tuesday, '10:00', LONDON), 'at 10:00 London');
      const entry = await lastEntry(h, booked.id);
      expect.equal({ kind: entry.principalKind, id: entry.principalId }, { kind: 'live-ai-agent', id: agent.agent.id }, 'the Activity log names the Live AI agent');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac2': async ({ h, expect }) => {
    const day = freshDay(1);
    await workHours(h, expect, USER, WORKDAY);
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER) });
    const a = await ada(h, expect);
    await withRole(h, USER, NO_CREATE, async () => {
      forbidden(expect, await requestAt(rest(h, USER), cal.id, { contactId: a.id }, day, '10:00', LONDON), 'booking without create in Calendars');
    });
    expect.equal((await bookingsOn(h, expect, cal.id, day, LONDON)).length, 0, 'nothing is written');
  },

  'calendars.book.ac3': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      await workHours(h, expect, USER, WORKDAY);
      const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER) });
      const b = await bob(h, expect);
      const a = await ada(h, expect);
      await bookAt(h, expect, cal.id, { contactId: b.id }, day, '14:00', LONDON);
      refused(expect, await requestAt(rest(h, USER), cal.id, { contactId: a.id }, day, '14:00', LONDON), 'invalid_input', 'booking Ada into a taken slot', 'local');
      const left = await bookingsOn(h, expect, cal.id, day, LONDON);
      expect.equal(left.map((x) => x.contactId), [b.id], "nothing is written; only Bob's booking exists");
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac4': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, WORKDAY);
      const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: oneUser(h, USER), slotIntervalMinutes: 30 });
      const a = await ada(h, expect);
      const b = await bob(h, expect);
      const day = freshDay(1);
      for (let round = 0; round < 14; round++) {
        const time = `${String(9 + Math.floor(round / 2)).padStart(2, '0')}:${round % 2 ? '30' : '00'}`;
        const [first, second] = await Promise.all([
          requestAt(rest(h, USER), cal.id, { contactId: a.id }, day, time, LONDON),
          requestAt(rest(h, KIM), cal.id, { contactId: b.id }, day, time, LONDON),
        ]);
        expect.equal([first, second].filter((o) => o.ok).length, 1, `round ${round + 1}: exactly one booking is made`);
        const loser = first.ok ? second : first;
        expect.ok(!loser.ok, `round ${round + 1}: the other is refused`);
        for (const won of [first, second]) if (won.ok) shaped(expect, K.BookingCreate, won, 'the booking made');
      }
      const all = await bookingsOn(h, expect, cal.id, day, LONDON);
      expect.equal(all.length, 14, '14 bookings, one per slot');
      const starts = all.map((x) => Date.parse(x.start));
      expect.equal(new Set(starts).size, starts.length, 'Sam is never booked twice');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac5': async ({ h, expect }) => {
    try {
      const cal = await sydneyIntro(h, expect);
      const a = await ada(h, expect);
      const operationId = `op-7f3a-${randomUUID()}`;
      const mcp = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
      const input = { calendarId: cal.id, contactId: a.id, local: { date: '2027-05-04', time: '10:00' }, timeZone: SYDNEY };
      const retried = await mcp.call(K.BookingCreate.name, input, { operationId, loseFirstReply: true });
      const retry = track(shaped(expect, K.BookingCreate, retried, 'the response is lost and the call retried with the same operation id'));
      expect.ok(retried.ok && retried.operation?.replayed === true, 'the retry returns the saved booking');
      sameAt(expect, retry.start, '2027-05-04T00:00:00Z', 'the booking is at 00:00 UTC');
      const all = await bookingsOn(h, expect, cal.id, '2027-05-04', SYDNEY);
      expect.equal(all.map((x) => x.id), [retry.id], 'one booking exists, and the retry returns it');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac6': async ({ h, expect }) => {
    try {
      const cal = await sydneyIntro(h, expect);
      const a = await ada(h, expect);
      const operationId = `op-7f3a-${randomUUID()}`;
      const mcp = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
      const base = { calendarId: cal.id, contactId: a.id, timeZone: SYDNEY };
      const made = shaped(expect, K.BookingCreate, await mcp.call(K.BookingCreate.name, { ...base, local: { date: '2027-05-04', time: '10:00' } }, { operationId }), 'booking Ada with op-7f3a');
      const again = await mcp.call(K.BookingCreate.name, { ...base, local: { date: '2027-05-04', time: '11:00' } }, { operationId });
      refused(expect, again, 'operation_conflict', 'the same operation id with 11:00');
      const all = await bookingsOn(h, expect, cal.id, '2027-05-04', SYDNEY);
      expect.equal(all.map((x) => x.id), [made.id], 'nothing changes');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac7': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      const cal = await sydneyIntro(h, expect);
      const a = await ada(h, expect);
      const mcp = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
      const input = { calendarId: cal.id, contactId: a.id, local: { date: day, time: '10:00' }, timeZone: SYDNEY };
      const first = shaped(expect, K.BookingCreate, await mcp.call(K.BookingCreate.name, input), 'booking with no operation id');
      const second = shaped(expect, K.BookingCreate, await mcp.call(K.BookingCreate.name, input), 'the same call sent again within 10 minutes');
      expect.equal(second.id, first.id, 'the second call returns the first booking');
      expect.equal((await bookingsOn(h, expect, cal.id, day, SYDNEY)).length, 1, 'one booking exists');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac8': async ({ h, expect }) => {
    try {
      const day = freshDay(1);
      await workHours(h, expect, USER, WORKDAY);
      await workHours(h, expect, KIM, WORKDAY);
      const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM)], bookerPicks: true } });
      const a = await ada(h, expect);
      const d = rest(h, USER);
      const first = await bookAt(h, expect, cal.id, { contactId: a.id }, day, '10:00', LONDON, {}, { userId: userId(h, USER) });
      expect.equal(first.userIds, [userId(h, USER)], 'Ada is booked at 10:00 with Sam');
      const again = await d.call(K.BookingCreate.name, { calendarId: cal.id, contactId: a.id, local: { date: day, time: '10:00' }, timeZone: LONDON }, { operationId: `again-${randomUUID()}` });
      refused(expect, again, 'invalid_input', 'the same booking with a new operation id');
      const kimThen = (await busyWith(h, expect, KIM, day)).filter((x) => x.calendarId === cal.id);
      expect.equal(kimThen.length, 0, 'Kim is not booked instead');
      sameAt(expect, first.start, instant(day, '10:00', LONDON), 'the first booking stands');
    } finally {
      await release(h);
    }
  },

  'calendars.book.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await workHours(h, expect, 'Lee', hours(LONDON, WEEKDAYS, [['09:00', '17:00']]), 'Birch');
    const birchCal = await calendar(h, expect, 'Birch intro', { timeZone: LONDON, assignment: oneUser(h, 'Lee') }, { subAccount: 'Birch' });
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    refused(expect, await requestAt(birch, birchCal.id, { contactId: a.id }, freshDay(1), '10:00', LONDON), 'not_found', "booking Ada's Acme Contact on a Birch Calendar");
    const list = await done(expect, birch, K.BookingList, { filter: 'all', calendarIds: [birchCal.id] }, "listing the Birch Calendar's bookings");
    expect.equal(list.bookings.length, 0, 'nothing is written');
  },
  'calendars.book.ac11': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const cal = await calendar(h, expect, `Consults ${randomUUID().slice(0, 8)}`, { timeZone: LONDON, assignment: oneUser(h, USER) });
    const wf = await listening(h, expect, `New booking ${randomUUID().slice(0, 8)}`, trigger(W.TRIGGERS.appointmentBooked, { calendarId: cal.id }));
    const startsAt = new Date(Date.UTC(new Date(h.clock.now()).getUTCFullYear() - 1, 5, 10, 10, 0, 0)).toISOString();
    const marks = sendMarks(h);
    const finished = await historyImport(h, expect, { bookings: [{ contact: { email: a.email ?? '' }, calendar: cal.name, startsAt, endsAt: new Date(Date.parse(startsAt) + 30 * 60_000).toISOString(), status: 'Showed', title: 'Consult with Sam' }] }, 'importing the booking with its source');
    expect.equal(finished.byKind.booking, 1, `the booking is imported (${JSON.stringify(finished.problems)})`);
    const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: a.id, types: ['appointment'] }, "reading Ada's timeline");
    const entry = timeline.entries.find((e) => Date.parse(e.at) === Date.parse(startsAt));
    expect.ok(entry !== undefined && entry.refId !== null, `the booking shows on Ada's timeline (${JSON.stringify(timeline.entries).slice(0, 400)})`);
    const booking = await done(expect, rest(h, USER), K.BookingGet, { id: entry?.refId ?? '' }, 'reading the imported booking');
    expect.equal([booking.imported, booking.calendarId, booking.contactId], [true, cal.id, a.id], "marked as imported, on Sam's Calendar, for Ada");
    await h.clock.advance(60_000);
    expect.equal(sentSince(h, marks, a), [], 'no message or reminder goes to Ada');
    await notEnrolled(h, expect, wf.id, a.id, 'no workflow runs for the imported booking');
  },
} satisfies Bindings;
