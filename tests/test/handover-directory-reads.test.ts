// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { bootAccount, KESTREL, ok, OWNER, rest, type AccountHarness } from './attack-account.ts';

const businessName = 'Lakeview Print Studio';
let h: AccountHarness;
let offerId: string;

beforeAll(async () => {
  h = await bootAccount();
  const sender = rest(h);
  const business = ok<{ id: string }>(await sender.call('clients.create', { name: businessName, timeZone: 'Europe/London' }), 'create the source business');
  const offer = ok<{ id: string }>(await sender.call('handovers.start', { subAccountId: business.id, toAccountId: h.world.account('Kestrel').id }), 'offer the business to Kestrel');
  offerId = offer.id;
}, 180_000);
afterAll(async () => { await h?.close(); });

for (const actor of [OWNER, KESTREL]) {
  it(`shows the saved offer and its fresh preview to ${actor} without listing agency clients`, async () => {
    const driver = rest(h, actor);
    const list = ok<{ handovers: { id: string; names: { subAccount: string; fromAccount: string; toAccount: string } }[] }>(await driver.call('handovers.list', {}), 'read this Owner’s offers');
    const names = list.handovers.find(row => row.id === offerId)!.names;
    expect(names.subAccount).toBe(businessName);
    const detail = ok<{ status: string; preview: { moves: string[]; stays: string[] } }>(await driver.call('handovers.get', { id: offerId }), 'read the open offer');
    expect(detail.status).toBe('open');
    expect(detail.preview.moves.length).toBeGreaterThan(0);
    expect(detail.preview.stays.length).toBeGreaterThan(0);
    const browser = await h.browser();
    const page = await browser.page({ as: actor, subAccount: null });
    const directory: string[] = [];
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/clients/list') directory.push(r.method()); });
    try {
      await page.goto('/agency/settings/handovers');
      const view = page.getByTestId('handover-view-' + offerId);
      const row = page.getByRole('row').filter({ has: view });
      await row.getByRole('cell', { name: businessName, exact: true }).waitFor();
      await row.getByText(actor === OWNER ? 'From you, to ' + names.toAccount : 'To you, from ' + names.fromAccount, { exact: true }).waitFor();
      const [response] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === '/api/handovers/get'), view.click()]);
      expect(response.status()).toBe(200);
      const panel = page.getByTestId('handover-view');
      await panel.getByRole('heading', { name: businessName }).waitFor();
      await panel.getByTestId('handover-view-status').getByText('Open', { exact: true }).waitFor();
      const lines = await panel.getByTestId('handover-preview').getByRole('listitem').allTextContents();
      expect(lines).toEqual([...detail.preview.moves, ...detail.preview.stays]);
      expect(directory, 'reading this offer and its preview should not fetch the agency client directory').toEqual([]);
    } finally { await page.context().close(); }
  }, 120_000);

  it(`uses only the accessible saved business name when the offer list has no name for ${actor}`, async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: actor, subAccount: null });
    const directory: string[] = [];
    let offers = 0;
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/clients/list') directory.push(r.method()); });
    try {
      await page.route(url => url.pathname === '/api/handovers/list', async route => {
        const response = await route.fetch();
        const json = await response.json() as { data: { handovers: { id: string; names: { subAccount: string | null } }[] } };
        const offer = json.data.handovers.find(row => row.id === offerId);
        if (offer) {
          offer.names.subAccount = null;
          offers++;
        }
        await route.fulfill({ response, json });
      });
      await page.goto('/agency/settings/handovers');
      const view = page.getByTestId('handover-view-' + offerId);
      const row = page.getByRole('row').filter({ has: view });
      await row.getByRole('cell', { name: actor === OWNER ? businessName : 'A Sub-account', exact: true }).waitFor();
      expect(offers).toBeGreaterThan(0);
      expect(directory).toEqual([]);
    } finally { await page.context().close(); }
  }, 120_000);
}
