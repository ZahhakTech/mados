// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { ok, rest } from './attack-records.ts';

let h: Harness;
const brands = ['Linden Flowers', 'Harbor Pottery'];
const drafts: { accountId: string; id: string; name: string }[] = [];

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
  const admin = rest(h, 'Acme Admin');
  for (const name of brands) {
    const account = h.fakes.marketing.social.account({ name });
    const connected = ok<{ accounts: { id: string }[] }>(await admin.call('social-accounts.connect', { network: 'fake-social', code: account.code }), 'connect ' + name);
    const accountId = connected.accounts[0]!.id;
    const draft = ok<{ id: string }>(await admin.call('social.posts.create', { accountIds: [accountId], text: name + ' spring hours' }), 'draft for ' + name);
    drafts.push({ accountId, id: draft.id, name });
  }
}, 180_000);
afterAll(async () => { await h?.close(); });

for (const width of [1440, 390]) {
  for (const entry of ['prospecting', 'email'] as const) {
    it(`opens ${entry} at ${width}px without reading social accounts, then filters actual Social drafts by the selected account`, async () => {
      const browser = await h.browser();
      const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
      await page.setViewportSize({ width, height: 844 });
      const reads: URL[] = [];
      page.on('request', request => {
        if (request.method() === 'GET') reads.push(new URL(request.url()));
      });
      const accountReads = () => reads.filter(url => url.pathname === '/api/social-accounts/list');
      try {
        const ownPath = entry === 'prospecting' ? '/api/prospects/list' : '/api/email-campaigns/list';
        const loaded = page.waitForResponse(response => new URL(response.url()).pathname === ownPath && response.ok());
        await page.goto(browser.path('Acme', 'marketing?type=' + entry));
        await loaded;
        await page.getByTestId(entry === 'prospecting' ? 'prospecting' : 'email-campaigns').waitFor();
        expect(accountReads().map(url => url.pathname + url.search), 'directory reads before Social opens').toEqual([]);

        const social = page.getByTestId('module-tab-marketing-social').getByRole('link');
        if (await social.isVisible()) await social.click();
        else {
          await page.getByTestId('module-tab-more').click();
          await page.getByTestId('module-page-marketing-social').click();
        }
        await page.getByTestId('view-list').click();
        const [flowers, pottery] = drafts;
        if (!flowers || !pottery) throw new Error('Both branded draft posts must exist.');
        const flowerRow = page.getByTestId('campaign-row-' + flowers.id);
        const potteryRow = page.getByTestId('campaign-row-' + pottery.id);
        await flowerRow.waitFor();
        await potteryRow.waitFor();
        const account = page.getByRole('combobox', { name: 'Account', exact: true });
        await account.click();
        await page.getByRole('option', { name: /Harbor Pottery/ }).waitFor();
        const filtered = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/campaigns/list' && url.searchParams.get('accountId') === flowers.accountId && response.ok();
        });
        await page.getByRole('option', { name: /Linden Flowers/ }).click();
        await filtered;
        await potteryRow.waitFor({ state: 'detached' });
        expect(await flowerRow.innerText()).toContain(flowers.name);
        expect(await account.innerText()).toContain(flowers.name);
        expect(accountReads().map(url => url.pathname)).toEqual(['/api/social-accounts/list']);
      } finally {
        await page.context().close();
      }
    }, 120_000);
  }
}

it('offers the connected account names when the agency opens the CSV importer from Prospects', async () => {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  try {
    const requests: string[] = [];
    page.on('request', request => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/social-accounts/list') requests.push(request.url());
    });
    const entered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/prospects/list' && response.ok());
    await page.goto(browser.path('Acme', 'marketing?type=prospecting'));
    await entered;
    await page.getByTestId('marketing-new').click();
    expect(requests).toHaveLength(0);
    await page.getByTestId('new-import').click();
    const dialog = page.getByTestId('import-dialog');
    for (const name of brands) await dialog.getByRole('checkbox', { name: new RegExp(name) }).waitFor();
    expect(requests).toHaveLength(1);
  } finally {
    await page.context().close();
  }
}, 120_000);
