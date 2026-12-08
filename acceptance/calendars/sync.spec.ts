// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import { K, WEEKDAYS, approved, bob, calendar, call, done, forbidden, freshDay, hours, instant, mentions, offers, oneUser, refused, release, rest, same, sameAt, slotsOn, track, userId, visitor, workHours } from '../_support/calendars.ts';
import { FAKE_CALENDAR, fakeOf } from '../_support/fakes-workflows.ts';
import { attentionMentions } from '../_support/money.ts';
import { ADA, assistantOf, mailsTo, settled, sleep, textsTo } from './helpers-booking.ts';
import { ident } from '../_support/steps.ts';

const ZONE = 'Europe/Madrid';
const DATE = '2027-05-12';
const at = (time: string) => `${DATE}T${time}:00Z`;
const BASE = ['calendars.create', 'calendars.schedules.set', 'calendars.slots.list', 'calendars.bookings.create', 'calendars.bookings.cancel', 'calendars.connections.approval', 'calendars.connections.connect', 'calendars.connections.update', 'calendars.connections.disconnect'] as const;

export const uses = {
  'calendars.sync.connect.ac1': [...BASE],
  'calendars.sync.connect.ac2': [...BASE],
  'calendars.sync.connect.ac3': [...BASE, 'calendars.bookings.get'],
  'calendars.sync.connect.ac4': [...BASE],
  'calendars.sync.connect.ac5': [...BASE, 'needs-attention.list'],
  'calendars.sync.connect.ac6': [...BASE, 'calendars.bookings.list'],
  'calendars.sync.clash.ac1': [...BASE, 'calendars.bookings.get'],
  'calendars.sync.clash.ac2': [...BASE, 'calendars.bookings.get'],
  'calendars.sync.clash.ac3': [...BASE, 'calendars.bookings.get'],
  'calendars.sync.clash.ac4': [...BASE],
  'calendars.sync.clash.ac5': [...BASE, 'contacts.create'],
};

type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function siteVisit(h: H, expect: E) {
  await workHours(h, expect, 'Sam', hours(ZONE, WEEKDAYS, [['09:00', '20:00']]));
  const cal = await calendar(h, expect, 'Site visit', { timeZone: ZONE, durationMinutes: 60, slotIntervalMinutes: 60, assignment: oneUser(h, 'Sam') });
  const fake = fakeOf(h, 'calendar');
  const { code, state } = await approved(expect, rest(h, 'Sam'), FAKE_CALENDAR, 'calendar');
  const connection = await done(expect, rest(h, 'Sam'), K.ConnectionConnect, { provider: FAKE_CALENDAR, kind: 'calendar', code, state }, 'Sam connects his outside calendar');
  await done(expect, rest(h, 'Sam'), K.ConnectionUpdate, { id: connection.id, calendars: connection.calendars.map((c, i) => ({ id: c.id, blocks: true, receivesBookings: i === 0 })) }, 'it blocks his time and receives bookings');
  return { cal, fake, connection };
}

async function done_(h: H, connectionId: string): Promise<void> {
  await release(h);
  await call(rest(h, 'Sam'), K.ConnectionDisconnect, { id: connectionId });
}

async function clash(h: H, expect: E) {
  const setup = await siteVisit(h, expect);
  const day = freshDay(2);
  await setup.fake.addEvent(userId(h, 'Sam'), { title: 'School pickup', start: instant(day, '17:00', ZONE), end: instant(day, '18:00', ZONE), busy: true }, { lose: true });
  const before = h.fakes.email.sent.length;
  const booking = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: setup.cal.id, person: ADA(h), local: { date: day, time: '17:00' }, timeZone: ZONE }, 'Ada books 17:00 CEST'));
  for (let i = 0; i < 50 && mailsTo(h, before, ident(h, 'ada@example.com')).length === 0; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await sleep(100);
  }
  const email = h.fakes.email.sent.length;
  const sms = h.fakes.sms.sent.length;
  await setup.fake.reconcile();
  const item = await (async () => {
    for (let i = 0; i < 100; i++) {
      const list = await done(expect, rest(h, 'Sam'), K.ClashList, { status: 'open' }, "reading Sam's clashes");
      const found = list.clashes.find((c) => c.bookingId === booking.id);
      if (found) return found;
      await sleep(100);
    }
    throw new Error('no clash item for the booking');
  })();
  return { ...setup, day, booking, item, marks: { email, sms } };
}

