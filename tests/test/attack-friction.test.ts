// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootAccount, brandNamed, newClient, plan, rest as accountRest, sellThrough } from './attack-account.ts';
import { AGENCY, OWNER as HARBOR_OWNER, call as billingCall, onPlan, withHarness } from './attack-billing.ts';
import { ADMIN, asVisitor, calendar, code, contact, daily, email, freshDay, instant, iso, ok, rest, said, userId, type BookingOut } from './attack-calendars.ts';
import { fresh } from './attack-conversations.ts';
import { usd } from './attack-payments.ts';
import { OWNER, bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 120_000);
afterAll(async () => {
  await h?.close();
});

describe('staff book outside hours and inside the notice, as users expect', () => {
  let calendarId = '';
  beforeAll(async () => {
    const admin = rest(h, ADMIN);
    ok(await admin.call('calendars.schedules.set', { userId: userId(h, 'Sam'), hours: daily('Europe/London', '09:00', '17:00') }), "setting Sam's hours");
    calendarId = (
      await calendar(h, {
        timeZone: 'Europe/London',
        hours: daily('Europe/London', '09:00', '17:00'),
        noticeMinutes: 48 * 60,
        assignment: { mode: 'one', userIds: [userId(h, 'Sam')], bookerPicks: false },
      })
    ).id;
  }, 60_000);

  const sam = () => rest(h, 'Sam');
  const samsAgent = () => h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
  const kim = () => rest(h, 'Kim');

  it('a User books themselves at 03:00, outside their schedule and the Calendar\'s hours', async () => {
    const outcome = await sam().call('calendars.bookings.create', { calendarId, start: instant(freshDay(1), '03:00', 'Europe/London'), contactId: await contact(h) });
    expect(code(outcome), `Sam booking 03:00: ${said(outcome)}`).toBe('ok');
  }, 60_000);

  it('an agent acting for a User books 21:30, outside the hours', async () => {
    const outcome = await samsAgent().call('calendars.bookings.create', { calendarId, start: instant(freshDay(2), '21:30', 'Europe/London'), person: { firstName: 'Ag', email: email() } });
    expect(code(outcome), `Sam's agent booking 21:30: ${said(outcome)}`).toBe('ok');
  }, 60_000);

  it('another User books Sam at 07:10, off the slot grid and outside the hours', async () => {
    const outcome = await kim().call('calendars.bookings.create', { calendarId, start: instant(freshDay(3), '07:10', 'Europe/London'), contactId: await contact(h) });
    expect(code(outcome), `Kim booking Sam at 07:10: ${said(outcome)}`).toBe('ok');
  }, 60_000);

  it('a User and their agent book an hour from now, inside the two days\' notice', async () => {
    const soon = Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000;
    for (const [i, d] of [sam(), samsAgent()].entries()) {
      const outcome = await d.call('calendars.bookings.create', { calendarId, start: iso(soon + i * 3_600_000), person: { firstName: 'Soon', email: email() } });
      expect(code(outcome), `booking ${i} an hour ahead: ${said(outcome)}`).toBe('ok');
    }
  }, 60_000);

  it('a User moves a booking to 23:00, outside the hours', async () => {
    const day = freshDay(4);
    const booking = ok<BookingOut>(await sam().call('calendars.bookings.create', { calendarId, start: instant(day, '10:00', 'Europe/London'), contactId: await contact(h) }), 'booking 10:00');
    const outcome = await samsAgent().call('calendars.bookings.reschedule', { id: booking.id, start: instant(day, '23:00', 'Europe/London') });
    expect(code(outcome), `moving to 23:00: ${said(outcome)}`).toBe('ok');
  }, 60_000);

  it('a visitor stays bound: 03:00 is refused from the booking page', async () => {
    const outcome = await asVisitor(h, calendarId, { start: instant(freshDay(5), '03:00', 'Europe/London') });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
  }, 60_000);
});

