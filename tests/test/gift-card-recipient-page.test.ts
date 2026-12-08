// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-records.ts';

it('shows masked codes and saved balances, reading just the recipients displayed by the gift card filter', async () => {
  const h = await boot();
  try {
    const driver = rest(h);
    const people: string[] = [];
    for (const name of ['Fern', 'Ivy', 'Pia']) {
      const person = ok<{ id: string }>(await driver.call('contacts.create', { firstName: name, lastName: 'Linden' }), 'add a synthetic recipient');
      people.push(person.id);
    }
    const cards = [
      { end: '7101', recipient: people[0]!, name: 'Fern Linden', balance: 25 },
      { end: '7102', recipient: people[1]!, name: 'Ivy Linden', balance: 0 },
      { end: '7103', recipient: people[1]!, name: 'Ivy Linden', balance: 15 },
      { end: '7104', recipient: people[2]!, name: 'Pia Linden', balance: 0 },
      { end: '7105', recipient: null, name: '—', balance: 5 },
    ];
    for (const card of cards) {
      await h.pools.admin.query(
        `INSERT INTO payments.gift_cards (sub_account_id,account_id,id,code,initial_micros,balance_micros,currency,contact_id,created_at)
         VALUES ($1,$2,$3,$4,50000000,$5,'USD',$6,clock_timestamp())`,
        [h.world.subAccount('Acme').id, h.world.account('Harbor').id, randomUUID(), 'GIFT-CAFE-BABE-' + card.end, card.balance * 1e6, card.recipient],
      );
    }
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    const reads: URL[] = [];
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.pathname.startsWith('/api/contacts/')) reads.push(url);
    });
    try {
      await page.goto(browser.path('Acme', 'payments?type=gift-cards'));
      const rows = page.getByTestId('gift-card-row');
      for (const card of cards) {
        const row = rows.filter({ hasText: '•••• ' + card.end });
        await row.getByText(card.name, { exact: true }).waitFor();
        expect(await row.getByRole('cell').nth(2).innerText()).toBe('$50.00');
        expect(await row.getByRole('cell').nth(3).innerText()).toBe(card.balance ? '$' + card.balance.toFixed(2) : 'Used up');
      }
      expect(await rows.allTextContents()).toHaveLength(5);
      expect(await page.getByTestId('gift-cards-table').innerText()).not.toContain('CAFE-BABE');
      await page.getByTestId('gift-cards-view-spent').click();
      for (const name of ['Ivy Linden', 'Pia Linden']) await rows.getByText(name, { exact: true }).waitFor();
      expect(await rows.count()).toBe(2);
      expect(await rows.getByTestId('gift-card-redeem').count()).toBe(0);
      expect(reads.filter(url => url.pathname.endsWith('/get')).map(url => url.searchParams.get('id'))).toEqual([]);
      const pages = () => reads.filter(url => url.pathname.endsWith('/list') && url.searchParams.has('ids'));
      await expect.poll(() => pages().length).toBe(2);
      expect(pages().map(url => url.searchParams.getAll('ids').sort())).toEqual([people.slice().sort(), people.slice(1).sort()]);
      expect(pages().map(url => url.searchParams.get('count'))).toEqual(['false', 'false']);
    } finally { await page.context().close(); }
  } finally { await h.close(); }
}, 120_000);
