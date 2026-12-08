// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import { K, WEEKDAYS, approved, calendar, call, done, forbidden, freshDay, hours, oneUser, release, rest, track, userId, visitor, workHours } from '../_support/calendars.ts';
import { FAKE_VIDEO, fakeOf } from '../_support/fakes-workflows.ts';
import { attentionMentions } from '../_support/money.ts';
import { ADA, BOB, settled } from './helpers-booking.ts';
import { ident } from '../_support/steps.ts';

const ZONE = 'Europe/London';
const BASE = ['calendars.create', 'calendars.schedules.set', 'calendars.bookings.create', 'calendars.bookings.cancel', 'calendars.bookings.get', 'calendars.connections.approval', 'calendars.connections.connect', 'calendars.connections.disconnect'] as const;

export const uses = {
  'calendars.video.connect.ac1': [...BASE],
  'calendars.video.connect.ac2': [...BASE],
  'calendars.video.connect.ac3': [...BASE],
  'calendars.video.connect.ac4': [...BASE, 'needs-attention.list'],
};

type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function introCall(h: H, expect: E, locations: { kind: 'video' | 'phone' | 'address' }[]) {
  await workHours(h, expect, 'Sam', hours(ZONE, WEEKDAYS, [['09:00', '17:00']]));
  const fake = fakeOf(h, 'video');
  const { code, state } = await approved(expect, rest(h, 'Sam'), FAKE_VIDEO, 'video');
  const connection = await done(expect, rest(h, 'Sam'), K.ConnectionConnect, { provider: FAKE_VIDEO, kind: 'video', code, state }, 'Sam connects his video account');
  const cal = await calendar(h, expect, 'Intro call', { timeZone: ZONE, assignment: oneUser(h, 'Sam'), locations });
  return { cal, fake, connection };
}

async function finish(h: H, connectionId: string) {
  await release(h);
  await call(rest(h, 'Sam'), K.ConnectionDisconnect, { id: connectionId });
}

export default {
  'calendars.video.connect.ac1': async ({ h, expect }) => {
    const { cal, connection } = await introCall(h, expect, [{ kind: 'video' }]);
    try {
      const day = freshDay(1);
      const a = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), local: { date: day, time: '10:00' }, timeZone: ZONE }, 'Ada books'));
      const b = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: BOB(h), local: { date: day, time: '11:00' }, timeZone: ZONE }, 'Bob books'));
      const adas = await settled(h, expect, a.id, (x) => x.location.videoUrl !== null, "Ada's booking gets its video link");
      const bobs = await settled(h, expect, b.id, (x) => x.location.videoUrl !== null, "Bob's booking gets its video link");
      expect.equal(adas.location.kind, 'video', 'it meets by video');
      expect.ok(adas.location.videoUrl !== bobs.location.videoUrl, 'each booking has its own link');
    } finally {
      await finish(h, connection.id);
    }
  },

  'calendars.video.connect.ac2': async ({ h, expect }) => {
    const { cal, connection } = await introCall(h, expect, [{ kind: 'video' }, { kind: 'phone' }]);
    try {
      const booked = track(
        await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE, location: { kind: 'phone', phone: ident(h, '+12025550143') } }, 'Ada picks a phone call'),
      );
      const read = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: booked.id }, 'reading the booking');
      expect.equal([read.location.kind, read.location.phone, read.location.videoUrl], ['phone', ident(h, '+12025550143'), null], 'the booking says phone call with her number and has no video link');
    } finally {
      await finish(h, connection.id);
    }
  },

  'calendars.video.connect.ac3': async ({ h, expect }) => {
    const { code } = fakeOf(h, 'video').signIn(userId(h, 'Sam'));
    const { state } = await approved(expect, rest(h, 'Kim'), FAKE_VIDEO, 'video');
    forbidden(expect, await call(rest(h, 'Kim'), K.ConnectionConnect, { provider: FAKE_VIDEO, kind: 'video', code, state, userId: userId(h, 'Sam') }), "Kim connects a video account for Sam");
  },

  'calendars.video.connect.ac4': async ({ h, expect }) => {
    const { cal, fake, connection } = await introCall(h, expect, [{ kind: 'video' }]);
    try {
      await fake.revoke(userId(h, 'Sam'));
      const booked = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, 'Ada books'));
      const read = await done(expect, rest(h, 'Sam'), K.BookingGet, { id: booked.id }, 'reading the booking');
      expect.equal([read.status, read.location.videoUrl], ['booked', null], 'the booking is made without a link');
      await attentionMentions(expect, h, 'Sam', ['Intro call', 'reconnect'], "Sam's Needs attention names the booking and offers to reconnect", 'Acme');
    } finally {
      await finish(h, connection.id);
    }
  },
} satisfies Bindings;
