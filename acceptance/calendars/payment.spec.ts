// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import {
  K, NO_PAYMENT_SETTINGS, R, allDay, approvalOf, call, done, forbidden, getCalendar, offers, release, rest, sameAt, slotsOn, track, userId, visitor, withRole, workHours,
} from '../_support/calendars.ts';
import { attentionMentions, deliver } from '../_support/money.ts';
import { twoReady } from '../_support/payments.ts';
import { ADA, BOB, PAY_TOOLS, assistantOf, gbp, mailsTo, paidCalendar, pay, refundFailsNext, settled, sleep } from './helpers-booking.ts';
import { ident } from '../_support/steps.ts';

const DATE = '2027-10-15';
const START = '2027-10-15T13:00:00Z';
const END = '2027-10-15T14:00:00Z';
const SETUP = ['calendars.create', 'calendars.schedules.set', 'calendars.get', 'calendars.bookings.get', 'calendars.bookings.cancel', ...PAY_TOOLS] as const;

export const uses = {
  'calendars.booking.pay.ac1': [...SETUP],
  'calendars.booking.pay.ac2': [...SETUP],
  'calendars.booking.pay.ac3': [...SETUP, 'calendars.bookings.list'],
  'calendars.booking.pay.ac4': [...SETUP, 'calendars.bookings.list'],
  'calendars.booking.pay.ac5': [...SETUP, 'needs-attention.list'],
  'calendars.booking.pay.ac6': [...SETUP, 'calendars.slots.list'],
  'calendars.booking.pay.ac7': [...SETUP, 'payments.accounts.set-default'],
  'calendars.booking.pay.ac8': [...SETUP, 'payments.accounts.set-default', 'approvals.get'],
  'calendars.booking.pay.ac9': [...SETUP],
};

const kimHours = (h: Parameters<typeof workHours>[0], expect: Parameters<typeof workHours>[1]) => workHours(h, expect, 'Kim', allDay('Europe/London'));

async function hold(h: Parameters<typeof workHours>[0], expect: Parameters<typeof workHours>[1], calendarId: string, who = ADA(h)) {
  return track(await done(expect, visitor(h), K.BookingCreate, { calendarId, person: who, local: { date: DATE, time: '14:00' }, timeZone: 'Europe/London' }, `${who.firstName} holds 14:00`));
}

