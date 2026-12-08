// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest, usd } from './attack-payments.ts';

it('stops after the page containing the saved invoice price and offers an older catalogue line in Edit', async () => {
  const h = await boot();
  try {
    const owner = rest(h);
    const buyer = ok<{ id: string }>(await owner.call('contacts.create', { firstName: 'Aya', email: 'aya@workshop.example' }), 'create the buyer');
    const make = (name: string, amount: number) => owner.call('payments.products.create', { name, prices: [{ amount: usd(amount) }] })
      .then(result => ok<{ id: string; prices: { id: string }[] }>(result, 'add ' + name));
    const old = await make('Archive binding', 17);
    for (let offset = 0; offset < 200; offset += 10) {
      await Promise.all(Array.from({ length: 10 }, (_, i) => make('Print sample ' + (offset + i), 5)));
    }
    const recent = await make('Foil stamping', 29);
    const pageOne = ok<{ products: { id: string }[]; cursor: string | null }>(await owner.call('payments.products.list', { limit: 200 }), 'confirm the separate catalogue pages');
    expect(pageOne.products).toHaveLength(200);
    expect(pageOne.products.map(p => p.id)).toContain(recent.id);
    expect(pageOne.products.map(p => p.id)).not.toContain(old.id);
    expect(pageOne.cursor).toBeTruthy();
    const due = new Date(h.clock.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const schedule = (name: string, priceId: string) => owner.call('payments.invoices.schedules.create', { contactId: buyer.id, name, interval: 'month',
      startsOn: due, timeZone: 'UTC', lines: [{ priceId, quantity: 3 }] }).then(result => ok(result, 'create ' + name));
    await schedule('Spring print plan', recent.prices[0]!.id);
    const browser = await h.browser();
    for (const pass of ['recent', 'archive'] as const) {
      if (pass === 'archive') await schedule('Archive print plan', old.prices[0]!.id);
      const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
      const requests: URL[] = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname === '/api/payments/products/list') requests.push(url);
      });
      try {
        await page.goto(browser.path('Acme', 'payments?type=recurring'));
        const recentRow = page.getByTestId('recurring-row').filter({ hasText: 'Spring print plan' });
        await recentRow.getByText('$87.00', { exact: true }).waitFor();
        if (pass === 'recent') {
          expect(requests.map(r => r.searchParams.get('cursor'))).toEqual([null]);
          continue;
        }
        const archiveRow = page.getByTestId('recurring-row').filter({ hasText: 'Archive print plan' });
        await archiveRow.getByText('$51.00', { exact: true }).waitFor();
        expect(requests.map(r => r.searchParams.has('cursor'))).toEqual([false, true]);
        await archiveRow.getByTestId('recurring-actions').click();
        await page.getByTestId('recurring-edit').click();
        const dialog = page.getByTestId('recurring-dialog');
        const picker = dialog.getByTestId('line-0-product');
        await picker.getByText(/Archive binding/).waitFor();
        await picker.click();
        await page.getByRole('option', { name: /Archive binding/ }).waitFor();
        await page.getByRole('option', { name: /Foil stamping/ }).click();
        await picker.getByText(/Foil stamping/).waitFor();
        await dialog.getByText('$87.00', { exact: true }).first().waitFor();
      } finally { await page.context().close(); }
    }
  } finally { await h.close(); }
}, 240_000);
