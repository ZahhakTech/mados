// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';

it('uses one keyboard action for a business logo while keeping the preview clickable and respecting the agency lock', async () => {
  const h = await boot();
  try {
    const agency = rest(h, OWNER, null);
    const business = rest(h, OWNER, 'Acme');
    const id = h.world.subAccount('Acme').id;
    const fileName = 'cedar-office.png';
    const logo = ok<{ id: string }>(await business.call('media.files.upload', {
      name: fileName, contentType: 'image/png',
      contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7s8AAAAASUVORK5CYII=',
    }), 'save the office logo to Media');
    const read = async () => ok<{ logoFileId: string | null }>(await agency.call('clients.get', { id }), 'read the saved logo').logoFileId;
    const browser = await h.browser();
    const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
    try {
      await page.goto(browser.path('Acme', 'settings/business-profile'));
      const field = page.getByTestId('profile-logo');
      const choose = field.getByRole('button', { name: 'Add a logo', exact: true });
      await field.waitFor();
      expect(await choose.count()).toBe(1);
      await choose.focus();
      await page.keyboard.press('Enter');
      const picker = page.getByTestId('media-picker');
      await picker.waitFor();
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      await field.click({ position: { x: 36, y: 32 } });
      await picker.waitFor();
      await picker.getByTestId('media-file-' + fileName).getByRole('button').first().click();
      await picker.getByTestId('media-pick').click();
      await expect.poll(read).toBe(logo.id);
      await page.reload();
      await field.getByTestId('profile-logo-image').waitFor();
      expect(await field.getByRole('button', { name: 'Change logo', exact: true }).count()).toBe(1);
      ok(await agency.call('clients.settings.lock', { id, settings: ['logo'], locked: true }), 'agency manages the logo');
      await page.reload();
      const change = field.getByRole('button', { name: 'Change logo', exact: true });
      await change.waitFor();
      expect(await change.isDisabled()).toBe(true);
      await field.click({ position: { x: 36, y: 32 } });
      expect(await picker.isVisible()).toBe(false);
      const remove = field.getByTestId('profile-logo-remove');
      expect(await remove.isDisabled()).toBe(true);
      ok(await agency.call('clients.settings.lock', { id, settings: ['logo'], locked: false }), 'allow the business to maintain its logo');
      await page.reload();
      await remove.click();
      await expect.poll(read).toBeNull();
      await choose.waitFor();
    } finally { await page.close(); }
  } finally { await h.close(); }
}, 150_000);
