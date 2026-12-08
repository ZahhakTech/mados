// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { BrowserPage } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 180_000);
afterAll(async () => { await h?.close(); });

function staffLists(page: BrowserPage) {
  const reads: string[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/api/users/list') && url.searchParams.get('limit') === '200') {
      reads.push(url.searchParams.get('removed') === 'true' ? 'removed' : 'active');
    }
  });
  return reads;
}

it('opens the empty Community welcome host from the keyboard and saves a current staff member', async () => {
  const made = ok<{ id: string }>(await rest(h).call('memberships.communities.create', { name: 'Garden club hosts' }), 'create a local community');
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads = staffLists(page);
  try {
    await page.goto(browser.path('Acme', 'memberships/communities/' + made.id + '?section=welcome'));
    const box = page.getByRole('combobox', { name: 'From', exact: true });
    await box.waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toEqual([]);
    await box.press('ArrowDown');
    const member = h.world.user('Sam');
    const option = page.getByRole('option').filter({ hasText: member.email });
    await option.waitFor();
    expect(reads).toEqual(['active']);
    await option.click();
    await page.getByTestId('welcome-save').click();
    await expect.poll(async () => ok<{ welcome: { hostId: string | null } }>(await rest(h).call('memberships.communities.get', { id: made.id }), 'read the saved host').welcome.hostId).toBe(member.id);
  } finally { await page.context().close(); }
}, 120_000);

it('loads active recipients on opening, resolves a saved former User and removes their notification chip', async () => {
  const kim = h.world.user('Kim');
  const settings = () => rest(h).call('workflows.error-notifications.get', {});
  ok(await rest(h).call('workflows.error-notifications.set', { enabled: true, admins: true, userIds: [] }), 'enable staff notifications');
  const browser = await h.browser();
  const path = browser.path('Acme', 'automation/settings');
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads = staffLists(page);
  try {
    await page.goto(path);
    const box = page.locator('#error-notifications-users');
    await box.waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toEqual([]);
    await box.click();
    const option = page.getByRole('option').filter({ hasText: kim.email });
    await option.waitFor();
    expect(reads).toEqual(['active']);
    await option.click();
    await expect.poll(async () => ok<{ userIds: string[] }>(await settings(), 'read saved recipients').userIds).toEqual([kim.id]);
  } finally { await page.context().close(); }

  const account = rest(h, OWNER, null);
  ok(await account.call('users.remove', { userId: kim.id }), 'retire the synthetic staff member');
  try {
    const history = await browser.page({ as: OWNER, subAccount: 'Acme' });
    const historyReads = staffLists(history);
    try {
      await history.goto(path);
      const chip = history.getByTestId('people-chosen').locator('[data-user-id="' + kim.id + '"]');
      await expect.poll(() => chip.textContent()).toContain(kim.name);
      expect([...new Set(historyReads)].sort()).toEqual(['active', 'removed']);
      await history.locator('#error-notifications-users').click();
      await history.getByRole('listbox').waitFor();
      expect(await history.getByRole('option').filter({ hasText: kim.email }).count()).toBe(0);
      await history.keyboard.press('Escape');
      await chip.getByRole('button').click();
      await expect.poll(async () => ok<{ userIds: string[] }>(await settings(), 'read remaining recipients').userIds).toEqual([]);
    } finally { await history.context().close(); }
  } finally { ok(await account.call('users.restore', { userId: kim.id }), 'restore the synthetic staff member'); }
}, 120_000);

it('names the signed-in staff author on their own community post without reading either staff list', async () => {
  const group = ok<{ id: string; channels: { id: string }[] }>(await rest(h).call('memberships.communities.create', { name: 'Studio notices' }), 'make the community');
  const body = 'The studio meeting starts at noon.';
  ok(await rest(h).call('memberships.posts.create', { channelId: group.channels[0]?.id, body }), 'post a local studio notice');
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads = staffLists(page);
  try {
    await page.goto(browser.path('Acme', 'memberships/communities/' + group.id));
    const posts = page.getByTestId('posts-section');
    await posts.getByText(body, { exact: true }).waitFor();
    await posts.getByText('You', { exact: true }).waitFor();
    await page.waitForLoadState('networkidle');
    expect(reads).toEqual([]);
  } finally { await page.context().close(); }
}, 120_000);
