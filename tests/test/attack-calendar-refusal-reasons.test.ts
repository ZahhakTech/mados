// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { ADMIN, allDay, asVisitor, calendar, daily, freshDay, instant, ok, rest, slotsOn, visitor, type BookingOut } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: allDay('UTC') }), "setting Sam's hours");
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const said = (out: { ok: boolean; error?: { code: string; message: string } }) => (out.ok ? 'ok' : `${out.error?.code ?? ''}: ${out.error?.message ?? ''}`);

it("regression: a visitor refused a time outside the Calendar's hours is told it is outside the hours, booking it or moving to it", async () => {
  const cal = await calendar(h, { timeZone: 'Europe/London', hours: daily('Europe/London', '09:00', '17:00'), assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  const day = freshDay(2);
  const slot = (await slotsOn(visitor(h), cal.id, day))[0];
  if (!slot) throw new Error(`no slot on ${day}`);
  const made = ok<BookingOut>(await asVisitor(h, cal.id, { start: slot.start }), 'a visitor books');
  const token = ok<{ selfService: { token: string } | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: made.id }), 'reading the booking').selfService?.token ?? '';
  const late = instant(day, '19:00', 'Europe/London');
  const night = instant(day, '22:00', 'Europe/London');
  const move = said(await visitor(h).call('calendars.bookings.reschedule', { id: made.id, token, start: late }));
  const book = said(await asVisitor(h, cal.id, { start: night }));
  const outside = (s: string) => s.startsWith('invalid_input: ') && s.includes('outside the hours this Calendar is open');
  expect({ move: outside(move), book: outside(book) }, `move: ${move} | book: ${book}`).toEqual({ move: true, book: true });
}, 5 * 60_000);
