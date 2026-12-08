// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Harness } from '../src/index.ts';
import { ADMIN, allDay, contact, freshDay, ok, rest, roomCalendar } from './attack-calendars.ts';

const calendarName = 'Paper & <b>Print</b> consultations';
const customer = 'morgan@willow-studio.example';
let h: Harness;
let manageUrl: URL;
let confirmation: EmailMessage;
let moved: EmailMessage;

async function delivered(mark: number): Promise<EmailMessage> {
  await h.engine!.settle();
  const messages = h.fakes.email.sent.slice(mark).filter(mail => mail.to.includes(customer));
  expect(messages).toHaveLength(1);
  return messages[0]!;
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  const staff = rest(h, ADMIN);
  const { cal } = await roomCalendar(h, { name: calendarName, timeZone: 'UTC', hours: allDay('UTC') }, 'UTC');
  const contactId = await contact(h, { firstName: 'Morgan', email: customer });
  const day = freshDay();
  const firstMark = h.fakes.email.sent.length;
  const booking = ok<{ id: string }>(await staff.call('calendars.bookings.create', {
    calendarId: cal.id, contactId, start: day + 'T10:00:00Z',
  }), 'booking the consultation');
  confirmation = await delivered(firstMark);
  const { selfService } = ok<{ selfService: { link: string } }>(
    await staff.call('calendars.bookings.get', { id: booking.id }), 'reading the appointment’s customer address',
  );
  manageUrl = new URL(selfService.link);
  const nextMark = h.fakes.email.sent.length;
  ok(await staff.call('calendars.bookings.reschedule', { id: booking.id, start: day + 'T12:00:00Z' }), 'moving the consultation');
  moved = await delivered(nextMark);
}, 180_000);

afterAll(async () => { await h?.close(); });

async function followEmail(message: EmailMessage) {
  expect(message.text).toContain(manageUrl.href);
  const browser = await h.browser();
  const phone = await browser.page({ host: manageUrl.host, phone: { width: 390, height: 844 } });
  try {
    await phone.setContent(message.html ?? '');
    expect(await phone.locator('body').innerText()).toContain(calendarName);
    expect(await phone.locator('b').filter({ hasText: 'Print' }).count()).toBe(0);
    const matchingLinks = phone.getByRole('link', { name: /\S/ }).and(phone.locator(
      'a[href=' + JSON.stringify(manageUrl.href) + ']',
    ));
    expect(await matchingLinks.count(), 'the advertised booking address has a clickable link in the delivered HTML').toBeGreaterThan(0);
    await matchingLinks.first().click();
    await phone.getByRole('heading', { name: calendarName, exact: true }).waitFor();
    await phone.getByTestId('booking-manage-change').waitFor();
    await phone.getByTestId('booking-manage-cancel').waitFor();
    expect(phone.url()).toBe(manageUrl.href);
  } finally {
    await phone.context().close();
  }
}

it('opens the customer’s appointment from a native link in the booking confirmation on a phone', async () => {
  await followEmail(confirmation);
}, 90_000);

it('opens the same appointment from a native link in the reschedule email on a fresh phone', async () => {
  await followEmail(moved);
}, 90_000);
