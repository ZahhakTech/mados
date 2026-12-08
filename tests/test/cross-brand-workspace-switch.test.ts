// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { serveHost, type BrowserPage, type HarnessBrowser } from '../src/browser.ts';
import { signIn } from '../src/sign-in.ts';
import { BAY, bootWithBay, type AccessHarness } from './access/support.ts';
import { OWNER, ok, rest } from './attack-account.ts';

let h: AccessHarness;
let browser: HarnessBrowser;
let harbor: string;
let password: string;
const funnelName = 'Birch spring consultation';

beforeAll(async () => {
  h = await bootWithBay();
  browser = await h.browser();
  harbor = h.world.brand('Harbor Digital').host;
  password = signIn(h).setPassword(OWNER);
  ok(await rest(h, OWNER, 'Birch').call('sites.projects.create', { type: 'funnel', name: funnelName, start: { kind: 'blank' } }), 'create the Birch draft');
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await h?.drop();
});

async function signInHere(page: BrowserPage, expectedHost: string) {
  const field = page.locator('input[type=password]');
  await field.waitFor({ timeout: 30_000 });
  expect(new URL(page.url()).hostname).toBe(expectedHost);
  await page.locator('input[type=email]').fill(h.world.user(OWNER).email);
  await field.fill(password);
  await page.getByTestId('sign-in-submit').click();
  await page.getByTestId('account-menu').waitFor({ timeout: 30_000 });
}

it.each(['switcher', 'saved link'] as const)('opens a reachable business on its own Brand through the %s', async (entry) => {
  const page = await browser.page(entry === 'saved link' ? { phone: { width: 390, height: 844 } } : {});
  const context = page.context();
  await serveHost(context, harbor, browser.origin);
  await serveHost(context, BAY.host, browser.origin);
  const acme = browser.path('Acme', 'home');
  const birch = browser.path('Birch');
  const destination = birch + '/sites?type=funnel';
  try {
    await page.goto('https://' + harbor + '/sign-in?next=' + encodeURIComponent(acme));
    await signInHere(page, harbor);
    await page.waitForURL((url) => url.host === harbor && url.pathname === acme);
    if (entry === 'switcher') {
      await page.getByTestId('sub-account-switcher').click();
      await page.getByRole('menuitem', { name: /Birch/ }).click();
    } else {
      const tab = await context.newPage();
      await tab.goto('https://' + BAY.host + '/sign-in?next=' + encodeURIComponent(birch + '/home'));
      await signInHere(tab, BAY.host);
      await tab.close();
      await page.goto('https://' + harbor + destination);
    }
    await expect.poll(() => new URL(page.url()).hostname, { timeout: 12_000 }).toBe(BAY.host);
    if (entry === 'switcher') {
      await signInHere(page, BAY.host);
      await page.waitForURL((url) => url.hostname === BAY.host && url.pathname.startsWith(birch + '/'));
      await page.goto('https://' + BAY.host + destination);
    }
    await page.getByTestId('sites-list').waitFor();
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(destination);
    await expect.poll(() => page.getByText(funnelName, { exact: true }).count()).toBe(1);
  } finally {
    await context.close();
  }
}, 120_000);
