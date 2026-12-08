// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { person } from './attack-documents-request.ts';

it('keeps Enter from adding a previous Contact while the invite picker searches for a different name', async () => {
  const h = await boot();
  const resume = Promise.withResolvers<void>();
  try {
    const old = await person(h, 'Lin', 'Dunford');
    const current = await person(h, 'Mara', 'Brookfield');
    const browser = await h.browser();
    const page = await browser.page({ as: 'Owner of Harbor', subAccount: 'Acme' });
    try {
      await page.goto(browser.path('Acme', 'memberships/members'));
      await page.getByTestId('member-invite').click();
      const selection = page.getByTestId('invite-contacts');
      await selection.getByRole('combobox').press('ArrowDown');
      const input = page.getByRole('combobox', { name: 'Search by name, email or phone' });
      await input.fill('Dunford');
      await page.getByRole('option', { name: old.name }).waitFor();
      await expect.poll(() => page.getByRole('option').count()).toBe(1);

      let requested = false;
      await page.route('**/api/contacts/list**', async (route) => {
        if (decodeURIComponent(route.request().url()).includes('Brookfield')) {
          requested = true;
          await resume.promise;
        }
        await route.continue();
      });
      await input.fill('Brookfield');
      await input.press('Enter');
      await expect.poll(async () => requested || (await selection.getByRole('button', { name: 'Remove' }).count()) > 0).toBe(true);
      expect(await selection.getByText(old.name, { exact: true }).count()).toBe(0);
      expect(await input.isVisible()).toBe(true);
      expect(requested).toBe(true);
      expect(await page.getByRole('option').count()).toBe(0);
      await input.press('Enter');
      expect(await selection.getByRole('button', { name: 'Remove' }).count()).toBe(0);
      resume.resolve();
      await page.getByRole('option', { name: current.name }).waitFor();
      await input.press('Enter');
      await selection.getByText(current.name, { exact: true }).waitFor();
      expect(await selection.getByRole('button', { name: 'Remove' }).count()).toBe(1);
    } finally {
      resume.resolve();
      await page.context().close();
    }
  } finally {
    await h.close();
  }
}, 180_000);
