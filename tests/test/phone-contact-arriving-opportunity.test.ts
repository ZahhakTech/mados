// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { opportunity, pipeline } from './attack-opportunities.ts';
import { client, closing } from './attack-phone-web.ts';

let h: Harness;
beforeAll(async () => { h = await boot({ template: await acceptanceTemplate(), engine: true }); }, 600_000);
afterAll(async () => { await h?.close(); });

it('keeps a phone tap on DND when the Contact’s open Opportunity arrives between touch-down and release', async () => {
  const contact = await client(h);
  const deal = await opportunity(h, await pipeline(h), { contactId: contact.id, name: 'Linden spring workshop' });
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Owner', subAccount: 'Acme', phone: { width: 360, height: 780 } });
  const hold = Promise.withResolvers<void>();
  let received = false;
  const contactPath = browser.path('Acme', `contacts/${contact.id}`);
  try {
    await page.route('**/api/opportunities/list*', async route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get('limit') !== '1' || !query.get('filter')?.includes(contact.id)) return route.fallback();
      const response = await route.fetch();
      received = true;
      await hold.promise;
      await route.fulfill({ response });
    });
    await page.goto(contactPath);
    await expect.poll(() => received, { timeout: 20_000 }).toBe(true);
    await page.getByTestId('glance-appointment').waitFor();
    const tab = page.getByTestId('detail-tab-dnd').filter({ visible: true });
    await tab.scrollIntoViewIfNeeded();
    const bounds = await tab.boundingBox();
    if (!bounds) throw new Error('The DND tab was not visible');
    const touch = await page.context().newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }] });
    hold.resolve();
    const link = page.getByTestId('glance-deal-link');
    await link.waitFor();
    expect(await link.getAttribute('href')).toContain(deal.id);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => tab.getAttribute('aria-selected'), { timeout: 4_000 }).toBe('true');
    expect(new URL(page.url()).pathname).toBe(contactPath);
    expect(await page.getByTestId('record-name').filter({ visible: true }).innerText()).toContain(contact.name);
  } finally {
    hold.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await closing(page);
  }
}, 90_000);
