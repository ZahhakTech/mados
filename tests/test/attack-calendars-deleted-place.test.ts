// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, allDay, book, calendar, contact, freshDay, instant, ok, rest, userId } from './attack-calendars.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 240_000);
afterAll(async () => {
  await h.close();
});

async function ownersCalendar(subAccount: string) {
  const d = rest(h, OWNER, subAccount);
  ok(await d.call('calendars.schedules.set', { userId: userId(h, OWNER), hours: allDay('UTC') }), `setting the Owner's hours in ${subAccount}`);
  return calendar(h, { timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, OWNER)], bookerPicks: false } }, d);
}

async function bookInAcme(calendarId: string, start: string): Promise<string> {
  const out = await rest(h, OWNER, 'Acme').call('calendars.bookings.create', { calendarId, contactId: await contact(h), start });
  return out.ok ? 'booked' : out.error.message;
}

describe("a User's time held by a booking in another Sub-account", () => {
  it('while Cedar stands, its booking of the Owner holds that time in Acme, and an hour later is free', async () => {
    const day = freshDay();
    const start = instant(day, '10:00', 'UTC');
    const cedar = await ownersCalendar('Cedar');
    await book(rest(h, OWNER, 'Cedar'), { calendarId: cedar.id, contactId: await contact(h, {}, 'Cedar'), start }, 'booking the Owner in Cedar');
    const acme = await ownersCalendar('Acme');
    expect({ sameTime: await bookInAcme(acme.id, start), later: await bookInAcme(acme.id, instant(day, '11:00', 'UTC')) }).toEqual({ sameTime: 'That time is taken.', later: 'booked' });
  }, 5 * 60_000);

  it("regression: a booking left standing in a deleted Sub-account no longer holds its host's time elsewhere, and holds it again once the Sub-account is restored", async () => {
    const day = freshDay();
    const start = instant(day, '10:00', 'UTC');
    const noon = instant(day, '12:00', 'UTC');
    const cedar = await ownersCalendar('Cedar');
    for (const at of [start, noon]) await book(rest(h, OWNER, 'Cedar'), { calendarId: cedar.id, contactId: await contact(h, {}, 'Cedar'), start: at }, 'booking the Owner in Cedar');
    const acme = await ownersCalendar('Acme');
    const cedarId = h.world.subAccount('Cedar').id;
    ok(await rest(h, OWNER, null).call('clients.delete', { id: cedarId, confirmName: 'Cedar' }), 'deleting Cedar');
    expect(await bookInAcme(acme.id, start), 'with Cedar deleted, the Owner is free at that time in Acme').toBe('booked');
    ok(await rest(h, OWNER, null).call('clients.restore', { id: cedarId }), 'restoring Cedar');
    expect(await bookInAcme(acme.id, noon), "with Cedar restored, its other booking holds the Owner's time again").toBe('That time is taken.');
  }, 5 * 60_000);
});
