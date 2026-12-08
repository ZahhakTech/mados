// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

it('adds two widgets consecutively while refreshed dashboard figures are still in flight', async () => {
  const h = await boot();
  try {
    const admin = rest(h, 'Acme Admin', 'Acme');
    const dashboard = ok<{ id: string; version: number }>(await admin.call('dashboards.create', { name: 'Workshop calls' }), 'create an empty dashboard');
    const browser = await h.browser();
    const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
    const refresh = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    try {
      await page.goto(browser.path('Acme','home') + '?dashboard=' + dashboard.id);
      await page.getByTestId('add-widget').click();
      const first = page.getByTestId('preset-calls-calls-by-source');
      await first.waitFor();
      await page.route('**/api/dashboards/get**', async route => {
        waiting.resolve();
        await refresh.promise;
        await route.continue().catch(() => undefined);
      });
      const add = () => page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/dashboards/widgets/add') && res.request().method() === 'POST');
      const response = add();
      await first.click();
      const added = await response;
      expect(added.status(), await added.text()).toBe(200);
      await page.getByTestId('widget-dialog').waitFor({ state: 'hidden' });
      await waiting.promise;
      await page.getByTestId('add-widget').click();
      const second = add();
      await page.getByTestId('preset-calls-calls-by-status').click();
      const addedAgain = await second;
      expect(addedAgain.status(), await addedAgain.text()).toBe(200);
      const saved = ok<{ dashboard: { version: number; widgets: { title: string }[] } }>(await admin.call('dashboards.get', { id: dashboard.id }), 'read the two saved widgets').dashboard;
      expect(saved.version).toBe(dashboard.version + 2);
      expect(saved.widgets.map(widget => widget.title)).toEqual(['Calls by source','Calls by outcome']);
    } finally {
      refresh.resolve();
      await page.context().close();
    }
  } finally { await h.close(); }
}, 120_000);
