// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { holdQueued } from '../src/hold.ts';
import { roomCalendar, type BookingOut } from './attack-calendars.ts';
import { fund } from './attack-email.ts';
import { connectNumber, phone } from './attack-conversations.ts';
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

async function sentWith(contactId: string, word: string): Promise<number> {
  const { rows } = await h.pools.admin.query("SELECT 1 FROM messages WHERE contact_id = $1 AND body LIKE $2 AND status NOT IN ('blocked', 'cancelled', 'failed')", [contactId, `%${word}%`]);
  return rows.length;
}

async function reminded(word: string): Promise<{ booking: BookingOut; contactId: string }> {
  const { cal } = await roomCalendar(h);
  ok(await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 60, channel: 'sms', body: `Reminder ${word}` }], window: null }), 'reminders');
  const contactId = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: 'Ada', phone: phone(), email: `ada-${newId()}@example.com` }), 'Ada').id;
  const start = new Date(Math.ceil((h.clock.now() + 3 * HOUR) / HOUR) * HOUR).toISOString();
  const booking = ok<BookingOut>(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId, start }), 'booking Ada');
  return { booking, contactId };
}

describe('a booking reminder goes once', () => {
  it('the relay replaying the reminder\'s due event from before it went sends nothing more', async () => {
    const word = `remind${newId().slice(-6)}`;
    const { booking, contactId } = await reminded(word);
    const engine = h.engine;
    if (!engine) throw new Error('the engine runs in this harness');
    const mark = await engine.relay.mark();
    await h.clock.advance(Date.parse(booking.start) - HOUR - h.clock.now() + 5 * MINUTE);
    expect(await sentWith(contactId, word), 'the reminder went when due').toBe(1);
    await engine.relay.rewind(mark);
    await h.clock.advance(MINUTE);
    expect(await sentWith(contactId, word), 'the replayed due event sent it again').toBe(1);
  });

  it('a booking moved after its reminder went is reminded once more, for its new time', async () => {
    const word = `moved${newId().slice(-6)}`;
    const { booking, contactId } = await reminded(word);
    await h.clock.advance(Date.parse(booking.start) - HOUR - h.clock.now() + 5 * MINUTE);
    expect(await sentWith(contactId, word)).toBe(1);
    const start = Date.parse(booking.start);
    ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: new Date(start + 2 * HOUR).toISOString() }), 'moving it two hours on');
    await h.clock.advance(2 * HOUR);
    expect(await sentWith(contactId, word), 'one reminder for each time the booking held').toBe(2);
  });

  it('a reminder waiting to go when its booking is moved does not go for the old time, and goes once for the new one', async () => {
    const word = `waiting${newId().slice(-6)}`;
    const { booking } = await reminded(word);
    const texts = () => h.fakes.sms.sent.filter((m) => m.body.includes(word)).length;
    const start = Date.parse(booking.start);
    const queued = await holdQueued(h, 'engine.dispatch', 'run_at', { module: 'conversations' });
    try {
      await h.clock.advance(start - HOUR - h.clock.now() + 5 * MINUTE);
      expect(await queued.held(), `the reminder's send waits in the dispatch queue (texts so far ${texts()})`).toBeGreaterThan(0);
      ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: new Date(start + 2 * HOUR).toISOString() }), 'moving it two hours on while its reminder waits');
    } finally {
      await queued.release();
    }
    await h.engine?.settle();
    await h.clock.advance(MINUTE);
    expect(texts(), 'the reminder for the old time never goes').toBe(0);
    await h.clock.advance(2 * HOUR);
    expect(texts(), 'the new time is reminded once').toBe(1);
  });

  it("a User's send naming stillDue keeps none: it goes even when the booking it names is cancelled", async () => {
    const word = `user${newId().slice(-6)}`;
    const { booking, contactId } = await reminded(word);
    ok(await admin().call('calendars.bookings.cancel', { id: booking.id }), 'cancelling the booking');
    const out = await admin().call('conversations.send', {
      contactId,
      channel: 'sms',
      body: `Hello ${word}`,
      stillDue: { tool: 'calendars.reminders.due', input: { bookingId: booking.id, start: booking.start } },
    });
    const sent = ok<{ id: string }>(out, "Acme's Admin texts Ada, naming the cancelled booking's reminder check");
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ still_due: unknown; status: string; status_detail: string | null }>('SELECT still_due, status, status_detail FROM messages WHERE id = $1', [sent.id]);
    expect(rows[0]?.still_due ?? null, 'the message keeps no stillDue').toBeNull();
    expect(h.fakes.sms.sent.some((m) => m.body.includes(`Hello ${word}`)), `the text goes (${JSON.stringify(rows[0])})`).toBe(true);
  });
});
