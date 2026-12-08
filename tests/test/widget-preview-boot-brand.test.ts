// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { throughEdge } from '../src/acceptance/chat-edge.ts';
import { bootWithBay, type AccessHarness } from './access/support.ts';
import { OWNER, ok, rest } from './attack-account.ts';

let h: AccessHarness;
const businessBrands = { Acme: 'Harbor Digital', Cedar: 'Harbor Digital', Birch: 'Bay' } as const;
type Business = keyof typeof businessBrands;
const widgets = new Map<Business, string>();

beforeAll(async () => {
  h = await bootWithBay();
  for (const business of ['Acme', 'Cedar', 'Birch'] as const) {
    const widget = ok<{ id: string }>(await rest(h, OWNER, business).call('sites.chat-widgets.create', { name: business + ' support', allowedHosts: [] }), 'create ' + business + ' support widget');
    widgets.set(business, widget.id);
  }
}, 600_000);

afterAll(async () => {
  await h?.drop();
});

it.each(['desktop', 'phone'] as const)('%s chat preview displays the current business Brand from its signed-in boot', async (device) => {
  const browser = await h.browser();
  const start = device === 'desktop' ? 'Acme' : 'Birch';
  const page = await browser.page({ as: OWNER, subAccount: start, ...(device === 'phone' ? { phone: { width: 390, height: 844 } } : {}) });
  await throughEdge(h, page, '198.51.100.18');
  await page.context().addInitScript({ content: `addEventListener('message', (event) => {
    if (event.source === parent && event.data?.type === 'mados-chat-preview') {
      document.documentElement.dataset.previewBrand = event.data.chat.brand;
    }
  });` });
  const themeReads: (string | null)[] = [];
  const boots: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    const headers = request.headers();
    if (path === '/api/brands/theme/get') themeReads.push(headers['authorization'] ? headers['sub-account-id'] ?? 'account' : null);
    if (path === '/api/session/boot' && headers['authorization']) boots.push(headers['sub-account-id'] ?? 'account');
  });

  const preview = async (business: Business) => {
    const link = page.getByRole('link', { name: business + ' support', exact: true });
    await expect.poll(() => link.count(), { timeout: 15_000 }).toBe(1);
    await link.click();
    expect(await page.getByTestId('widget-page').getAttribute('data-widget-id')).toBe(widgets.get(business));
    await page.getByTestId('widget-tab-window').click();
    const frame = page.frameLocator('[data-testid="preview-frame"]');
    const brand = businessBrands[business];
    await frame.locator('html[data-preview-brand="' + brand + '"]').waitFor({ state: 'attached', timeout: 30_000 });
    const label = frame.locator('.brand b');
    await label.waitFor({ state: 'visible', timeout: 30_000 });
    expect(await label.innerText()).toBe(brand);
    expect(boots).toContain(h.world.subAccount(business).id);
  };

  try {
    await page.goto(browser.path(start, 'sites/chat-widgets'));
    await preview(start);
    if (device === 'desktop') {
      await page.getByTestId('widget-back').click();
      await page.getByTestId('sub-account-switcher').click();
      await page.getByRole('menuitem', { name: 'Cedar' }).click();
      await page.waitForURL((url) => url.pathname.startsWith(browser.path('Cedar') + '/'));
      await page.goto(browser.path('Cedar', 'sites/chat-widgets'));
      await preview('Cedar');
    }
    expect(themeReads, 'the public host look still loads').toContain(null);
    expect(themeReads.filter((scope) => scope !== null), 'each signed-in preview reuses its business boot').toEqual([]);
  } finally {
    await page.context().close();
  }
}, 180_000);
