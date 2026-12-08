// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { draft, key, manual, ok, OWNER, read, rest } from './attack-workflows.ts';

it.each(['sub-account', 'Asia/Tokyo'])('shows and saves Tokyo wall time for a date wait on %s time', async zone => {
  const h = await boot();
  try {
    ok(await rest(h).call('settings.general.set', { key: 'general.time-zone', value: 'Asia/Tokyo' }), 'set the business timezone');
    const step = { id: key(), kind: 'wait', name: 'Workshop opens', until: { at: '2026-12-01T00:00:00Z' } };
    const workflow = await draft(h, manual([step], { timeZone: zone }));
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme', timezoneId: 'Europe/London' });
    const allow = Promise.withResolvers<void>();
    const observed: string[] = [];
    await page.route(url => url.pathname.endsWith('/api/settings/get') && url.searchParams.get('key') === 'general.time-zone', async route => {
      const actual = await route.fetch();
      const reply = await actual.json() as { data: { value: string } };
      observed.push(reply.data.value);
      await allow.promise;
      await route.fulfill({ response: actual });
    });
    try {
      await page.goto(browser.path('Acme', 'automation/workflows/' + workflow.id + '?step=' + step.id));
      const panel = page.getByTestId('step-panel');
      const date = panel.locator('input[type="datetime-local"]');
      await panel.waitFor();
      if (zone === 'sub-account') {
        await expect.poll(() => observed, { timeout: 15_000 }).toContain('Asia/Tokyo');
        expect(await date.count() > 0 && await date.isEditable()).toBe(false);
        expect(await panel.innerText()).not.toContain('Europe/London');
        allow.resolve();
      }
      await date.waitFor();
      await expect.poll(() => date.isEditable(), { timeout: 15_000 }).toBe(true);
      expect(await date.inputValue()).toBe('2026-12-01T09:00');
      expect(await panel.innerText()).toContain('Asia/Tokyo');
      await date.fill('2026-12-01T10:00');
      const saved = async () => (await read(h, workflow.id)).draft.steps.find(item => item.id === step.id)?.['until'];
      await expect.poll(saved, { timeout: 15_000 }).toEqual({ at: '2026-12-01T01:00:00Z' });
    } finally {
      allow.resolve();
      await page.unrouteAll({ behavior: 'wait' });
      await page.context().close();
    }
  } finally { await h.close(); }
}, 180_000);
