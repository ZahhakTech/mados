// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage } from '../src/browser.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { asRole } from './attack-records.ts';

type Business = { id: string; name: string };
type Announcement = { id: string; status: string; audience: { subAccountIds: string[] } };
let h: Harness;
let original: Business;
let additional: Business;
let paused: Business;
let removed: Business;

beforeAll(async () => {
  h = await boot();
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id, account_id, brand_id, name) SELECT gen_random_uuid(), $1, $2,
     'Hawthorn Practice ' || lpad(n::text,3,'0') FROM generate_series(1,210) n`, [brand.accountId, brand.id]);
  const owner = rest(h, OWNER);
  const first = ok<{ clients: Business[]; cursor: string }>(await owner.call('clients.list', {limit:200}), 'first directory page');
  const next = ok<{ clients: Business[] }>(await owner.call('clients.list', {limit:200, cursor:first.cursor}), 'second directory page');
  const after = next.clients.filter(c => c.name.startsWith('Hawthorn Practice'));
  if (first.clients.length !== 200 || after.length < 4) throw new Error('expected four real businesses outside the first 200');
  [original, additional, paused, removed] = [after[0]!, after[1]!, after[2]!, after[3]!];
  ok(await owner.call('clients.pause', {id:paused.id}), 'pause a live directory business');
  ok(await owner.call('clients.delete', {id:removed.id,confirmName:removed.name}), 'place the synthetic closed practice in the trash');
}, 180_000);
afterAll(async () => { await h?.close(); });

async function make(body:string, ids:string[], who = OWNER) {
  return ok<Announcement>(await rest(h,who).call('announcements.create', {
    body, publish: false, audience: { accountStaff:false, subAccountUsers:true, subAccountIds:ids, roles:null },
  }), 'store the unpublished staff draft');
}

async function edit(page:BrowserPage, id:string) {
  await page.goto('/agency/settings/announcements');
  await page.getByTestId('announcement-edit-'+id).click();
  const dialog = page.getByTestId('announcement-editor');
  await dialog.waitFor();
  return dialog;
}

async function audience(id:string) {
  const saved = ok<Announcement>(await rest(h,OWNER).call('announcements.get',{id}), 'read the saved draft');
  expect(saved.status).toBe('draft');
  return saved.audience.subAccountIds.toSorted();
}

it('keeps previously selected late-page and paused businesses when adding an early business', async () => {
  const saved = await make('Spring training times for two practices.', [original.id, paused.id]);
  const acme = h.world.subAccount('Acme').id;
  const page = await (await h.browser()).page({as:OWNER,subAccount:null});
  try {
    const dialog = await edit(page,saved.id);
    await dialog.getByRole('textbox',{name:'Find a Sub-account'}).fill('Acme');
    await dialog.getByTestId('announcement-client-'+acme).click();
    await dialog.getByRole('button',{name:'Save',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    expect(await audience(saved.id)).toEqual([acme,original.id,paused.id].toSorted());
  } finally { await page.close(); }
}, 180_000);

it('pages through the directory, finds another late practice by name and saves exactly the two chosen practices', async () => {
  const saved = await make('Two practices are piloting Saturday appointments.', [original.id]);
  const page = await (await h.browser()).page({as:OWNER,subAccount:null});
  try {
    const dialog = await edit(page,saved.id);
    const find = dialog.getByRole('textbox',{name:'Find a Sub-account'});
    await find.fill('Hawthorn Practice');
    const first = dialog.locator('[data-testid^="announcement-client-"]').first();
    await first.waitFor();
    const pageOne = await first.getAttribute('data-testid');
    await dialog.getByTestId('announcement-clients-pages-next').click();
    await expect.poll(() => first.getAttribute('data-testid')).not.toBe(pageOne);
    await dialog.getByTestId('announcement-clients-pages-previous').click();
    await expect.poll(() => first.getAttribute('data-testid')).toBe(pageOne);
    await find.fill(original.name);
    expect(await dialog.getByTestId('announcement-client-'+original.id).getAttribute('aria-checked')).toBe('true');
    await find.fill(removed.name);
    expect(await dialog.getByTestId('announcement-client-'+removed.id).count()).toBe(0);
    await find.fill(additional.name);
    await dialog.getByTestId('announcement-client-'+additional.id).click();
    await dialog.getByRole('button',{name:'Save',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    expect(await audience(saved.id)).toEqual([original.id,additional.id].toSorted());
  } finally { await page.close(); }
}, 180_000);

it('shows a named staff member only the granted businesses and preserves their exact allowed draft', async () => {
  const acme = h.world.subAccount('Acme').id;
  ok(await rest(h,OWNER).call('users.reach.set', {userId:h.world.user('Kim').id,reach:{subAccountIds:[acme,additional.id]}}), 'grant two named businesses');
  await asRole(h,'Kim',{rights:{clients:['view'],settings:['view','manage-settings']}},async () => {
    const saved = await make('Saturday opening times for the practices I cover.',[acme],'Kim');
    const granted = ok<{clients:Business[]}>(await rest(h,'Kim').call('clients.list',{limit:200}), 'read the named staff directory');
    expect(granted.clients.map(c=>c.id).toSorted()).toEqual([acme,additional.id].toSorted());
    const page = await (await h.browser()).page({as:'Kim',subAccount:null});
    try {
      const dialog = await edit(page,saved.id);
      const find = dialog.getByRole('textbox',{name:'Find a Sub-account'});
      await find.fill('Hawthorn Practice');
      const allowed = dialog.getByTestId('announcement-client-'+additional.id);
      await allowed.waitFor();
      expect(await dialog.locator('[data-testid^="announcement-client-"]').count()).toBe(1);
      await allowed.click();
      await dialog.getByRole('button',{name:'Save',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
      expect(await audience(saved.id)).toEqual([acme,additional.id].toSorted());
    } finally { await page.close(); }
  });
}, 180_000);