export default {
  'calendars.sync.connect.ac1': async ({ h, expect }) => {
    const { cal, fake, connection } = await siteVisit(h, expect);
    try {
      const dentist = await fake.addEvent(userId(h, 'Sam'), { title: 'Dentist', start: at('13:00'), end: at('14:00'), busy: true });
      await sleep(1_000);
      expect.ok(!offers(await slotsOn(h, expect, cal.id, DATE, { timeZone: ZONE }), at('13:00')), '15:00 CEST is not offered');
      expect.ok(!fake.writes.some((w) => w.eventId === dentist.id), 'the outside event is never written to by us');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.connect.ac2': async ({ h, expect }) => {
    const { cal, fake, connection } = await siteVisit(h, expect);
    try {
      await fake.addEvent(userId(h, 'Sam'), { title: 'Lunch maybe', start: at('09:00'), end: at('10:00'), busy: false });
      await sleep(1_000);
      expect.ok(offers(await slotsOn(h, expect, cal.id, DATE, { timeZone: ZONE }), at('09:00')), '11:00 CEST is still offered');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.connect.ac3': async ({ h, expect }) => {
    const { cal, fake, connection } = await siteVisit(h, expect);
    try {
      const booking = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), local: { date: DATE, time: '10:00' }, timeZone: ZONE }, 'Ada books 10:00 CEST'));
      const pushed = await settled(h, expect, booking.id, (b) => b.outsideEventId !== null, 'the booking is pushed out');
      const event = fake.events.find((e) => e.id === pushed.outsideEventId);
      expect.equal(event?.ourId, booking.id, "the event in Sam's outside calendar carries our id");
      expect.ok(event !== undefined && same(event.start, at('08:00')), 'at 10:00 CEST');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.connect.ac4': async ({ h, expect }) => {
    const { code } = fakeOf(h, 'calendar').signIn(userId(h, 'Sam'));
    const { state } = await approved(expect, rest(h, 'Acme Admin'), FAKE_CALENDAR, 'calendar');
    forbidden(expect, await call(rest(h, 'Acme Admin'), K.ConnectionConnect, { provider: FAKE_CALENDAR, kind: 'calendar', code, state, userId: userId(h, 'Sam') }), "the Admin connects Sam's outside calendar");
  },

  'calendars.sync.connect.ac5': async ({ h, expect }) => {
    const { cal, fake, connection } = await siteVisit(h, expect);
    try {
      await fake.addEvent(userId(h, 'Sam'), { title: 'Dentist', start: at('13:00'), end: at('14:00'), busy: true });
      await sleep(1_000);
      await fake.revoke(userId(h, 'Sam'));
      await fake.reconcile();
      await attentionMentions(expect, h, 'Sam', ['reconnect'], 'Sam gets a Needs attention item to reconnect', 'Acme');
      expect.ok(!offers(await slotsOn(h, expect, cal.id, DATE, { timeZone: ZONE }), at('13:00')), '15:00 stays blocked from the last sync');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.connect.ac6': async ({ h, expect }) => {
    const { fake, connection } = await siteVisit(h, expect);
    try {
      await fake.addEvent(userId(h, 'Sam'), { title: 'Dentist', start: at('13:00'), end: at('14:00'), busy: true });
      await sleep(1_000);
      const { d } = assistantOf(h, 'Kim');
      const day = await done(expect, d, K.BookingList, { filter: 'all', view: 'day', from: DATE, to: DATE, userIds: [userId(h, 'Sam')], timeZone: ZONE }, "the assistant reads Sam's day");
      const block = day.busy.find((b) => same(b.start, at('13:00')));
      expect.ok(block, '15:00 comes back as busy');
      expect.equal(block?.title ?? null, null, 'with no title');
      expect.ok(!JSON.stringify(day).includes('Dentist'), 'and no details');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.clash.ac1': async ({ h, expect }) => {
    const { booking, item, marks, connection, day } = await clash(h, expect);
    try {
      mentions(expect, item.message, ['Site visit', '17:00', 'School pickup'], 'the item names both');
      expect.equal([...item.fixes].sort(), ['cancel', 'keep-both', 'reschedule'], 'with reschedule, cancel and keep both');
      expect.equal(item.userId, userId(h, 'Sam'), "it is Sam's item");
      const after = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: booking.id }, 'reading the booking');
      expect.equal(after.status, 'booked', 'the booking stays');
      sameAt(expect, after.start, instant(day, '17:00', ZONE), 'at 17:00 CEST');
      expect.equal([mailsTo(h, marks.email, ident(h, 'ada@example.com')).length, textsTo(h, marks.sms, ident(h, '+12025550143')).length], [0, 0], 'Ada hears nothing');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.clash.ac2': async ({ h, expect }) => {
    const { booking, item, connection, day } = await clash(h, expect);
    try {
      const resolved = await done(expect, rest(h, 'Sam'), K.ClashResolve, { id: item.id, fix: 'keep-both' }, 'Sam keeps both');
      expect.equal(resolved.status, 'resolved', 'the item closes');
      const after = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: booking.id }, 'reading the booking');
      expect.ok(after.status === 'booked' && same(after.start, instant(day, '17:00', ZONE)), 'the booking is unchanged');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.clash.ac3': async ({ h, expect }) => {
    const { cal, fake, connection } = await siteVisit(h, expect);
    try {
      const booking = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), local: { date: DATE, time: '17:00' }, timeZone: ZONE }, 'Ada books 17:00 CEST'));
      const pushed = await settled(h, expect, booking.id, (b) => b.outsideEventId !== null, 'the booking is pushed out');
      await fake.moveEvent(pushed.outsideEventId ?? '', at('16:00'), at('17:00'));
      await fake.reconcile();
      const after = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: booking.id }, 'reading the booking');
      sameAt(expect, after.start, at('15:00'), 'the booking stays at 17:00');
      let found = false;
      for (let i = 0; i < 100 && !found; i++) {
        found = (await done(expect, rest(h, 'Sam'), K.ClashList, { status: 'open' }, "reading Sam's clashes")).clashes.some((c) => c.bookingId === booking.id);
        if (!found) await sleep(100);
      }
      expect.ok(found, 'Sam gets the same kind of Needs attention item');
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.clash.ac4': async ({ h, expect }) => {
    const { item, connection } = await clash(h, expect);
    try {
      refused(expect, await call(rest(h, 'Kim'), K.ClashResolve, { id: item.id, fix: 'keep-both' }), 'not_found', "Kim resolves Sam's clash by id");
    } finally {
      await done_(h, connection.id);
    }
  },

  'calendars.sync.clash.ac5': async ({ h, expect }) => {
    const { cal, item, connection, day } = await clash(h, expect);
    try {
      const b = await bob(h, expect);
      track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: b.id, local: { date: day, time: '18:00' }, timeZone: ZONE }, 'Bob books 18:00 with Sam'));
      refused(expect, await call(rest(h, 'Sam'), K.ClashResolve, { id: item.id, fix: 'reschedule', local: { date: day, time: '18:00' } }), 'invalid_input', 'rescheduling to 18:00', 'local');
      const open = await done(expect, rest(h, 'Sam'), K.ClashList, { status: 'open' }, "reading Sam's clashes");
      expect.ok(open.clashes.some((c) => c.id === item.id), 'the item stays open');
    } finally {
      await done_(h, connection.id);
    }
  },
} satisfies Bindings;
