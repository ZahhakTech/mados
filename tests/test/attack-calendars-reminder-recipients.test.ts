// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { roomCalendar, type BookingOut } from './attack-calendars.ts';
import { merge } from './attack-contacts.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund } from './attack-email.ts';
import { bootRecords, ok, OWNER, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
  await connectNumber(h, 'Acme');
  await fund(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const admin = () => rest(h, 'Acme Admin');
const owner = () => rest(h, OWNER);

async function sentTo(word: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ contact_id: string }>(
    "SELECT contact_id FROM messages WHERE body LIKE $1 AND status NOT IN ('blocked', 'cancelled', 'failed') ORDER BY created_at",
    [`%rmd${word}%`],
  );
  return rows.map((r) => r.contact_id);
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, ...extra }), `adding ${firstName} ${lastName}`).id;
}

async function reminded(contactId: string, word: string, channel: 'sms' | 'email'): Promise<BookingOut> {
  const { cal } = await roomCalendar(h, { name: 'Bayside Dental cleaning' });
  ok(await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 60, channel, body: `Bayside Dental reminder rmd${word} for {{contact.firstName}}` }], window: null }), 'reminders');
  const start = new Date(Math.ceil((h.clock.now() + 3 * HOUR) / HOUR) * HOUR).toISOString();
  return ok<BookingOut>(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start }), 'booking');
}

async function pastReminder(start: string): Promise<void> {
  await h.clock.advance(Math.max(0, Date.parse(start) - HOUR - h.clock.now()) + 5 * MINUTE);
  await h.engine?.settle();
  await h.dispatch?.settle();
}

describe('reminders reach only the booked Contact', () => {
  it("after the booked Contact is merged into another, the reminder goes once, to the kept Contact, never to the merged one's old address", async () => {
    const word = `merge${newId().slice(-6)}`;
    const oldEmail = `rosa.delgado.old.${word}@example.com`;
    const newEmail = `rosa.delgado.${word}@example.com`;
    const gone = await person('Rosa', 'Delgado', { email: oldEmail });
    const kept = await person('Rosa', 'Delgado', { email: newEmail });
    const booking = await reminded(gone, word, 'email');
    await merge(owner(), kept, gone);
    const after = ok<BookingOut>(await admin().call('calendars.bookings.get', { id: booking.id }), 'reading the booking');
    const mails = h.fakes.email.sent.length;
    await pastReminder(booking.start);
    const to = h.fakes.email.sent.slice(mails).filter((m) => JSON.stringify(m).includes(word)).map((m) => m.to);
    expect({ bookingContact: after.contactId, sentTo: await sentTo(word) }, `mails ${JSON.stringify(to)}`).toEqual({ bookingContact: kept, sentTo: [kept] });
  });

  it('two Contacts sharing one email address: the reminder goes once, to the booked one', async () => {
    const word = `sharedmail${newId().slice(-6)}`;
    const shared = `bayside.family.${word}@example.com`;
    const first = await person('Marcus', 'Bell', { email: shared });
    const made = await owner().call('contacts.create', { firstName: 'Elena', lastName: 'Bell', email: shared });
    if (!made.ok) {
      expect(made.error.code, `a second Contact with ${shared}: ${JSON.stringify(made.error)}`).toBe('invalid_input');
      return;
    }
    const second = (made.data as { id: string }).id;
    const booking = await reminded(second, word, 'email');
    await pastReminder(booking.start);
    expect({ sentTo: await sentTo(word) }, `Marcus is ${first}`).toEqual({ sentTo: [second] });
  });

  it('two Contacts sharing one phone number: the text reminder goes once, to the booked one', async () => {
    const word = `sharedphone${newId().slice(-6)}`;
    const number = phone();
    const first = await person('Marcus', 'Bell', { phone: number, email: `marcus.${word}@example.com` });
    const made = await owner().call('contacts.create', { firstName: 'Elena', lastName: 'Bell', phone: number, email: `elena.${word}@example.com` });
    if (!made.ok) {
      expect(made.error.code, `a second Contact with ${number}: ${JSON.stringify(made.error)}`).toBe('invalid_input');
      return;
    }
    const second = (made.data as { id: string }).id;
    const booking = await reminded(second, word, 'sms');
    await pastReminder(booking.start);
    const texts = h.fakes.sms.sent.filter((m) => m.body.includes(`rmd${word}`));
    expect({ sentTo: await sentTo(word), texts: texts.length }, `Marcus is ${first}`).toEqual({ sentTo: [second], texts: 1 });
  });

  it("a booking cancelled before its reminder is due reminds nobody, and one moved to another Contact's former time reminds only its own Contact", async () => {
    const word = `cancel${newId().slice(-6)}`;
    const rosa = await person('Rosa', 'Delgado', { email: `rosa.${word}@example.com` });
    const marcus = await person('Marcus', 'Bell', { email: `marcus.${word}@example.com` });
    const a = await reminded(rosa, `${word}a`, 'email');
    const b = await reminded(marcus, `${word}b`, 'email');
    ok(await admin().call('calendars.bookings.cancel', { id: a.id }), "cancelling Rosa's booking");
    ok(await admin().call('calendars.bookings.reschedule', { id: b.id, start: new Date(Date.parse(b.start) + HOUR).toISOString() }), "moving Marcus's booking an hour on");
    await pastReminder(new Date(Date.parse(b.start) + HOUR).toISOString());
    expect({ rosa: await sentTo(`${word}a`), marcus: await sentTo(`${word}b`) }).toEqual({ rosa: [], marcus: [marcus] });
  });
});
