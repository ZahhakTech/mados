// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Pipeline } from '../_support/crm.ts';

export async function boardPage(h: Harness, p: Pipeline, who = 'Sam'): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', `opportunities?pipeline=${p.id}&view=board`));
  await column(page, p.stages[0]?.name ?? 'New').waitFor({ state: 'visible', timeout: 15_000 });
  return page;
}

export function column(page: BrowserPage, stageName: string) {
  return page.locator(`section[data-testid="board-column"][data-stage="${stageName}"]`);
}

export function card(page: BrowserPage, name: string, stageName?: string) {
  const within = stageName ? column(page, stageName) : page;
  return within.locator(`[data-testid="board-card"][data-name="${name}"]`);
}

export async function showsIn(page: BrowserPage, name: string, stageName: string, ms = 5_000): Promise<boolean> {
  return card(page, name, stageName).first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
}
