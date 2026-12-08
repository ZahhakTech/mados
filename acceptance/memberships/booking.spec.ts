// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { K, allDay, calendar, freshDay, instant, workHours } from '../_support/calendars.ts';
import { sender } from '../_support/email.ts';
import { notes } from '../_support/phone.ts';
import {
  ADMIN, KIM, M, MISSING, USER, asMissing, call, done, lastEntry, mailsTo, member, mentions, openPortal, refused, rest, settle, userId,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'calendars.create', 'calendars.schedules.set', 'calendars.notifications.update', 'calendars.bookings.get', 'email-domains.create', 'email-domains.verify', 'email-senders.create', 'memberships.portal.bookings.list', 'memberships.portal.bookings.create',
];

export const uses: BindingFile['uses'] = {
  'memberships.portal.booking.ac1': BASE,
  'memberships.portal.booking.ac2': [...BASE, 'memberships.portal.bookings.update'],
  'memberships.portal.booking.ac3': BASE,
  'memberships.portal.booking.ac4': BASE,
  'memberships.portal.booking.ac5': [...BASE, 'memberships.portal.bookings.update'],
  'memberships.portal.booking.ac6': [...BASE, 'memberships.portal.bookings.update'],
};

export const pending: BindingFile['pending'] = {
  'memberships.portal.booking.ac7': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

const ZONE = 'Europe/London';

async function massage(h: Harness, expect: Expect) {
  await workHours(h, expect, KIM, allDay(ZONE));
  const made = await calendar(h, expect, `Massage ${Date.now().toString(36)}`, { timeZone: ZONE, durationMinutes: 60, slotIntervalMinutes: 60, assignment: { mode: 'one', userIds: [userId(h, KIM)], bookerPicks: false }, selfServiceUntilHours: 24 });
  await done(expect, rest(h, ADMIN), K.NotificationsUpdate, { calendarId: made.id, confirmations: [{ channel: 'email', from: (await sender(h, expect)).address, subject: 'Your booking', body: 'See you on {{booking.start}}' }], notifyStaff: true }, "confirming 'Massage' bookings by email");
  await openPortal(h, expect, { bookings: true });
  await done(expect, rest(h, ADMIN), M.PortalUpdate, { calendarIds: [made.id] }, "showing 'Massage' in the portal");
  await done(expect, rest(h, ADMIN), M.PortalPublish, {}, 'publishing the portal');
  return made;
}

const bookingsOf = async (expect: Expect, d: Awaited<ReturnType<typeof member>>['d'], what: string) => (await done(expect, d, M.PortalBookingsList, { filter: 'all' }, what)).bookings;

export default {
  'memberships.portal.booking.ac6': async ({ h, expect }) => {
    const cal = await massage(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const soon = new Date(Math.ceil((h.clock.now() + 6 * 3_600_000) / 3_600_000) * 3_600_000).toISOString();
    const booked = await done(expect, ada.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt: soon }, 'Ada booking a slot a few hours ahead');
    const out = await call(ada.d, M.PortalBookingsUpdate, { id: booked.id, cancel: true });
    expect.ok(!out.ok, 'Ada cancelling it within the day before is refused');
    const message = out.ok ? '' : out.error.message;
    expect.ok(/24 hours|a day|1 day/i.test(message), `the refusal quotes the Calendar's rule (changes up to a day before): ${message}`);
    const still = await done(expect, rest(h, USER), K.BookingGet, { id: booked.id }, 'reading the booking');
    expect.ok(still.status !== 'cancelled', `the booking stays (${still.status})`);
  },
  'memberships.portal.booking.ac5': async ({ h, expect }) => {
    const cal = await massage(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const monday = freshDay();
    const booked = await done(expect, ada.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt: instant(monday, '10:00', ZONE) }, 'Ada booking Monday at 10:00');
    await settle(h);
    const mark = h.fakes.email.sent.length;
    const tuesday = instant(freshDay(1), '10:00', ZONE);
    const moved = await done(expect, ada.d, M.PortalBookingsUpdate, { id: booked.id, startsAt: tuesday }, 'Ada moving it to Tuesday, days before');
    expect.equal(new Date(moved.startsAt).toISOString(), new Date(tuesday).toISOString(), 'the booking moves');
    await settle(h);
    expect.ok(mailsTo(h, ada.contact.email ?? '', mark).length >= 1, 'Ada is told');
    expect.ok((await notes(h, expect, KIM, [booked.id])) >= 1, 'and so is Kim, the assigned User');
    const last = await lastEntry(h, booked.id);
    expect.equal([last.principalKind, last.principalId], ['member', ada.contact.id], 'the Activity log names Ada as a Member');
  },
  'memberships.portal.booking.ac1': async ({ h, expect }) => {
    const cal = await massage(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const at = instant(freshDay(), '10:00', ZONE);
    const mark = h.fakes.email.sent.length;
    const booked = await done(expect, ada.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt: at }, "Ada booking 'Massage' on Monday at 10:00");
    expect.equal(booked.calendarId, cal.id, "on 'Massage'");
    const staff = await done(expect, rest(h, USER), K.BookingGet, { id: booked.id }, 'Sam reading the booking on the Calendar');
    expect.equal([staff.contactId, new Date(staff.start).toISOString()], [ada.contact.id, new Date(at).toISOString()], "the booking is made for Ada's Contact at 10:00");
    expect.ok((await bookingsOf(expect, ada.d, 'Ada listing her bookings')).some((b) => b.id === booked.id), 'it shows in her portal');
    await settle(h);
    expect.ok(mailsTo(h, ada.contact.email ?? '', mark).length >= 1, 'she gets the confirmation at her stored email');
  },
  'memberships.portal.booking.ac2': async ({ h, expect }) => {
    const cal = await massage(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const bob = await member(h, expect, 'Bob', { open: false });
    const his = await done(expect, bob.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt: instant(freshDay(), '11:00', ZONE) }, 'Bob booking Monday');
    asMissing(expect, await call(ada.d, M.PortalBookingsUpdate, { id: his.id, cancel: true }), await call(ada.d, M.PortalBookingsUpdate, { id: MISSING, cancel: true }), "Ada opening Bob's booking by its id");
    expect.ok(!(await bookingsOf(expect, ada.d, 'Ada listing her bookings')).some((b) => b.id === his.id), "Bob's booking is not among hers");
    expect.equal((await done(expect, rest(h, USER), K.BookingGet, { id: his.id }, "reading Bob's booking")).status === 'cancelled', false, "Bob's booking stands");
  },
  'memberships.portal.booking.ac3': async ({ h, expect }) => {
    const cal = await massage(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const bob = await member(h, expect, 'Bob', { open: false });
    const at = instant(freshDay(), '10:00', ZONE);
    await done(expect, bob.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt: at }, 'Bob booking Monday at 10:00 a moment before');
    const message = refused(expect, await call(ada.d, M.PortalBookingsCreate, { calendarId: cal.id, startsAt: at }), 'invalid_input', 'Ada confirming the same slot', 'startsAt');
    mentions(expect, message, ['taken'], 'the refusal says the slot is taken');
    expect.ok(/\d/.test(message.replace(/taken/i, '')), `and offers the next free slots: ${message}`);
    expect.equal(await bookingsOf(expect, ada.d, 'Ada listing her bookings'), [], 'nothing is booked for her');
  },
  'memberships.portal.booking.ac4': async ({ h, expect }) => {
    await massage(h, expect);
    const training = await calendar(h, expect, `Staff training ${Date.now().toString(36)}`, { timeZone: ZONE, durationMinutes: 60, slotIntervalMinutes: 60, assignment: { mode: 'one', userIds: [userId(h, KIM)], bookerPicks: false } });
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const at = instant(freshDay(), '10:00', ZONE);
    asMissing(expect, await call(ada.d, M.PortalBookingsCreate, { calendarId: training.id, startsAt: at }), await call(ada.d, M.PortalBookingsCreate, { calendarId: MISSING, startsAt: at }), "Ada booking 'Staff training' by its id");
    expect.equal(await bookingsOf(expect, ada.d, 'Ada listing her bookings'), [], 'nothing is booked');
  },
} satisfies Bindings;

