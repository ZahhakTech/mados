// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { closing, opened, PHONES, textThread, WAIT } from './attack-phone-web.ts';

let h: Harness;
let browser: HarnessBrowser;
let thread: Awaited<ReturnType<typeof textThread>>;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  thread = await textThread(h);
}, 600_000);
afterAll(async () => { await h?.close(); });

for (const size of PHONES) {
  it(`at ${size.width}px touch, only the open thread gives up the module header and Back restores it`, async () => {
    const { page, coarse } = await opened(browser, 'conversations', { size, theme: 'light' });
    try {
      expect(coarse).toBe(true);
      const module = page.getByTestId('module-header');
      await module.waitFor({ timeout: WAIT });
      const row = page.getByTestId('conversation-row').filter({ hasText: thread.client.name }).first();
      await row.tap({ timeout: WAIT });
      const back = page.getByTestId('thread-back').filter({ visible: true });
      await back.waitFor({ timeout: WAIT });
      expect(new URL(page.url()).pathname).toContain(thread.conversationId);
      expect(await module.isVisible()).toBe(false);
      for (const id of ['menu-toggle', 'search-button']) expect(await page.getByTestId(id).isVisible(), id).toBe(true);
      await back.tap();
      await module.waitFor({ timeout: WAIT });
      await row.waitFor({ timeout: WAIT });
      expect(new URL(page.url()).pathname).toMatch(/\/conversations\/?$/);
      await page.goto(browser.path('Acme', 'conversations/calls'));
      await module.waitFor({ timeout: WAIT });
      expect(await page.getByTestId('thread-back').filter({ visible: true }).count()).toBe(0);
    } finally { await closing(page); }
  }, 90_000);
}

it('keeps the module header on the same thread for mouse users at desktop and narrow widths', async () => {
  const { page, coarse } = await opened(browser, `conversations/${thread.conversationId}`, { desktop: true, theme: 'light' });
  try {
    expect(coarse).toBe(false);
    const module = page.getByTestId('module-header');
    await page.getByTestId('thread-header').first().waitFor({ timeout: WAIT });
    expect(await module.isVisible()).toBe(true);
    await page.setViewportSize({ width: 360, height: 780 });
    await page.getByTestId('thread-back').filter({ visible: true }).waitFor({ timeout: WAIT });
    expect(await module.isVisible()).toBe(true);
  } finally { await closing(page); }
}, 90_000);
