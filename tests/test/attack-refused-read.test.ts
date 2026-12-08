// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  browser = await h.browser();
}, 600_000);
afterAll(async () => {
  await h.close();
});

const PAGES = ['settings/custom-fields', 'settings/custom-values', 'settings/tags', 'settings/pipelines', 'settings/smart-lists', 'settings/objects', 'settings/contacts', 'settings/link-labels', 'settings/scripts', 'settings/business-profile', 'settings/team', 'settings/roles', 'settings/channels', 'settings/phone', 'settings/email'];

it("a read Sam's Role refuses says so once, in the server's own reason as the notice's title, with no second line and no retry", async () => {
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  const seen: { path: string; reasons: string[]; notice: string; times: number; retry: boolean }[] = [];
  let reasons: string[] = [];
  page.on('response', (response) => {
    if (!response.url().includes('/api/') || response.status() !== 403) return;
    void response.json().then((body: { error?: { code?: string; message?: string } }) => {
      if (body.error?.code === 'forbidden' && body.error.message) reasons.push(body.error.message);
    }, () => undefined);
  });
  for (const path of PAGES) {
    reasons = [];
    await page.goto(browser.path('Acme', path));
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(500);
    const notice = page.getByTestId('read-no-access').first();
    if (!(await notice.count())) continue;
    const text = (await notice.innerText()).trim();
    const body = await page.locator('main').first().innerText();
    seen.push({ path, reasons: [...new Set(reasons)], notice: text, times: reasons[0] ? body.split(reasons[0]).length - 1 : -1, retry: await notice.getByRole('button', { name: /try again|retry/i }).count() > 0 });
  }
  expect(seen.length, `no settings page showed a refused read to Sam (pages: ${PAGES.join(', ')})`).toBeGreaterThan(0);
  for (const s of seen) expect({ notice: s.notice, times: s.times, retry: s.retry }, `${s.path}: ${JSON.stringify(s)}`).toEqual({ notice: s.reasons[0], times: 1, retry: false });
}, 5 * 60_000);
