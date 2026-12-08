// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import * as P from '../contracts/payments.ts';
import * as PL from '../contracts/platform.ts';
import type { In, Out } from '../contracts/shared.ts';
import { ADMIN, K, USER, calendar, done, getBooking, poll, rest, userId, visitor, type Booking, type Calendar } from '../_support/calendars.ts';
import { deliver } from '../_support/money.ts';
import { paymentAccount } from '../_support/payments.ts';
import { ident } from '../_support/steps.ts';

export type Made = Out<typeof K.BookingCreate>;

let people = 0;
const RUN = Date.now().toString(36);

export function person(firstName: string, email?: string, extra: Partial<In<typeof K.BookingCreate>['person'] & object> = {}): NonNullable<In<typeof K.BookingCreate>['person']> {
  return { firstName, email: email ?? `${firstName.toLowerCase().replace(/[^a-z]/g, '')}.${RUN}${++people}@example.com`, ...extra };
}

export const ADA = (h: Harness): NonNullable<In<typeof K.BookingCreate>['person']> => ({ firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') });
export const BOB = (h: Harness): NonNullable<In<typeof K.BookingCreate>['person']> => ({ firstName: 'Bob', email: ident(h, 'bob@example.com') });

export const gbp = (units: number) => ({ amountMicros: Math.round(units * 1_000_000), currency: 'GBP' });
export const usdm = (units: number) => ({ amountMicros: Math.round(units * 1_000_000), currency: 'USD' });

export const PAY_TOOLS = ['payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive', 'payments.checkouts.complete'] as const;

export async function paidCalendar(
  h: Harness,
  expect: Expect,
  options: { name?: string; holdSeconds?: number; deposit?: number | null; refundFullHoursBefore?: number | null; who?: string; subAccount?: string } = {},
): Promise<{ calendar: Calendar; paymentAccountId: string }> {
  const account = await paymentAccount(h, expect, options.subAccount ?? 'Acme');
  const made = await calendar(
    h,
    expect,
    options.name ?? 'Massage',
    {
      timeZone: 'Europe/London',
      durationMinutes: 60,
      slotIntervalMinutes: 60,
      assignment: { mode: 'one', userIds: [userId(h, options.who ?? 'Kim')], bookerPicks: false },
      payment: {
        price: gbp(60),
        deposit: options.deposit === undefined || options.deposit === null ? null : gbp(options.deposit),
        paymentAccountId: account.id,
        holdSeconds: options.holdSeconds ?? 600,
        refundFullHoursBefore: options.refundFullHoursBefore ?? null,
        chargeRestHoursBefore: null,
      },
    },
    options.subAccount ? { subAccount: options.subAccount } : {},
  );
  return { calendar: made, paymentAccountId: account.id };
}

export async function pay(h: Harness, expect: Expect, made: Made, paymentAccountId: string, subAccount = 'Acme'): Promise<{ eventId: string; event: Parameters<typeof deliver>[2] }> {
  expect.ok(made.checkout, 'the booking has a checkout to pay');
  const checkoutId = made.checkout?.id ?? '';
  const before = h.fakes.payments.sent.length;
  const paid = await visitor(h, subAccount).call(P.CheckoutComplete.name, { id: checkoutId, card: P.FAKE_CARD });
  expect.done(paid, 'paying the booking checkout');
  const charge = h.fakes.payments.sent[before];
  if (!charge) throw new Error('the fake provider captured no charge for the booking');
  const event = { type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, checkoutId } };
  const outcome = await deliver(h, paymentAccountId, event);
  expect.done(outcome, 'the provider reports the payment');
  return { eventId: outcome.eventId, event: { ...event, id: outcome.eventId } };
}

export async function settled(h: Harness, expect: Expect, id: string, until: (b: Booking) => boolean, what: string, who = ADMIN, subAccount = 'Acme', ms = 20_000): Promise<Booking> {
  return poll(async () => {
    const b = await getBooking(h, expect, id, who, subAccount);
    return until(b) ? b : null;
  }, what, ms);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const CONSENT_TOOLS = ['consent.withdraw'] as const;

export async function optOut(h: Harness, expect: Expect, contactId: string, channel: string, purpose: string): Promise<void> {
  await done(expect, rest(h, ADMIN), CS.ConsentWithdraw, { contactId, channel, purpose, method: 'staff-request' }, `the Contact withdraws ${purpose} consent on ${channel}`);
}

export async function zoneOf(h: Harness, expect: Expect, who: string, timeZone: string): Promise<void> {
  await done(expect, rest(h, who), PL.PreferencesSet, { timeZone }, `${who} sets their time zone to ${timeZone}`);
}

export function says(outcome: Outcome, words: readonly string[]): boolean {
  const text = JSON.stringify(outcome.ok ? outcome.data : outcome.error).toLowerCase();
  return words.every((w) => text.includes(w.toLowerCase()));
}

export function assistantOf(h: Harness, who = USER, subAccount = 'Acme'): { d: Driver; grantId: string } {
  const a = h.assistant(who, { subAccount });
  return { d: a.driver('mcp'), grantId: a.grant.id };
}

export function mailsTo(h: Harness, mark: number, address: string) {
  return h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(address));
}

export function textsTo(h: Harness, mark: number, phone: string) {
  return h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone);
}

export function refundFailsNext(h: Harness, message = 'The refund could not be made.'): void {
  const payments = h.fakes.payments as unknown as { failNextRefund?: (failure: { code: string; message: string }) => void };
  if (!payments.failNextRefund) throw new Error("the harness's fake payments provider has no \"failNextRefund\" yet: a step needs the provider to refuse a refund");
  payments.failNextRefund({ code: 'refund_failed', message });
}
