// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { bootBulk, readyToText } from './attack-bulk-send.ts';
import { ok, OWNER, rest } from './attack-records.ts';

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQsAn4DwAC+AG0aNfgFAAAAABJRU5ErkJggg==';

it('reads twelve visible Inbox Contact names and photos together and groups two message hits for the same person', async () => {
  const h = await bootBulk();
  try {
    await readyToText(h);
    const staff = rest(h);
    const ids: string[] = [];
    const names = ['Tessa','Leon','Elke','Hiro','Mona','Nils','Sana','Gina','Esme','Lena','Rune','Selin'];
    const threads: string[] = [];
    for (const [index, firstName] of names.entries()) {
      const person = ok<{ id: string; version: number }>(await staff.call('contacts.create', { firstName, lastName: 'Palmer', phone: '+120255501'+String(40+index) }), 'create a test Contact');
      ids.push(person.id);
      if (index === 0) {
        const file = ok<{ id: string }>(await staff.call('records.files.upload', { recordId: person.id, name: 'portrait.png', contentType: 'image/png', contentBase64: pixel }), 'upload a synthetic portrait');
        const latest = ok<{ version: number }>(await staff.call('contacts.get',{id:person.id}), 'read the current contact version');
        ok(await staff.call('contacts.update', { id:person.id, version: latest.version, photoFileId:file.id }), 'choose the Contact photo');
      }
      const body = index === 0 ? 'Copper lantern delivery confirmation' : 'Workshop pickup confirmed';
      const message=ok<{ conversationId:string }>(await staff.call('conversations.send',{contactId:person.id,channel:'sms',body}), 'send a fixture text');
      threads.push(message.conversationId);
    }
    ok(await staff.call('conversations.send',{contactId:ids[0],channel:'sms',body:'Copper lantern appointment confirmed'}),'send another message in the same test thread');
    await h.dispatch?.settle();
    const browser=await h.browser();
    const page=await browser.page({as:OWNER,subAccount:'Acme'});
    try {
      await page.route('https://files.mados.localhost/**', async route => {
        const file=await h.fetch(route.request().url(), {method:'GET', headers:{}});
        await route.fulfill({status:file.status,contentType:file.headers.get('content-type')??'application/octet-stream',body:Buffer.from(await file.arrayBuffer())});
      });
      const reads:URL[]=[];
      page.on('request',r=>{const url=new URL(r.url());if (r.method()==='GET' && /\/api\/contacts\/(get|list)$/.test(url.pathname)) reads.push(url);});
      const batches=()=>reads.filter(url=>url.pathname.endsWith('/list') && url.searchParams.has('ids'));
      const contactsIn=(url:URL)=>url.searchParams.getAll('ids').flatMap(value=>value.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi)??[]);
      await page.goto(browser.path('Acme','conversations'));
      const rows=page.getByTestId('conversation-row');
      await expect.poll(async() => rows.filter({hasText:'Palmer'}).count(),{timeout:30000}).toBe(12);
      for(const name of names) expect(await rows.filter({hasText:name+' Palmer'}).count()).toBe(1);
      const photo=rows.filter({hasText:'Tessa Palmer'}).locator('img[data-slot="avatar-photo"]');
      await expect.poll(()=>photo.evaluate(n=>(n as {naturalWidth?:number}).naturalWidth),{timeout:20000}).toBe(1);
      expect(await rows.filter({hasText:'Leon Palmer'}).innerText()).toContain('LP');
      expect(batches(),JSON.stringify(reads.map(url=>url.search))).toHaveLength(1);
      expect(contactsIn(batches()[0]!).sort()).toEqual([...ids].sort());
      expect(batches()[0]!.searchParams.get('count')).toBe('false');
      expect(reads.filter(url=>url.pathname.endsWith('/get'))).toHaveLength(0);

      reads.length=0;
      await page.getByTestId('inbox-search').fill('Copper lantern');
      const hits=page.getByTestId('search-results').getByRole('link').filter({hasText:'Tessa Palmer'});
      await expect.poll(()=>hits.count(),{timeout:30000}).toBe(2);
      expect(batches()).toHaveLength(1);
      expect(contactsIn(batches()[0]!)).toEqual([ids[0]]);
      expect(reads.filter(url=>url.pathname.endsWith('/get'))).toHaveLength(0);
      await hits.first().click();
      await page.waitForURL(url=>url.pathname.endsWith('/conversations/'+threads[0]));
    } finally {await page.context().close();}
  } finally {await h.close();}
},240_000);
