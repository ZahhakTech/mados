// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import { K, NO_CREATE, addDays, allDay, cast, calendar, call, done, forbidden, freshDay, instant, refused, release, resource, rest, sameAt, track, visitor, withRole, workHours } from '../_support/calendars.ts';
import { declineNext } from '../_support/money.ts';
import { attentionAbout, paymentAccount, savedCard } from '../_support/payments.ts';
import { passTo, poll } from '../_support/steps.ts';
import { ADA, BOB, PAY_TOOLS, pay, settled, usdm } from './helpers-booking.ts';

const NY = 'America/New_York';
const PER_HOUR = 20;
const PER_DAY = 120;
const BASE = ['calendars.create', 'calendars.resources.create', 'calendars.bookings.get', 'calendars.bookings.cancel', ...PAY_TOOLS] as const;

export const uses = {
  'calendars.rental.book.ac1': [...BASE, 'calendars.slots.list'],
  'calendars.rental.book.ac2': [...BASE],
  'calendars.rental.book.ac3': [...BASE],
  'calendars.rental.book.ac4': [...BASE, 'contacts.create'],
  'calendars.rental.book.ac5': [...BASE, 'calendars.get'],
  'calendars.rental.book.ac6': [...BASE, 'payments.cards.save', 'needs-attention.list'],
};


type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

export async function vanHire(h: H, expect: E, deposit: { amount: ReturnType<typeof usdm>; restHoursBefore: number } | null = null) {
  const account = await paymentAccount(h, expect);
  const van = await resource(h, expect, 'Van', NY, allDay(NY));
  const cal = await calendar(h, expect, 'Van hire', {
    timeZone: NY,
    preset: 'rental',
    durationMinutes: 60,
    slotIntervalMinutes: 60,
    resources: { pick: 'all', resourceIds: [van.id] },
    assignment: { mode: 'one', userIds: [], bookerPicks: false },
    rental: { perHour: usdm(PER_HOUR), perDay: usdm(PER_DAY), addOns: [{ name: 'Roof rack', price: usdm(15), extraMinutes: 0 }] },
    payment: { price: null, deposit: deposit?.amount ?? null, paymentAccountId: account.id, holdSeconds: 600, refundFullHoursBefore: null, chargeRestHoursBefore: deposit?.restHoursBefore ?? null },
  });
  return { cal, van, paymentAccountId: account.id };
}

export async function rent(h: H, expect: E, calendarId: string, who: ReturnType<typeof ADA>, from: [string, string], to: [string, string], extra: { addOnIds?: string[]; pay?: 'deposit' } = {}) {
  return track(
    await done(
      expect,
      visitor(h),
      K.BookingCreate,
      { calendarId, person: who, local: { date: from[0], time: from[1] }, endLocal: { date: to[0], time: to[1] }, timeZone: NY, ...extra },
      `${who.firstName} rents from ${from.join(' ')} to ${to.join(' ')}`,
    ),
  );
}

