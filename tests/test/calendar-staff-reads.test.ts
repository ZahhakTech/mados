// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-account.ts';

let h: Harness;
const calendarName = 'Workshop appointments';
let staffName: string;
beforeAll(async () => {
  h = await boot();
  const owner = rest(h, 'Acme Owner', 'Acme');
  const staff = ok<{ users: { id: string; name: string }[] }>(await owner.call('users.list', { limit: 200 }), 'read active staff');
  const member = staff.users.find(u => u.id === h.world.user('Acme Admin').id);
  if (!member) throw new Error('The assigned staff member is missing');
  staffName = member.name;
  ok(await owner.call('calendars.create', { name: calendarName, timeZone: 'UTC', assignment: {
    mode: 'round-robin', userIds: [member.id, h.world.user('Acme Owner').id], bookerPicks: true,
  } }), 'create a team calendar');
}, 180_000);
afterAll(async () => { await h?.close(); });

it.each([390, 1280])('loads the staff directory on demand for calendar filters and booking at %i px', async width => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Owner', subAccount: 'Acme' });
  const reads: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/users/list' && url.searchParams.get('limit') === '200') {
      reads.push(url.searchParams.get('removed') === 'true' ? 'removed' : 'active');
    }
  });
  try {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(browser.path('Acme', 'calendars'));
    const manage = page.getByTestId('manage-view-toggle');
    await manage.waitFor();
    await page.waitForLoadState('networkidle');
    expect.soft(reads.slice(), 'opening the calendar with both controls closed').toEqual([]);
    await manage.click();
    const member = page.getByTestId('staff-filter').getByRole('checkbox', { name: staffName, exact: true });
    await member.waitFor();
    expect.soft(reads.slice(), 'Manage view names active staff').toEqual(['active']);
    await page.getByTestId('manage-view').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByTestId('book-appointment').click();
    const calendar = page.locator('#book-calendar');
    if (!(await calendar.innerText()).includes(calendarName)) {
      await calendar.click();
      await page.getByRole('option').filter({ hasText: calendarName }).click();
    }
    await page.getByTestId('book-user').click();
    await page.getByRole('option', { name: staffName, exact: true }).waitFor();
  } finally { await page.context().close(); }
}, 120_000);
