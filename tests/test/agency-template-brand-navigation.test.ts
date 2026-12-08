// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { serveHost, type BrowserPage, type HarnessBrowser } from '../src/browser.ts';
import { signIn } from '../src/sign-in.ts';
import { BAY, bootWithBay, type AccessHarness } from './access/support.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { preview } from './attack-template-previews.ts';

let h: AccessHarness;
let browser: HarnessBrowser;
let harbor: string;
let password: string;
const templates = {
  Acme: { name:'Acme Tuesday classes', body:'The Acme studio opens for classes at ten.' },
  Birch: { name:'Birch evening appointments', body:'Birch appointments run until seven on Tuesdays.' },
};

beforeAll(async () => {
  h = await bootWithBay();
  browser = await h.browser();
  harbor = h.world.brand('Harbor Digital').host;
  password = signIn(h).setPassword(OWNER);
  for (const place of ['Acme','Birch'] as const) {
    const template = templates[place];
    ok(await rest(h,OWNER,place).call('email-templates.create',{name:template.name,subject:template.name,document:[{type:'text',props:{text:template.body}}]}),'save the ' + place + ' template');
  }
}, 600_000);
afterAll(async () => { await browser?.close(); await h?.drop(); });

async function signInAt(page: BrowserPage, host: string) {
  await page.waitForURL(url => url.hostname === host && url.pathname === '/sign-in', {timeout: 15_000});
  const field = page.locator('input[type=password]');
  await field.waitFor();
  await page.locator('input[type=email]').fill(h.world.user(OWNER).email);
  await field.fill(password);
  await page.getByTestId('sign-in-submit').click();
  await page.getByTestId('account-menu').waitFor();
}

it.each([
  { place:'Birch', entry:'picker' },
  { place:'Birch', entry:'saved link' },
  { place:'Acme', entry:'saved link' },
] as const)('opens the $place library from the $entry on its Brand, renders its saved email, and goes to its own workspace',async ({place,entry})=>{
  const page = await browser.page({});
  const context = page.context();
  await serveHost(context,harbor,browser.origin);
  await serveHost(context,BAY.host,browser.origin);
  const template = templates[place];
  const host = place === 'Acme' ? harbor : BAY.host;
  const id = h.world.subAccount(place).id;
  const renders: {host:string;status:number}[] = [];
  page.on('response',response=>{
    const url = new URL(response.url());
    if (url.pathname === '/api/email-templates/render') renders.push({host:url.hostname,status:response.status()});
  });
  try {
    const library = '/agency/templates?type=email';
    await page.goto('https://' + harbor + '/sign-in?next=' + encodeURIComponent(library));
    await signInAt(page,harbor);
    await page.waitForURL(url => url.hostname===harbor && url.pathname==='/agency/templates');
    if (entry==='picker') {
      await page.getByTestId('agency-templates-client').click();
      await page.getByRole('combobox',{name:'Find a Sub-account'}).fill(place);
      await page.getByRole('option',{name:place,exact:true}).click();
    } else {
      await page.goto('https://' + harbor + library + '&client=' + id);
    }
    if (host !== harbor) await signInAt(page,host);
    await page.waitForURL(url => url.hostname===host && url.pathname==='/agency/templates' && url.searchParams.get('type')==='email' && url.searchParams.get('client')===id);
    await page.getByTestId('agency-template-use-'+template.name).first().waitFor();
    const other = templates[place==='Acme'?'Birch':'Acme'];
    expect(await page.getByTestId('agency-template-use-'+other.name).count()).toBe(0);
    await preview(page,'agency-template',template.name);
    const frame = page.getByTestId('template-preview-email');
    await frame.waitFor();
    await expect.poll(()=>frame.getAttribute('srcdoc'),{timeout:10_000}).toContain(template.body);
    expect(renders.length).toBeGreaterThan(0);
    expect(renders.every(read => read.host===host && read.status===200)).toBe(true);
    await page.getByTestId('agency-template-preview-choose').click();
    await page.waitForURL(url=>url.hostname===host && url.pathname===browser.path(place,'email-templates'));
    await page.getByText(template.name,{exact:true}).first().waitFor();
  } finally { await context.close(); }
}, 150_000);
