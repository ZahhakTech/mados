// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { allDay, calendar } from './attack-calendars.ts';

let h: Harness;
beforeAll(async () => { h = await boot({ template: await acceptanceTemplate(), engine: true }); }, 600_000);
afterAll(async () => { await h?.close(); });

it('a separate mobile site displays Juniper’s published calendar using the copied iframe and keeps its own address', async () => {
  const staff = h.as('Owner of Juniper', { subAccount: 'Juniper' }).driver('rest');
  const title = 'Juniper spring workshop';
  const cal = await calendar(h, { name: title, timeZone: 'Asia/Tokyo', hours: allDay('Asia/Tokyo') }, staff);
  const published = await staff.call('calendars.pages.update', { calendarId: cal.id, published: true });
  if (!published.ok) throw new Error(published.error.message);
  const { embed } = published.data as { embed: string };
  const host = h.world.brand('Juniper').host;
  const target = /src="([^"]+)"/.exec(embed)?.[1] ?? '';
  expect(new URL(target).origin).toBe(`https://${host}`);
  const browser = await h.browser();
  const page = await browser.page({ host, phone: { width: 390, height: 844 } });
  const outside = 'http://127.0.0.1/juniper/workshops';
  try {
    await page.route(outside, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="viewport" content="width=device-width"><h1>Workshop dates</h1>${embed}` }));
    await page.goto(outside);
    const frame = page.frameLocator('iframe');
    const name = frame.getByTestId('booking-calendar-name');
    await name.waitFor();
    expect(await name.innerText()).toBe(title);
    expect(await page.getByRole('heading', { name: 'Workshop dates' }).isVisible()).toBe(true);
    expect(page.url()).toBe(outside);
    const unpublished = await staff.call('calendars.pages.update', { calendarId: cal.id, published: false });
    if (!unpublished.ok) throw new Error(unpublished.error.message);
    const response = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/calendars/pages/get'));
    await page.reload();
    const body = await (await response).json() as { data?: { available: boolean } };
    expect(body.data?.available).toBe(false);
    expect(await frame.getByTestId('booking-calendar-name').count()).toBe(0);
    expect(page.url()).toBe(outside);
  } finally {
    await page.context().close();
  }
}, 90_000);