describe('a write whose ask already holds is kept, not refused', () => {
  it('regression: our Plan changed to or started on the Plan it is on, or cancelled again, is refused instead of kept, which the usual baseline allows', async () => {
    await withHarness(async (b) => {
      await onPlan(b, AGENCY);
      const same = await billingCall(b, HARBOR_OWNER, null, 'billing.plan.change', { planId: AGENCY });
      expect.soft(code(same), `changing to the Agency Plan it is on: ${said(same)}`).toBe('ok');
      const started = await billingCall(b, HARBOR_OWNER, null, 'billing.subscription.start', { planId: AGENCY });
      expect.soft(code(started), `starting the Agency Plan it is on: ${said(started)}`).toBe('ok');
      ok(await billingCall(b, HARBOR_OWNER, null, 'billing.subscription.cancel', {}), 'cancelling the Plan');
      const again = await billingCall(b, HARBOR_OWNER, null, 'billing.subscription.cancel', {});
      expect.soft(code(again), `cancelling again: ${said(again)}`).toBe('ok');
    });
  }, 180_000);

  it('regression: a Sub-account put again on the Client plan it already waits on is refused instead of kept, which the usual baseline allows', async () => {
    const a = await bootAccount();
    try {
      const brand = await brandNamed(accountRest(a), 'Harbor Digital');
      await sellThrough(a, brand.id);
      const basic = await plan(a, brand.id, ['contacts']);
      const client = await newClient(a, brand.id);
      ok(await accountRest(a).call('client-plans.assign', { subAccountId: client.id, clientPlanId: basic.id }), 'assigning the plan');
      const again = await accountRest(a).call('client-plans.assign', { subAccountId: client.id, clientPlanId: basic.id });
      expect(code(again), `assigning the same plan again: ${said(again)}`).toBe('ok');
    } finally {
      await a.drop();
    }
  }, 180_000);

  it('regression: saving the consent defaults with the values they already hold is refused ("Nothing to change"), where the usual baseline saves silently', async () => {
    const owner = rest(h, OWNER);
    const input = { informationalOptOutsSpanChannels: { value: true } };
    expect(code(await owner.call('consent-settings.update', input)), 'the first save').toBe('ok');
    const again = await owner.call('consent-settings.update', input);
    expect(code(again), `saving the same values again: ${said(again)}`).toBe('ok');
  }, 60_000);

  it('regression: declining an erasure request a second time is refused as "already declined" (a second click on Decline), where it should be kept', async () => {
    const admin = rest(h, ADMIN);
    const request = ok<{ id: string }>(await admin.call('erasure-requests.create', { contactId: await contact(h), source: 'email' }), 'logging an erasure request');
    const reason = 'Invoices must be kept for seven years.';
    ok(await admin.call('erasure-requests.decline', { id: request.id, reason }), 'declining it');
    const again = await admin.call('erasure-requests.decline', { id: request.id, reason });
    expect(code(again), `declining it again: ${said(again)}`).toBe('ok');
  }, 60_000);

  it('regression: a clash resolved by moving its booking, sent again with the same new start, is refused as "already resolved" instead of kept', async () => {
    const owner = rest(h, OWNER);
    const makeClash = h.makers['clashe'];
    if (!makeClash) throw new Error('the Calendars module file declares no clash maker');
    const clashId = await makeClash({
      tool: 'calendars.clashes.resolve',
      field: 'id',
      subAccountId: h.world.subAccount('Acme').id,
      made: {},
      fakes: h.fakes,
      call: async (tool, input) => ok<Record<string, unknown>>(await owner.call(tool, input), `${tool}, making the clash`),
    });
    const open_ = ok<{ clashes: { id: string; bookingId: string }[] }>(await owner.call('calendars.clashes.list', { status: 'open' }), 'listing open clashes');
    const clash = open_.clashes.find((c) => c.id === clashId);
    if (!clash) throw new Error('the clash made is not open');
    const booking = ok<{ calendarId: string; start: string }>(await owner.call('calendars.bookings.get', { id: clash.bookingId }), 'reading its booking');
    const day = new Date(Date.parse(booking.start) + 7 * 86_400_000).toISOString().slice(0, 10);
    const open = ok<{ slots: { start: string }[] }>(await owner.call('calendars.slots.list', { calendarId: booking.calendarId, from: day, to: day }), 'listing free slots a week later');
    const start = open.slots[0]?.start;
    if (start === undefined) throw new Error('no free slot a week later');
    ok(await owner.call('calendars.clashes.resolve', { id: clashId, fix: 'reschedule', start }), 'moving the booking off the clash');
    const again = await owner.call('calendars.clashes.resolve', { id: clashId, fix: 'reschedule', start });
    expect(code(again), `moving it to the same start again: ${said(again)}`).toBe('ok');
  }, 60_000);

  it('regression: signing in again to a connected Facebook page, to add its linked Instagram account, is refused as "already connected", which the usual baseline allows', async () => {
    const page = fresh('Page');
    const insta = fresh('Insta');
    const owner = rest(h, OWNER);
    const first = ok<{ offered: { name: string }[] }>(
      await owner.call('channel-accounts.connect', { channel: 'facebook', name: page, credentials: { code: h.fakes.facebook.signIn({ name: page, linked: [{ name: insta, kind: 'professional' }] }) }, includeLinked: false }),
      'connecting the page alone',
    );
    expect(first.offered.map((o) => o.name)).toContain(insta);
    const again = await owner.call('channel-accounts.connect', { channel: 'facebook', name: page, credentials: { code: h.fakes.facebook.signIn({ name: page }) }, includeLinked: true });
    expect(code(again), `signing in to the page again to add its Instagram: ${said(again)}`).toBe('ok');
    expect((again.ok ? (again.data as { connected: { channel: string }[] }).connected : []).map((a) => a.channel)).toContain('instagram');
  }, 60_000);
});

describe('an invoice needs no Payment account', () => {
  it('regression: staff cannot draft an invoice in a Sub-account with no Payment account, to be paid in cash or by bank transfer, which the usual baseline allows', async () => {
    const admin = rest(h, ADMIN);
    expect(ok<{ accounts: unknown[] }>(await admin.call('payments.accounts.list', {}), 'listing Payment accounts').accounts, 'Acme has no Payment account').toHaveLength(0);
    const drafted = await admin.call('payments.invoices.create', { contactId: await contact(h), lines: [{ description: 'Setup', unitAmount: usd(100), quantity: 1 }] });
    expect(code(drafted), `drafting an invoice: ${said(drafted)}`).toBe('ok');
    const paid = await admin.call('payments.invoices.record-payment', { id: ok<{ id: string }>(drafted, 'the draft').id, amount: usd(100), method: 'cash' });
    expect(code(paid), `recording a cash payment: ${said(paid)}`).toBe('ok');
  }, 120_000);
});
