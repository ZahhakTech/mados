// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ADMIN, allDay, book, contact, ok, rest, roomCalendar } from './attack-calendars.ts';

const day = 86_400_000;
const now = new Date();
const thisMonday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (now.getUTCDay() + 6) % 7, 12);
let target = thisMonday + 7 * day;
if (new Date(target + day).getUTCMonth() !== now.getUTCMonth()) {
  const middle = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15, 12));
  target = middle.getTime() + ((8 - middle.getUTCDay()) % 7) * day;
}
const firstDay = new Date(target).toISOString().slice(0, 10);
const monday = ['Lina', 'Evan', 'Cora', 'Nora', 'Cora', 'Oscar'];
const tuesday = ['Dylan', 'Imani', 'Julia'];
const names = [...new Set([...monday, ...tuesday])];
const title = 'Studio open day';
let h: Harness;
const ids = new Map<string, string>();
let titledBooking = '';

beforeAll(async () => {
  h = await boot();
  const owner = rest(h, ADMIN);
  const { cal } = await roomCalendar(h, { name: 'Studio appointments', durationMinutes: 15, slotIntervalMinutes: 15, timeZone: 'UTC', hours: allDay('UTC'), windowDays: 90 }, 'UTC');
  for (const name of names) ids.set(name, await contact(h, { firstName: name, lastName: 'Brook' }));
  for (const [offset, people] of [monday, tuesday].entries()) {
    for (const [i, name] of people.entries()) {
      const row = await book(owner, { calendarId: cal.id, contactId: ids.get(name), start: new Date(target + offset * day + i * 900_000).toISOString() });
      if (name === 'Evan') {
        titledBooking = row.id;
        ok(await owner.call('calendars.bookings.update', { id: row.id, title }), 'give the open day an explicit title');
      }
    }
  }
}, 120_000);
afterAll(async () => { await h?.close(); });

it.each(['week', 'month'] as const)('resolves just visible untitled appointments on the %s grid, and opens the selected booking', async view => {
  const browser = await h.browser();
  const page = await browser.page({ as: ADMIN, subAccount: 'Acme', timezoneId: 'UTC' });
  const reads: URL[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/api/contacts/get') || (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids'))) reads.push(url);
  });
  try {
    await page.goto(browser.path('Acme', 'calendars'));
    await page.getByTestId('calendar-grid').waitFor();
    const next = page.getByRole('button', { name: 'Next', exact: true });
    if (view === 'week') {
      for (let start = thisMonday; start < target; start += 7 * day) await next.click();
    } else {
      await page.getByTestId('view-month').click();
      if (new Date(target).getUTCMonth() !== now.getUTCMonth()) await next.click();
    }

    const visible = view === 'week' ? names.filter(name => name !== 'Evan') : ['Lina', 'Cora', ...tuesday];
    const events = page.getByTestId('booking-event');
    for (const name of visible) await events.getByText(name + ' Brook', { exact: true }).first().waitFor();
    const titled = events.getByText(title, { exact: true });
    await titled.waitFor();
    if (view === 'month') {
      const cell = page.locator('[data-testid="month-day"][data-date="' + firstDay + '"]');
      expect(await cell.getByTestId('booking-event').count()).toBe(3);
      await cell.getByRole('button', { name: '+3 more' }).waitFor();
      expect(await events.getByText('Nora Brook').count()).toBe(0);
    } else {
      expect(await events.getByText('Cora Brook', { exact: true }).count()).toBe(2);
    }

    const knownIds = new Set(ids.values());
    const points = reads.filter(url => knownIds.has(url.searchParams.get('id') ?? ''));
    const batches = reads.filter(url => url.searchParams.getAll('ids').some(id => knownIds.has(id)));
    expect(points).toHaveLength(0);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.searchParams.get('count')).toBe('false');
    expect(batches[0]!.searchParams.getAll('ids').sort()).toEqual(visible.map(name => ids.get(name)!).sort());

    const individual = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname.endsWith('/api/contacts/get') && url.searchParams.get('id') === ids.get('Evan');
    });
    await titled.click();
    await individual;
    const panel = page.getByTestId('booking-sheet');
    await panel.getByTestId('booking-contact-link').getByText('Evan Brook', { exact: true }).waitFor();
    expect(await panel.getByTestId('booking-open-page').getAttribute('href')).toContain(titledBooking);
  } finally { await page.context().close(); }
}, 120_000);
