// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import type { Harness } from '../src/index.ts';
import { OWNER, bootConversations, contact, fresh, ok, rest } from './attack-conversations.ts';
import { pipeline } from './attack-opportunities.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await bootConversations();
  browser = await h.browser();
}, 600_000);
afterAll(async () => {
  await h?.close();
});

async function open(as: string, path: string): Promise<BrowserPage> {
  const page = await browser.page({ as, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', path));
  await page.waitForLoadState('networkidle');
  return page;
}

it('regression: the Add Opportunity dialog keeps what was typed when another User changes something in the Sub-account', async () => {
  const p = await pipeline(h);
  const page = await open(OWNER, `opportunities?pipeline=${p.id}`);
  await page.getByTestId('add-opportunity-button').click();
  const name = page.locator('#opportunity-name');
  await name.waitFor({ state: 'visible', timeout: 10_000 });
  const typed = fresh('Big deal');
  await name.fill(typed);
  await contact(h, { firstName: fresh('Meanwhile') }, rest(h, 'Sam'));
  await page.waitForTimeout(4_000);
  await page.waitForLoadState('networkidle');
  expect({ open: await name.isVisible(), name: await name.inputValue().catch(() => '(gone)') }).toEqual({ open: true, name: typed });
}, 3 * 60_000);

it("regression: an edit made just after Undo on a Contact's page is saved, with no 'Someone changed this record'", async () => {
  const person = await contact(h, { firstName: fresh('Undoer'), city: 'Paris' });
  const page = await open(OWNER, `contacts/${person.id}`);
  const field = page.getByTestId('field-city');
  const edit = async (value: string) => {
    await field.locator('button').click();
    await field.locator('input').fill(value);
    await field.locator('input').press('Enter');
  };
  await edit('Rome');
  const undo = page.getByRole('button', { name: 'Undo' });
  await undo.waitFor({ state: 'visible', timeout: 10_000 });
  await page.route('**/api/**', async (route) => {
    if (route.request().method() === 'GET') await new Promise((done) => setTimeout(done, 1_500));
    await route.fallback();
  });
  await undo.click();
  await page.getByText('Undone', { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 });
  await edit('Oslo');
  await page.waitForTimeout(3_000);
  const stored = ok<{ city: string | null }>(await rest(h).call('contacts.get', { id: person.id }), 'reading the Contact');
  const banner = await page.getByText(/changed this record/i).count();
  expect({ city: stored.city, banner }).toEqual({ city: 'Oslo', banner: 0 });
}, 3 * 60_000);
