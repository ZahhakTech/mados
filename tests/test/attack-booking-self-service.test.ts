// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { ADMIN, BRAND, allDay, asVisitor, calendar, freshDay, ok, rest, slotsOn, visitor, type BookingOut } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await bootRecords();
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: h.world.user('Sam').id, hours: allDay('UTC') }), "setting Sam's hours");
  browser = await h.browser();
}, 600_000);
afterAll(async () => {
  await h?.close();
});

it("regression: a visitor's self-service link is a whole address on the Brand's host, and opens a page where they can change or cancel the booking", async () => {
  const host = h.world.brands.find((brand) => brand.name === BRAND)?.host ?? '';
  const cal = await calendar(h, { hours: allDay('Europe/London'), assignment: { mode: 'one', userIds: [h.world.user('Sam').id], bookerPicks: false } });
  const day = freshDay(2);
  const slot = (await slotsOn(visitor(h), cal.id, day))[0];
  if (!slot) throw new Error(`no slot on ${day}`);
  const made = ok<BookingOut>(await asVisitor(h, cal.id, { start: slot.start }), 'a visitor books');
  const link = ok<{ selfService: { token: string; link: string } | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: made.id }), 'reading the booking').selfService?.link ?? '';
  const page = await browser.page({ host });
  await page.goto(new URL(link, `https://${host}`).href);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(500);
  const body = await page.locator('body').innerText();
  expect({
    whole: link.startsWith(`https://${host}/`),
    notFound: /page not found/i.test(body),
    cancel: (await page.getByRole('button', { name: /cancel/i }).count()) > 0,
    change: (await page.getByRole('button', { name: /reschedule|change|move/i }).count()) > 0,
  }, `link ${link}; page: ${body.slice(0, 600)}`).toEqual({ whole: true, notFound: false, cancel: true, change: true });
}, 5 * 60_000);
