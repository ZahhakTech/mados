// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';

it('creates a live chat widget from the legacy Sites bookmark and a QR link from its list', async () => {
  const h = await boot({ template: await acceptanceTemplate() });
  try {
    const browser = await h.browser();
    const page = await browser.page({ as: 'Owner of Harbor', subAccount: 'Acme' });
    try {
      const path = (route: string) => browser.path('Acme', route);
      await page.goto(path('sites?type=chat-widget'));
      await page.waitForURL((url) => url.pathname.endsWith('/sites/chat-widgets'));
      await page.getByTestId('chat-new').waitFor();
      expect(await page.getByTestId('build-with-ai').count()).toBe(0);
      await page.getByTestId('chat-new').click();
      await page.getByTestId('chat-type-live').click();
      await page.getByTestId('chat-type-create').click();
      await page.waitForURL(/\/sites\/chat-widgets\/[\da-f-]{36}$/);
      const id = new URL(page.url()).pathname.split('/').at(-1);
      expect(id).toBeTruthy();

      await page.goto(path('sites/chat-widgets'));
      await page.getByTestId('chat-new').waitFor();
      expect(await page.getByTestId('build-with-ai').count()).toBe(0);
      await page.getByTestId('chat-new').click();
      await page.getByTestId('chat-type-chooser').waitFor();

      await page.goto(path('sites?type=qr-code'));
      await page.getByTestId('create-project').click();
      const dialog = page.getByTestId('qr-create-dialog');
      await dialog.waitFor();
      expect(await page.getByTestId('build-with-ai').count()).toBe(0);
      await dialog.getByTestId('qr-name').fill('Front desk sign');
      await dialog.getByTestId('qr-url').fill('https://baysidedental.example/check-in');
      await dialog.getByTestId('qr-create-submit').click();
      await page.getByTestId('qr-form').waitFor();
      await page.reload();
      await page.getByTestId('qr-open').filter({ hasText: 'Front desk sign' }).click();
      await page.getByTestId('qr-form').waitFor();
      expect(await page.getByTestId('qr-edit-url').getAttribute('placeholder')).toBe('https://baysidedental.example/check-in');
    } finally {
      await page.context().close();
    }
  } finally {
    await h.close();
  }
}, 180_000);
