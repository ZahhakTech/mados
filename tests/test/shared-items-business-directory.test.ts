// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {afterAll, beforeAll, expect, it} from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { asRole } from './attack-records.ts';

let h: Harness;
const sourceName = 'Acme welcome instructions';
const itemName = 'Saturday arrival hours';
const itemValue = 'Our Saturday desk opens at nine.';
let itemId: string;

beforeAll(async () => {
  h = await boot();
  const brand = h.world.brand('Harbor Digital');
  await h.pools.migrator.query(
    `INSERT INTO sub_accounts (id,account_id,brand_id,name) SELECT gen_random_uuid(),$1,$2,
      'Aardvark clinic ' || lpad(n::text,3,'0') FROM generate_series(1,205) n`, [brand.accountId,brand.id],
  );
  const staff = rest(h, OWNER);
  const first = ok<{clients:{id:string}[]}>(await staff.call('clients.list',{limit:200}),'first directory page');
  expect(first.clients).toHaveLength(200);
  for (const name of ['Acme','Birch','Cedar']) expect(first.clients.map(c=>c.id)).not.toContain(h.world.subAccount(name).id);
  ok(await rest(h,OWNER,'Acme').call('custom-values.create',{name:sourceName,value:'Acme front desk opens at nine.'}),'save the agency’s source object');
  itemId = ok<{id:string}>(await staff.call('shared-items.create',{kind:'custom-value',name:itemName,definition:{value:itemValue}}),'prepare a separate item for linking').id;
},180_000);
afterAll(async () => {await h?.close();});

it('shares a genuine source value from a business beyond the initial directory page',async()=>{
  const page = await (await h.browser()).page({as:OWNER,subAccount:null});
  try {
    await page.goto('/agency/shared-items');
    await page.getByTestId('shared-create-open').click();
    const dialog = page.getByTestId('shared-create');
    await dialog.locator('#shared-from').click();
    const find = page.getByRole('combobox',{name:'Find a Sub-account'});
    await find.fill('Acme');
    await page.getByRole('option',{name:'Acme',exact:true}).click({timeout:8_000});
    await dialog.locator('#shared-kind').click();
    await page.getByRole('option',{name:'Custom value',exact:true}).click();
    await dialog.locator('#shared-object').click();
    await page.getByRole('option',{name:sourceName,exact:true}).click();
    const created = page.waitForResponse(r=>new URL(r.url()).pathname==='/api/shared-items/create' && r.request().method()==='POST');
    await dialog.getByTestId('shared-create-submit').click();
    const response = await created;
    expect(response.status()).toBe(200);
    const out = await response.json() as {id?:string;data?:{id:string}};
    const stored = ok<{name:string;definition:{value:string};copies:unknown[]}>(await rest(h,OWNER).call('shared-items.get',{id:out.data?.id??out.id}),'inspect the shared definition');
    expect(stored).toMatchObject({name:sourceName,definition:{value:'Acme front desk opens at nine.'},copies:[]});
  } finally {await page.close();}
},150_000);

it('preserves the selected destinations across search and paging and creates exactly their named copies',async()=>{
  const page = await (await h.browser()).page({as:OWNER,subAccount:null});
  const itemRead = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    await page.route(/\/api\/shared-items\/get(?:\?|$)/, async route => {
      itemRead.resolve();
      await resume.promise;
      await route.fallback();
    });
    await page.goto('/agency/shared-items');
    await page.getByTestId('shared-row').filter({hasText:itemName}).click();
    await itemRead.promise;
    const link = page.getByTestId('shared-link');
    const find = link.getByRole('textbox',{name:'Find a Sub-account'});
    const findBirch = find.fill('Birch');
    resume.resolve();
    await findBirch;
    await link.getByRole('checkbox',{name:'Birch',exact:true}).click({timeout:8_000});
    await find.fill('');
    await link.getByTestId('shared-link-pages-next').click();
    await link.getByTestId('shared-link-pages-previous').click();
    await find.fill('Birch');
    expect(await link.getByRole('checkbox',{name:'Birch'}).getAttribute('aria-checked')).toBe('true');
    await find.fill('Cedar');
    await link.getByRole('checkbox',{name:'Cedar',exact:true}).click();
    const wrote = page.waitForResponse(r=>new URL(r.url()).pathname==='/api/shared-items/link' && r.request().method()==='POST');
    await link.getByTestId('shared-link-submit').click();
    const receipt=await wrote;
    expect(receipt.status()).toBe(200);
    const ids=['Birch','Cedar'].map(n=>h.world.subAccount(n).id).toSorted();
    expect((receipt.request().postDataJSON() as {subAccountIds:string[]}).subAccountIds.toSorted()).toEqual(ids);
    const copyList = page.getByTestId('shared-copies');
    for (const name of ['Birch','Cedar']) await copyList.locator('[data-sub-account="'+name+'"]').waitFor();
    const stored = ok<{copies:{subAccountId:string;objectId:string}[]}>(await rest(h,OWNER).call('shared-items.get',{id:itemId}),'read exactly the linked copies');
    expect(stored.copies.map(c=>c.subAccountId).toSorted()).toEqual(ids);
    for (const business of ['Birch','Cedar','Acme']) {
      const values=ok<{customValues:{id:string;name:string;value:string}[]}>(await rest(h,OWNER,business).call('custom-values.list',{}),'read each business’s own saved values');
      const matching=values.customValues.filter(v=>v.name===itemName);
      if (business==='Acme') expect(matching).toEqual([]);
      else {
        const copy=stored.copies.find(c=>c.subAccountId===h.world.subAccount(business).id);
        expect(matching).toEqual([expect.objectContaining({id:copy?.objectId,value:itemValue})]);
      }
    }
  } finally {resume.resolve(); await page.close();}
},150_000);

it('a two-business staff member can choose only their own sources and destinations',async()=>{
  const staff=rest(h,OWNER);
  const ids=['Acme','Cedar'].map(n=>h.world.subAccount(n).id);
  ok(await staff.call('users.reach.set',{userId:h.world.user('Kim').id,reach:{subAccountIds:ids}}),'grant two practices');
  const fresh='Staff welcome message';
  ok(await staff.call('shared-items.create',{kind:'custom-value',name:fresh,definition:{value:'Welcome to the practice.'}}),'set up an unlinked item');
  await asRole(h,'Kim',{rights:{clients:['view'],'shared-items':['view','create','edit'],settings:['view']}},async()=>{
    const page=await (await h.browser()).page({as:'Kim',subAccount:null});
    try {
      await page.goto('/agency/shared-items');
      await page.getByTestId('shared-create-open').click();
      const editor=page.getByTestId('shared-create');
      await editor.locator('#shared-from').click();
      const list=page.getByRole('listbox');
      await list.getByRole('option',{name:'Acme',exact:true}).waitFor();
      expect((await list.getByRole('option').allTextContents()).map(n=>n.trim()).toSorted()).toEqual(['Acme','Cedar']);
      await list.getByRole('option',{name:'Cedar',exact:true}).click();
      await editor.getByRole('button',{name:'Cancel'}).click();
      await page.getByTestId('shared-row').filter({hasText:fresh}).click();
      const targets=page.getByTestId('shared-link');
      await targets.getByRole('checkbox',{name:'Acme',exact:true}).waitFor();
      expect(await targets.getByRole('checkbox').count()).toBe(2);
      expect(await targets.getByRole('checkbox',{name:'Cedar',exact:true}).count()).toBe(1);
    } finally {await page.close();}
  });
},150_000);
