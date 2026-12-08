// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';

const WAIT = 20_000;

export async function reportingPage(h: Harness, who: string, query = '', subAccount = 'Acme'): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount });
  await page.goto(`${browser.path(subAccount, 'reporting')}${query ? `?${query}` : ''}`);
  return page;
}

export async function reportPage(h: Harness, who: string, id: string, subAccount = 'Acme', timezoneId?: string): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount, ...(timezoneId ? { timezoneId } : {}) });
  await page.goto(`${browser.path(subAccount, 'reporting')}?report=${id}`);
  await page.getByTestId('report-page').waitFor({ state: 'visible', timeout: WAIT });
  return page;
}

export async function dashboardPage(h: Harness, who: string, id: string, subAccount = 'Acme'): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount });
  await page.goto(`${browser.path(subAccount, 'home')}?dashboard=${id}`);
  await page.getByTestId('dashboard-grid').waitFor({ state: 'visible', timeout: WAIT });
  return page;
}

export async function dashboardMenu(page: BrowserPage, item: string): Promise<void> {
  await page.getByTestId('dashboard-menu').click({ timeout: WAIT });
  await page.getByTestId(item).click({ timeout: WAIT });
}

export async function widgetMenu(page: BrowserPage, widgetId: string, item: string): Promise<void> {
  const card = page.locator(`[data-widget-id="${widgetId}"]`).first();
  await card.hover({ timeout: WAIT });
  await card.getByTestId('widget-menu').click({ timeout: WAIT });
  await page.getByTestId(item).click({ timeout: WAIT });
}

export async function toastSaying(page: BrowserPage, text: string | RegExp): Promise<string | null> {
  const toast = page.getByTestId('toast').filter({ hasText: text }).first();
  return toast.waitFor({ state: 'visible', timeout: WAIT }).then(async () => (await toast.textContent()) ?? '', () => null);
}

export async function undoInToast(page: BrowserPage, text: string | RegExp): Promise<boolean> {
  const undo = page.getByTestId('toast').filter({ hasText: text }).getByRole('button', { name: 'Undo' }).first();
  return undo.click({ timeout: WAIT }).then(() => true, () => false);
}

export function shows(locator: ReturnType<BrowserPage['locator']>, ms = WAIT): Promise<boolean> {
  return locator.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
}
