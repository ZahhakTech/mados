// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { draft, key, manual, OWNER, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

it('opens the saved workflow for reading while checking the owner’s edit controls', async () => {
  const step: Step = { id: key('step'), kind: 'tags', action: 'add', tags: ['Lead'], next: null };
  const workflow = await draft(h, manual([step]));
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const release = Promise.withResolvers<void>();
  const isPermissionRead = (url: URL) => url.pathname === '/api/session/get'
    && url.searchParams.getAll('tools').some(value => value.includes('workflows.update'));
  try {
    await page.route(isPermissionRead, async route => {
      await release.promise;
      await route.continue();
    });
    const checking = page.waitForRequest(request => isPermissionRead(new URL(request.url())));
    await page.goto(browser.path('Acme', 'automation/workflows/' + workflow.id + '?step=' + step.id), { waitUntil: 'domcontentloaded' });
    await checking;
    const picker = page.getByTestId('tags-picker').getByRole('combobox');
    await picker.waitFor();
    expect(await picker.isDisabled()).toBe(true);
    release.resolve();
    await expect.poll(() => picker.isEnabled()).toBe(true);
  } finally {
    release.resolve();
    await page.context().close();
  }
}, 120_000);
