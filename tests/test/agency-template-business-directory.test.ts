// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { asRole } from './attack-records.ts';

let h: Harness;
const acme = 'Acme spring appointment reminder';
const birch = 'Birch surgery evening hours';
const dashboard = 'Harbor weekly appointment overview';

beforeAll(async () => {
  h = await boot();
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id,account_id,brand_id,name) SELECT gen_random_uuid(), $1, $2,
     'Aardvark clinic ' || lpad(n::text,3,'0') FROM generate_series(1,205) n`, [brand.accountId, brand.id],
  );
  const first = ok<{ clients: { id: string }[] }>(await rest(h, OWNER).call('clients.list', {limit: 200}), 'the first directory page');
  expect(first.clients).toHaveLength(200);
  for (const [business, name] of [['Acme', acme], ['Birch', birch]] as const) {
    expect(first.clients.map(c => c.id)).not.toContain(h.world.subAccount(business).id);
    ok(await rest(h, OWNER, business).call('email-templates.create', {
      name, subject: name, document: [{type: 'text', props: {text: 'Opening times for our appointment desk.'}}],
    }), 'save an email template in ' + business);
  }
  const owner = rest(h, OWNER, 'Acme');
  const created = ok<{ id: string }>(await owner.call('dashboards.create', {
    name: 'Harbor clinic overview', widgets: [{type:'number', title:'New Contacts', metric:'contacts.new'}],
  }), 'create the source dashboard');
  ok(await owner.call('dashboard-templates.create', {dashboardId: created.id, name: dashboard}), 'save the agency’s dashboard template');
}, 180_000);
afterAll(async () => { await h?.close(); });

it('selects a later business by name and opens its saved template in the same workspace', async () => {
  const page = await (await h.browser()).page({as: OWNER, subAccount: null});
  try {
    await page.goto('/agency/templates?type=email');
    await page.getByTestId('agency-templates-client').click();
    const search = page.getByRole('combobox', {name:'Find a Sub-account'});
    if (await search.isVisible()) await search.fill('Birch');
    await page.getByRole('option', {name:'Birch', exact:true}).click({timeout: 8_000});
    const id = h.world.subAccount('Birch').id;
    await page.waitForURL(url => url.searchParams.get('client') === id && url.searchParams.get('type') === 'email');
    const card = page.getByTestId('agency-template-use-' + birch).first();
    await card.waitFor();
    expect(await page.getByTestId('agency-template-use-' + acme).count()).toBe(0);
    await card.click();
    await page.waitForURL(url => url.pathname === '/s/' + id + '/email-templates');
    await page.getByText(birch, {exact:true}).first().waitFor();
  } finally { await page.close(); }
}, 150_000);

it('opens a saved business link directly and keeps agency-owned templates available without a business choice', async () => {
  const id = h.world.subAccount('Acme').id;
  const page = await (await h.browser()).page({as: OWNER, subAccount: null});
  try {
    await page.goto('/agency/templates?type=email&client=' + id);
    await page.getByTestId('agency-template-use-' + acme).first().waitFor({timeout: 8_000});
    expect(await page.getByTestId('agency-templates-client').innerText()).toContain('Acme');
    expect(await page.getByTestId('agency-template-use-' + birch).count()).toBe(0);
    await page.goto('/agency/templates?type=dashboard');
    await page.getByTestId('agency-template-use-' + dashboard).first().waitFor();
    expect(await page.getByTestId('agency-templates-client').count()).toBe(0);
  } finally { await page.close(); }
}, 150_000);

it('offers a named staff member exactly their two authorized practices and opens the permitted library', async () => {
  const ids = ['Acme','Cedar'].map(name => h.world.subAccount(name).id);
  ok(await rest(h, OWNER).call('users.reach.set', {userId:h.world.user('Kim').id, reach:{subAccountIds:ids}}), 'assign the two practices');
  await asRole(h, 'Kim', {rights:{clients:['view'],email:['view']}}, async () => {
    const page = await (await h.browser()).page({as:'Kim', subAccount:null});
    try {
      await page.goto('/agency/templates?type=email');
      await page.getByTestId('agency-templates-client').click();
      const list = page.getByRole('listbox');
      await list.getByRole('option', {name:'Acme', exact:true}).waitFor();
      expect((await list.getByRole('option').allTextContents()).map(text => text.trim()).toSorted()).toEqual(['Acme','Cedar']);
      await list.getByRole('option', {name:'Acme', exact:true}).click();
      await page.getByTestId('agency-template-use-' + acme).first().waitFor();
      expect(await page.getByTestId('agency-template-use-' + birch).count()).toBe(0);
    } finally { await page.close(); }
  });
}, 150_000);