export default {
  'calendars.rental.book.ac6': async ({ h, expect }) => {
    try {
      const { cal, paymentAccountId } = await vanHire(h, expect, { amount: usdm(50), restHoursBefore: 48 });
      const pickup = new Date(h.clock.now() + 4 * 86_400_000).toISOString().slice(0, 10);
      const made = await rent(h, expect, cal.id, ADA(h), [pickup, '10:00'], [pickup, '14:00'], { pay: 'deposit' });
      await pay(h, expect, made, paymentAccountId);
      const booked = await settled(h, expect, made.id, (b) => b.status === 'booked', 'Ada pays the deposit and is booked');
      await savedCard(h, expect, booked.contactId);
      const due = booked.payment.due;
      expect.ok(due !== null && due.amountMicros > 0, 'the rest is due');
      declineNext(h);
      const declinedBefore = h.fakes.payments.refused;
      const mails = h.fakes.email.sent.length;
      await passTo(h, Date.parse(booked.start) - 47 * 3_600_000);
      await poll(async () => (h.fakes.payments.refused > declinedBefore ? true : null), 'the rest to be charged to her saved card', 15_000).catch(() => undefined);
      expect.ok(h.fakes.payments.refused > declinedBefore, 'that day the rest is charged to her saved card, and declined');
      const after = await settled(h, expect, made.id, () => true, 'reading the booking');
      expect.equal([after.status, after.payment.due], ['booked', due], 'the booking stays booked with the rest unpaid');
      const email = ADA(h).email ?? '';
      await poll(async () => (h.fakes.email.sent.slice(mails).some((m) => m.to.includes(email) && /https?:\/\//.test(JSON.stringify(m))) ? true : null), 'a link for Ada to pay', 15_000).catch(() => undefined);
      expect.ok(h.fakes.email.sent.slice(mails).some((m) => m.to.includes(email) && /https?:\/\//.test(JSON.stringify(m))), 'Ada gets a link to pay');
      expect.ok((await attentionAbout(h, expect, [made.id, booked.contactId])).length > 0, 'Needs attention shows the failed payment');
    } finally {
      await release(h);
    }
  },

  'calendars.rental.book.ac1': async ({ h, expect }) => {
    try {
      const { cal, van, paymentAccountId } = await vanHire(h, expect);
      const friday = freshDay(4);
      const monday = addDays(friday, 3);
      const made = await rent(h, expect, cal.id, ADA(h), [friday, '10:00'], [monday, '10:00']);
      await pay(h, expect, made, paymentAccountId);
      const booked = await settled(h, expect, made.id, (b) => b.status === 'booked', 'Ada pays and is booked');
      sameAt(expect, booked.start, instant(friday, '10:00', NY), 'from Friday 10:00');
      sameAt(expect, booked.end, instant(monday, '10:00', NY), 'to Monday 10:00');
      expect.equal(booked.total, usdm(3 * PER_DAY), 'she is booked and charged for 3 days');
      expect.equal(booked.resourceIds, [van.id], "she has 'Van'");
      const other = await calendar(h, expect, 'Van day trips', { timeZone: NY, durationMinutes: 60, slotIntervalMinutes: 60, resources: { pick: 'all', resourceIds: [van.id] }, assignment: { mode: 'one', userIds: [], bookerPicks: false } });
      const sunday = await done(expect, visitor(h), K.SlotsList, { calendarId: other.id, from: addDays(friday, 2), to: addDays(friday, 2), timeZone: NY }, "listing another Calendar with 'Van' on Sunday");
      expect.equal(sunday.slots.length, 0, "'Van' is busy for that time on every Calendar");
    } finally {
      await release(h);
    }
  },

  'calendars.rental.book.ac2': async ({ h, expect }) => {
    try {
      const { cal } = await vanHire(h, expect);
      const ada = await rent(h, expect, cal.id, ADA(h), ['2027-03-13', '22:00'], ['2027-03-14', '06:00']);
      const bob = await rent(h, expect, cal.id, BOB(h), ['2027-11-06', '22:00'], ['2027-11-07', '06:00']);
      sameAt(expect, ada.start, '2027-03-14T03:00:00Z', "Ada's rental starts");
      sameAt(expect, ada.end, '2027-03-14T10:00:00Z', "Ada's rental ends");
      expect.equal(ada.total, usdm(7 * PER_HOUR), 'Ada is charged 7 hours');
      sameAt(expect, bob.start, '2027-11-07T02:00:00Z', "Bob's rental starts");
      sameAt(expect, bob.end, '2027-11-07T11:00:00Z', "Bob's rental ends");
      expect.equal(bob.total, usdm(9 * PER_HOUR), 'Bob is charged 9 hours');
    } finally {
      await release(h);
    }
  },

  'calendars.rental.book.ac3': async ({ h, expect }) => {
    try {
      const { cal } = await vanHire(h, expect);
      const friday = freshDay(4);
      await rent(h, expect, cal.id, ADA(h), [friday, '10:00'], [addDays(friday, 3), '10:00']);
      const charges = h.fakes.payments.sent.length;
      refused(
        expect,
        await call(visitor(h), K.BookingCreate, { calendarId: cal.id, person: BOB(h), local: { date: addDays(friday, 2), time: '10:00' }, endLocal: { date: addDays(friday, 2), time: '14:00' }, timeZone: NY }),
        'invalid_input',
        "Bob asks for 'Van' on Sunday",
      );
      expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
    } finally {
      await release(h);
    }
  },

  'calendars.rental.book.ac4': async ({ h, expect }) => {
    const { cal } = await vanHire(h, expect);
    const ada = await cast(h, expect, 'Ada Lovelace');
    const friday = freshDay(4);
    await withRole(h, 'Sam', NO_CREATE, async () => {
      forbidden(
        expect,
        await call(rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: ada.id, local: { date: friday, time: '10:00' }, endLocal: { date: friday, time: '14:00' }, timeZone: NY }),
        "renting 'Van' without create in Calendars",
      );
    });
  },

  'calendars.rental.book.ac5': async ({ h, expect }) => {
    try {
      const { cal } = await vanHire(h, expect);
      const read = await done(expect, rest(h, 'Acme Admin'), K.CalendarGet, { id: cal.id }, 'reading the add-ons');
      const rack = read.rental?.addOns.find((a) => a.name === 'Roof rack');
      expect.ok(rack?.id, "'Van hire' has 'Roof rack'");
      const friday = freshDay(4);
      const made = await rent(h, expect, cal.id, ADA(h), [friday, '10:00'], [friday, '14:00'], { addOnIds: [rack?.id ?? ''] });
      expect.ok(made.lines.some((l) => l.kind === 'add-on' && l.name === 'Roof rack'), "'Roof rack' is listed as its own line");
      expect.equal(made.total, usdm(4 * PER_HOUR + 15), 'the total includes the add-on');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
