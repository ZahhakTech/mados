// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { asRole } from './attack-records.ts';

type Layout = { id: string; subAccountIds: string[] };
type Business = { id: string; name: string };
let h: Harness;
let late: Business;
let other: Business;
let unrelated: Business;

beforeAll(async () => {
  h = await boot();
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id, account_id, brand_id, name)
     SELECT gen_random_uuid(), $1, $2, 'Zephyr office ' || lpad(i::text, 4, '0')
       FROM generate_series(1, 1008) i`, [brand.accountId, brand.id],
  );
  const directory = ok<{ clients: Business[] }>(await rest(h, OWNER).call('clients.list', { q: 'Zephyr office 100', limit: 25 }), 'read the late offices');
  const [first, second, third] = directory.clients;
  if (!first || !second || !third) throw new Error('the large agency needs three late offices');
  [late, other, unrelated] = [first, second, third];
}, 180_000);

afterAll(async () => { await h?.close(); });

async function createLayout(name: string, ids: string[]) {
  const owner = rest(h, OWNER);
  const layout = ok<Layout>(await owner.call('menu.layouts.create', { name, entries: [{ type: 'item', key: 'home' }] }), 'create ' + name);
  ok(await owner.call('menu.layouts.assign', { layoutId: layout.id, subAccountIds: ids }), 'assign ' + name);
  return layout.id;
}

async function members(id: string) {
  const result = ok<{ layouts: Layout[] }>(await rest(h, OWNER).call('menu.layouts.list', {}), 'read the saved layouts');
  return result.layouts.find(layout => layout.id === id)?.subAccountIds.toSorted();
}

async function open(page: BrowserPage, id: string) {
  await page.getByTestId('menu-layout-apply-' + id).click();
  return page.getByTestId('menu-layout-apply');
}

async function submit(page: BrowserPage) {
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/menu/layouts/assign' && r.request().method() === 'POST');
  await page.getByTestId('menu-layout-apply-submit').click();
  const saved = await response;
  expect(saved.ok()).toBe(true);
  await page.getByTestId('menu-layout-apply').waitFor({ state: 'hidden' });
  return saved.request().postDataJSON() as { layoutId: string | null; subAccountIds: string[] };
}

it('shows existing late offices, applies another office, and returns just that office to Default', async () => {
  const mine = await createLayout('Consultation menu', [late.id]);
  const theirs = await createLayout('Reporting menu', [other.id, unrelated.id]);
  const page = await (await h.browser()).page({ as: OWNER, subAccount: null });
  try {
    await page.goto('/agency/settings/brand-menu');
    const row = page.locator('[data-layout-row="' + mine + '"]');
    await row.waitFor();
    expect(await row.innerText()).toContain(late.name);
    const dialog = await open(page, mine);
    await dialog.getByRole('textbox', { name: 'Find a Sub-account' }).fill(other.name);
    await dialog.getByTestId('menu-layout-client-' + other.id).click();
    expect(await submit(page)).toMatchObject({ layoutId: mine, subAccountIds: [other.id] });
    expect(await members(mine)).toEqual([late.id, other.id].toSorted());
    expect(await members(theirs)).toEqual([unrelated.id]);
    await page.reload();
    const back = await open(page, 'default');
    await back.getByRole('textbox', { name: 'Find a Sub-account' }).fill(other.name);
    await back.getByTestId('menu-layout-client-' + other.id).click();
    expect(await submit(page)).toMatchObject({ layoutId: null, subAccountIds: [other.id] });
    expect(await members(mine)).toEqual([late.id]);
    expect(await members(theirs)).toEqual([unrelated.id]);
  } finally { await page.close(); }
}, 150_000);

it('a staff member adds a named business to a layout while its other assignment stays in place', async () => {
  const acme = h.world.subAccount('Acme').id;
  const mine = await createLayout('Named offices menu', [unrelated.id, acme]);
  ok(await rest(h, OWNER).call('users.reach.set', { userId: h.world.user('Kim').id, reach: { subAccountIds: [acme, other.id] } }), 'select two named businesses');
  await asRole(h, 'Kim', { rights: { brands: ['view', 'manage-settings'], clients: ['view'] } }, async () => {
    const page = await (await h.browser()).page({ as: 'Kim', subAccount: null });
    try {
      await page.goto('/agency/settings/brand-menu');
      const dialog = await open(page, mine);
      await dialog.getByRole('textbox', { name: 'Find a Sub-account' }).fill('Zephyr office');
      const target = dialog.getByTestId('menu-layout-client-' + other.id);
      await target.waitFor();
      expect(await dialog.locator('[data-testid^="menu-layout-client-"]').count()).toBe(1);
      await target.click();
      expect(await submit(page)).toMatchObject({ layoutId: mine, subAccountIds: [other.id] });
      expect(await members(mine)).toEqual([acme, other.id, unrelated.id].toSorted());
    } finally { await page.close(); }
  });
}, 150_000);
