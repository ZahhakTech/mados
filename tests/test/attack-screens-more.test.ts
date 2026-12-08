// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@mados/shared';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import type { Harness } from '../src/index.ts';
import { openChat, visitorWrite, widget } from './attack-channels.ts';
import { OWNER, bootConversations, fresh, ok, rest } from './attack-conversations.ts';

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

it("regression: a refusal names the Role's right in the Roles screen's words, never by its ids ('manage-settings in contacts')", async () => {
  const page = await open('Sam', 'settings/tags');
  await page.getByRole('button', { name: 'New tag' }).click();
  const dialog = page.getByRole('dialog').first();
  await dialog.locator('input').first().fill(fresh('Tag'));
  await dialog.getByRole('button', { name: 'Add tag' }).click();
  const refusal = dialog.getByText(/Your Role does not allow/);
  await refusal.waitFor({ state: 'visible', timeout: 15_000 });
  const said = await refusal.innerText();
  expect(said, `the dialog said: ${said}`).not.toMatch(/manage-settings|\bin contacts\b/);
}, 3 * 60_000);

it('regression: the open smart list, its conditions and its columns survive a reload of the list', async () => {
  const name = fresh('Oslo people');
  ok(await rest(h).call('records.smart-lists.save', { name, kind: 'contact', filter: { all: [{ field: 'city', op: 'is', value: 'Oslo' }] }, columns: ['email', 'city'], sort: [] }), 'saving the smart list');
  const page = await open(OWNER, 'contacts');
  await page.getByTestId('smart-lists').click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  await page.getByTestId('filter-button').filter({ hasText: 'Filters: 1' }).waitFor({ state: 'visible', timeout: 15_000 });
  const shown = async () => ({
    list: (await page.getByTestId('smart-lists').innerText()).trim(),
    filter: (await page.getByTestId('filter-button').innerText()).trim(),
    columns: (await page.locator('thead th').allInnerTexts()).map((s) => s.trim()).filter(Boolean),
  });
  const before = await shown();
  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.getByTestId('smart-lists').waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForTimeout(1_000);
  expect(await shown()).toEqual(before);
}, 3 * 60_000);

it('regression: Assign in a conversation offers the Users to pick from, and one assigned to another User names them', async () => {
  const chat = await widget(h);
  const body = fresh('Hello, are you open today?');
  ok(await visitorWrite(h, chat.key, await openChat(h, chat.key), body), 'the visitor writing');
  const list = ok<{ conversations: { id: string; lastMessage: { body: string } | null }[] }>(await rest(h).call('conversations.list', { limit: 50 }), 'listing conversations');
  const conversation = list.conversations.find((c) => c.lastMessage?.body === body);
  expect(conversation, 'the visitor’s conversation').toBeDefined();
  const id = conversation?.id ?? '';
  const sam = h.world.user('Sam');
  ok(await rest(h).call('conversations.assign', { id, assigneeId: sam.id }), 'assigning it to Sam');
  const page = await open(OWNER, `conversations/${id}`);
  const header = page.getByTestId('conversation-assignee');
  await header.waitFor({ state: 'visible', timeout: 15_000 });
  const names = (await header.innerText()).trim();
  await page.getByTestId('assign').click();
  await page.waitForTimeout(1_500);
  const offered = await page.getByRole('option', { name: sam.name }).or(page.getByRole('menuitem', { name: sam.name })).or(page.getByRole('menuitemradio', { name: sam.name })).count();
  expect({ header: names.includes(sam.name), samOffered: offered > 0 }, `the header read "${names}"`).toEqual({ header: true, samOffered: true });
}, 3 * 60_000);

it("regression: the Wallet's usage list shows the latest usage first, so today's texts and AI are on it", async () => {
  const acme = h.world.subAccount('Acme');
  const insert = (item: string, at: Date) =>
    h.pools.migrator.query(
      `insert into wallet.usage_event (id, account_id, sub_account_id, op_id, provider, direction, item, price_version, quantity, outcome, happened_at, created_at)
       values ($1, $2, $3, $4, 'twilio', 'outbound', $5, 1, 1, 'settled', $6, $6)`,
      [newId(), acme.accountId, acme.id, `screens-${newId()}`, item, at],
    );
  for (let day = 30; day > 27; day--) await insert('ai', new Date(Date.now() - day * 86_400_000));
  await insert('sms.out', new Date());
  const page = await open(OWNER, 'wallet');
  const first = page.getByTestId('wallet-usage').first().locator('tbody tr').first();
  await first.waitFor({ state: 'visible', timeout: 15_000 });
  expect(await first.locator('span[data-item]').first().getAttribute('data-item'), `the first line: ${await first.innerText()}`).toBe('sms.out');
}, 3 * 60_000);
