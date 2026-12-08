// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';

const WAIT = 20_000;

export async function calendarsPage(h: Harness, who: string, show?: 'groups' | 'resources' | 'trash'): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'settings/calendars'));
  await page.getByTestId('calendars-settings').waitFor({ state: 'visible', timeout: WAIT });
  if (show) {
    await page.getByTestId('calendars-show').click();
    await page.getByTestId(`calendars-show-${show}`).click();
  }
  return page;
}

export function rowOf(page: BrowserPage, testId: 'calendar-row' | 'calendar-group-row', link: string) {
  if (testId === 'calendar-row') return page.locator(`[data-testid="${testId}"][data-link="${link}"]`).first();
  return page.locator(`[data-testid="${testId}"]`).filter({ hasText: link }).first();
}

export function toastSays(page: BrowserPage, text: string): Promise<boolean> {
  return page.getByTestId('toast').filter({ hasText: text }).first().waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
}