export default {
  'calendars.booking.pay.ac1': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar, paymentAccountId } = await paidCalendar(h, expect);
      const held = await hold(h, expect, calendar.id);
      expect.equal(held.status, 'held', 'the slot is held while payment is pending');
      await pay(h, expect, held, paymentAccountId);
      const booked = await settled(h, expect, held.id, (b) => b.status === 'booked', 'the payment books her');
      sameAt(expect, booked.start, START, 'the booking starts');
      sameAt(expect, booked.end, END, 'the booking ends');
      expect.equal(booked.userIds, [userId(h, 'Kim')], 'she is booked with Kim');
      expect.equal(booked.payment.status, 'paid', 'the payment is linked');
      expect.equal(booked.payment.paymentAccountId, paymentAccountId, 'on that Payment account');
      expect.equal(booked.payment.paymentIds.length, 1, 'one payment');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.pay.ac2': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar, paymentAccountId } = await paidCalendar(h, expect, { holdSeconds: 2 });
      const held = await hold(h, expect, calendar.id);
      await sleep(3_000);
      await pay(h, expect, held, paymentAccountId);
      const booked = await settled(h, expect, held.id, (b) => b.status === 'booked', 'the late payment books the free slot');
      expect.equal(booked.userIds, [userId(h, 'Kim')], 'she is booked with Kim');
      expect.equal(booked.payment.status, 'paid', 'the payment is linked');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.pay.ac3': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar, paymentAccountId } = await paidCalendar(h, expect, { holdSeconds: 2 });
      const ada = await hold(h, expect, calendar.id);
      await sleep(3_000);
      const bob = await hold(h, expect, calendar.id, BOB(h));
      await pay(h, expect, bob, paymentAccountId);
      await settled(h, expect, bob.id, (b) => b.status === 'booked', "Bob's payment books him");
      const mark = h.fakes.email.sent.length;
      const refundsBefore = h.fakes.payments.refunds.length;
      await pay(h, expect, ada, paymentAccountId);
      const late = await settled(h, expect, ada.id, (b) => b.payment.status === 'refunded', "Ada's late payment is refunded");
      expect.ok(late.status !== 'booked', 'Ada gets no booking');
      expect.equal(late.payment.refunded, gbp(60), 'the refund is in full');
      expect.equal(late.payment.paymentAccountId, paymentAccountId, 'on the Payment account that took it');
      expect.equal(h.fakes.payments.refunds.length - refundsBefore, 1, 'one refund goes out at once');
      const list = await done(expect, rest(h, 'Acme Admin'), K.BookingList, { filter: 'upcoming', from: DATE, to: DATE, calendarIds: [calendar.id], timeZone: 'UTC' }, 'listing the day');
      expect.equal(list.bookings.filter((b) => b.status === 'booked').map((b) => b.id), [bob.id], "Kim has only Bob's booking");
      const refundMail = () => mailsTo(h, mark, ident(h, 'ada@example.com')).some((m) => /refund/i.test(`${m.subject} ${m.text ?? ''} ${m.html ?? ''}`));
      for (let i = 0; i < 30 && !refundMail(); i++) {
        await h.engine?.settle();
        await h.dispatch?.settle();
        await sleep(500);
      }
      expect.ok(refundMail(), 'Ada is told the time ran out and her money is refunded');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.pay.ac4': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar, paymentAccountId } = await paidCalendar(h, expect);
      const held = await hold(h, expect, calendar.id);
      const { event } = await pay(h, expect, held, paymentAccountId);
      await settled(h, expect, held.id, (b) => b.status === 'booked', 'her payment books her');
      expect.done(await deliver(h, paymentAccountId, event), 'the provider sends the same event again');
      await sleep(1_000);
      const after = await done(expect, rest(h, 'Acme Admin'), K.BookingGet, { id: held.id }, 'reading the booking');
      expect.equal(after.payment.paymentIds.length, 1, 'still one payment');
      const list = await done(expect, rest(h, 'Acme Admin'), K.BookingList, { filter: 'upcoming', from: DATE, to: DATE, calendarIds: [calendar.id], timeZone: 'UTC' }, 'listing the day');
      expect.equal(list.bookings.length, 1, 'still one booking');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.pay.ac5': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar, paymentAccountId } = await paidCalendar(h, expect, { holdSeconds: 2 });
      const ada = await hold(h, expect, calendar.id);
      await sleep(3_000);
      const bob = await hold(h, expect, calendar.id, BOB(h));
      await pay(h, expect, bob, paymentAccountId);
      await settled(h, expect, bob.id, (b) => b.status === 'booked', 'Bob is booked');
      refundFailsNext(h);
      await pay(h, expect, ada, paymentAccountId);
      await sleep(2_000);
      const late = await done(expect, rest(h, 'Acme Admin'), K.BookingGet, { id: ada.id }, 'reading her booking');
      expect.ok(late.status !== 'booked', 'Ada still has no booking');
      await attentionMentions(expect, h, 'Acme Admin', ['refund'], 'Needs attention shows the failed refund', 'Acme');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.pay.ac6': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar } = await paidCalendar(h, expect, { holdSeconds: 2 });
      await hold(h, expect, calendar.id);
      expect.ok(!offers(await slotsOn(h, expect, calendar.id, DATE, { timeZone: 'Europe/London' }, visitor(h)), START), 'the held slot is not offered');
      await sleep(2_500);
      expect.ok(offers(await slotsOn(h, expect, calendar.id, DATE, { timeZone: 'Europe/London' }, visitor(h)), START), 'right after the hold expires, the slot is offered to Bob');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.pay.ac7': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const { calendar } = await paidCalendar(h, expect);
    expect.equal(calendar.payment?.paymentAccountId, first.id, 'Massage uses the default Payment account');
    await withRole(h, 'Sam', NO_PAYMENT_SETTINGS, async () => {
      const payment = { ...(calendar.payment ?? { price: gbp(60), holdSeconds: 600 }), paymentAccountId: second.id };
      forbidden(expect, await call(rest(h, 'Sam'), K.CalendarUpdate, { id: calendar.id, payment }), 'picking another Payment account');
    });
    expect.equal((await getCalendar(h, expect, calendar.id)).payment?.paymentAccountId, first.id, 'the Payment account is unchanged');
  },

  'calendars.booking.pay.ac8': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const { calendar } = await paidCalendar(h, expect);
    const { d } = assistantOf(h, 'Acme Admin');
    const payment = { ...(calendar.payment ?? { price: gbp(60), holdSeconds: 600 }), paymentAccountId: second.id };
    const approvalId = approvalOf(expect, await call(d, K.CalendarUpdate, { id: calendar.id, payment }), 'the assistant picks another Payment account');
    const approval = await done(expect, rest(h, 'Acme Admin'), R.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal(approval.status, 'waiting', 'the change waits for a person in the Approvals list');
    expect.equal((await getCalendar(h, expect, calendar.id)).payment?.paymentAccountId, first.id, 'the old Payment account stays until someone approves');
  },

  'calendars.booking.pay.ac9': async ({ h, expect }) => {
    try {
      await kimHours(h, expect);
      const { calendar, paymentAccountId } = await paidCalendar(h, expect, { deposit: 15 });
      const held = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: calendar.id, person: ADA(h), local: { date: DATE, time: '14:00' }, timeZone: 'Europe/London', pay: 'deposit' }, 'Ada books with a deposit'));
      await pay(h, expect, held, paymentAccountId);
      const booked = await settled(h, expect, held.id, (b) => b.status === 'booked', 'the deposit books her');
      expect.equal(booked.payment.paid, gbp(15), 'the deposit is paid');
      expect.equal(booked.payment.due, gbp(45), 'the rest shows as due');
      expect.equal(booked.payment.status, 'part-paid', 'the booking is part-paid');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
