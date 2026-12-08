// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

let h: Harness;

beforeAll(async () => {
  h = await boot();
  const userIds = [OWNER, 'Kim', 'Sam'].map(name => h.world.user(name).id);
  ok(await rest(h).call('workflows.error-notifications.set', { enabled: true, admins: true, userIds }), 'save recipients');
  const account = rest(h, OWNER, null);
  ok(await account.call('users.remove', { userId: h.world.user('Kim').id }), 'retire Kim');
  ok(await account.call('users.reach.set', { userId: h.world.user('Sam').id, reach: { subAccountIds: [] } }), 'remove Sam’s business assignment');
}, 180_000);

afterAll(async () => { await h?.close(); });

it.each(['active', 'removed'] as const)('keeps pending recipients distinct from unavailable ones when the %s directory arrives first', async first => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const directory = {
    active: { ready: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() },
    removed: { ready: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() },
  };
  const chip = (name: string) => page.getByTestId('people-chosen').locator(`[data-user-id="${h.world.user(name).id}"]`);
  try {
    await page.route(url => url.pathname === '/api/users/list', async route => {
      const url = new URL(route.request().url());
      const group = directory[url.searchParams.get('removed') === 'true' ? 'removed' : 'active'];
      group.ready.resolve();
      await group.release.promise;
      await route.continue();
    });
    await page.goto(browser.path('Acme', 'automation/settings'), { waitUntil: 'domcontentloaded' });
    await Promise.all([directory.active.ready.promise, directory.removed.ready.promise]);
    await chip('Kim').waitFor({ state: 'attached' });
    expect(await page.getByTestId('people-chosen').innerText()).not.toContain('Another User');

    directory[first].release.resolve();
    const firstName = first === 'active' ? OWNER : 'Kim';
    await chip(firstName).getByText(h.world.user(firstName).name, { exact: true }).waitFor();
    expect(await chip('Sam').innerText()).not.toContain('Another User');
    directory.active.release.resolve();
    directory.removed.release.resolve();

    await chip('Kim').getByText('Kim', { exact: true }).waitFor();
    await chip(OWNER).getByText(h.world.user(OWNER).name, { exact: true }).waitFor();
    await chip('Sam').getByText('Another User', { exact: true }).waitFor();
  } finally {
    directory.active.release.resolve();
    directory.removed.release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await page.context().close();
  }
}, 120_000);
