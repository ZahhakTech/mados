// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import { metaConnect } from '@mados/networks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HOOKS = 'https://hooks.example.test';
const SDK = 'https://connect.facebook.net/en_US/sdk.js';
const INSTRUCTIONS = 'Choose the WhatsApp business account and phone number you want to use in your workspace.';

let browser: Browser;
beforeAll(async () => {
  const { chromium } = await import('@playwright/test');
  const channel = process.env['PLAYWRIGHT_CHANNEL'] ?? (process.platform === 'darwin' ? 'chrome' : undefined);
  browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
}, 120_000);
afterAll(async () => {
  await browser?.close();
});

async function openPage(sdk: string | null, beforeOpen?: (page: Page) => Promise<void>): Promise<Page> {
  const connect = metaConnect({ app: { appId: '1234567890', appSecret: 'secret' }, configs: { whatsapp: '111', pages: '222' }, key: randomBytes(32), hookBase: HOOKS, now: Date.now, confirmation: null });
  const url = connect.signIn('whatsapp').authorize({ subAccountId: '01a21d6c-c59a-7371-88b7-6dabb0e64f18' }, 'https://app.example.test');
  if (url === null) throw new Error('no WhatsApp sign-in link');
  const answer = await connect.page(new Request(url));
  const html = await answer.text();
  const headers = Object.fromEntries(answer.headers.entries());
  const page = await browser.newPage();
  await page.route(`${HOOKS}/**`, (route) => route.fulfill({ status: answer.status, headers, body: html }));
  await page.route(SDK, (route) => (sdk === null ? route.abort() : route.fulfill({ status: 200, contentType: 'text/javascript', body: sdk })));
  await beforeOpen?.(page);
  await page.goto(url);
  return page;
}

describe("WhatsApp's connect page", () => {
  it('regression: once Meta\'s SDK is ready the button is enabled, the instructions stay and "Loading Facebook…" is gone', async () => {
    const page = await openPage('window.FB={init:function(){},login:function(){}};if(window.fbAsyncInit)window.fbAsyncInit();');
    try {
      const button = page.getByRole('button', { name: 'Continue to WhatsApp' });
      await expect.poll(() => button.isEnabled(), { timeout: 10_000 }).toBe(true);
      const text = await page.locator('body').innerText();
      expect(text).toContain(INSTRUCTIONS);
      expect(text).not.toContain('Loading Facebook…');
    } finally {
      await page.close();
    }
  }, 60_000);

  it('regression: when Meta\'s SDK never loads the page says so after 15 seconds and keeps its instructions', async () => {
    const page = await openPage(null, (p) => p.clock.install());
    try {
      await page.clock.runFor(16_000);
      const text = await page.locator('body').innerText();
      expect(text).toContain('Facebook could not load. Close this window and try again from Channels.');
      expect(text).toContain(INSTRUCTIONS);
      expect(text).not.toContain('Loading Facebook…');
      expect(await page.getByRole('button', { name: 'Continue to WhatsApp' }).isDisabled()).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);
});
