// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { ADMIN, OWNER, allDay, asVisitor, calendar, freshDay, instant, ok, rest, slotsOn, visitor, type BookingOut } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (out: { ok: boolean; error?: { code: string; message: string } }) => (out.ok ? 'ok' : `${out.error?.code ?? ''}: ${out.error?.message ?? ''}`);

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;
const weekdays = (timeZone: string, opens: string, closes: string) => ({ timeZone, weekly: WEEKDAYS.map((day) => ({ day, windows: [{ opens, closes }] })), exceptions: [] });

async function nineToFiveNarrowed(): Promise<{ id: string; name: string }> {
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: weekdays('Europe/London', '08:00', '19:00') }), "setting Sam's own hours");
  const cal = await calendar(h, { timeZone: 'America/New_York', hours: weekdays('America/New_York', '09:00', '17:00'), assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  return { id: cal.id, name: ok<{ name: string }>(await rest(h, ADMIN).call('calendars.get', { id: cal.id }), 'reading the Calendar').name };
}

it("regression: a Calendar's slots stop where its User's own hours end, and calendars.slots.list names that User", async () => {
  const cal = await nineToFiveNarrowed();
  const day = freshDay(0);
  const out = ok<{ slots: { local: { time: string } }[]; narrowedBy: { userIds: string[] } }>(await visitor(h).call('calendars.slots.list', { calendarId: cal.id, from: day, to: day, timeZone: 'America/New_York' }), 'listing slots');
  const times = out.slots.map((s) => s.local.time);
  const samEnds = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(instant(day, '19:00', 'Europe/London')));
  const [hours = 0, minutes = 0] = samEnds.split(':').map(Number);
  const lastStart = hours * 60 + minutes - 30;
  const last = `${String(Math.floor(lastStart / 60)).padStart(2, '0')}:${String(lastStart % 60).padStart(2, '0')}`;
  expect({ first: times[0], last: times.at(-1), narrowedBy: out.narrowedBy.userIds }, `${day}: Sam's hours end at ${samEnds} New York time`).toEqual({ first: '09:00', last, narrowedBy: [h.world.user('Sam').id] });
}, 5 * 60_000);

it("regression: the Calendar's Availability screen says so when its User's own hours cut its hours short (9-5 set, 9-2 offered)", async () => {
  const cal = await nineToFiveNarrowed();
  const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'settings/calendars'));
  await page.waitForLoadState('networkidle');
  await page.getByTestId('calendar-row').filter({ hasText: cal.name }).getByRole('button', { name: cal.name, exact: true }).click();
  await page.getByRole('tab', { name: /availability/i }).click();
  await page.getByTestId('availability').waitFor();
  await page.waitForTimeout(1500);
  const panel = await page.getByTestId('availability').innerText();
  const saysNarrowed = /narrow|leaves? out|outside (?:the |their |its )?(?:own )?(?:weekly )?hours|fewer (?:slots|times)|weekly hours of|until 2(?::00)? ?pm|until 14:00/i.test(panel);
  expect(saysNarrowed, `the Availability tab: ${panel.replace(/\s+/g, ' ').slice(0, 600)}`).toBe(true);
}, 5 * 60_000);

it('regression: a slot one visitor booked is not offered to the next, and booking it again is refused as taken', async () => {
  const cal = await calendar(h, { hours: allDay('Europe/London'), assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: allDay('UTC') }), "setting Sam's hours");
  const day = freshDay(1);
  const slot = (await slotsOn(visitor(h), cal.id, day))[0];
  if (!slot) throw new Error(`no slot on ${day}`);
  ok<BookingOut>(await asVisitor(h, cal.id, { start: slot.start }), 'the first visitor books');
  const offered = (await slotsOn(visitor(h), cal.id, day)).some((s) => s.start === slot.start);
  const again = said(await asVisitor(h, cal.id, { start: slot.start }));
  expect({ offered, again: again.startsWith('invalid_input: ') && /taken/i.test(again) }, `the second visitor: ${again}`).toEqual({ offered: false, again: true });
}, 5 * 60_000);

it("regression: a booking moved with the visitor's link is messaged as moved, with its new time, and not as a new booking", async () => {
  const cal = await calendar(h, { hours: allDay('Europe/London'), assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: allDay('UTC') }), "setting Sam's hours");
  const day = freshDay(3);
  const made = ok<BookingOut>(await asVisitor(h, cal.id, { start: instant(day, '10:00', 'Europe/London') }), 'a visitor books');
  await h.engine?.settle();
  const token = ok<{ selfService: { token: string } | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: made.id }), 'reading the booking').selfService?.token ?? '';
  ok(await visitor(h).call('calendars.bookings.reschedule', { id: made.id, token, start: instant(day, '15:00', 'Europe/London') }), 'the visitor moves it');
  await h.engine?.settle();
  const { rows } = await h.pools.admin.query<{ subject: string | null; body: string }>(
    "SELECT subject, body FROM messages WHERE contact_id = (SELECT contact_id FROM bookings WHERE id = $1) AND direction = 'outbound'",
    [made.id],
  );
  const subjects = rows.map((r) => r.subject ?? '');
  const moved = rows.filter((r) => /moved/i.test(r.subject ?? ''));
  expect({ messages: rows.length, moved: moved.length, newTime: moved.some((r) => r.body.includes('3:00') || r.body.includes('15:00')) }, `subjects: ${JSON.stringify(subjects)}`).toEqual({ messages: 2, moved: 1, newTime: true });
}, 5 * 60_000);

it('regression: a revoked API key is told it was revoked, not that it is signed out', async () => {
  const made = ok<{ key: { id: string }; secret: string }>(await rest(h, OWNER, null).call('keys.create', { name: `TR cal key ${Date.now()}`, kind: 'scoped', rights: { contacts: ['view'] } }), 'a scoped key');
  const asKey = (): Driver => h.app({ id: made.key.id, secret: made.secret }, { subAccount: 'Acme' }).driver('rest');
  const before = said(await asKey().call('contacts.list', {}));
  ok(await rest(h, OWNER, null).call('keys.revoke', { id: made.key.id }), 'revoking it');
  const after = said(await asKey().call('contacts.list', {}));
  expect({ before, saysRevoked: /revoked/i.test(after) }, `after the revoke: ${after}`).toEqual({ before: 'ok', saysRevoked: true });
}, 5 * 60_000);
