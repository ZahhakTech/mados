// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootPayments, ok, oneTime, payAccount, product, rest } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => { h = await bootPayments(); }, 120_000);
afterAll(async () => { await h?.close(); });

it('keyboard opening a payment link leaves it unchanged until the named edit is saved', async () => {
  await payAccount(h);
  const owner = rest(h);
  const item = { priceId: oneTime(await product(h)).id, quantity: 1 };
  for (const name of ['Studio afternoon', 'Studio morning']) ok(await owner.call('payments.links.create', { name, items: [item] }), 'create ' + name);
  const links = async () => ok<{ links: { id: string; name: string; url: string }[] }>(await owner.call('payments.links.list', {}), 'read the stored payment links').links;
  const before = await links();
  const selected = before.find(link => link.name === 'Studio afternoon')!;
  const neighbor = before.find(link => link.name === 'Studio morning')!;
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  const changes: unknown[] = [];
  page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/api/payments/links/update')) changes.push(req.postDataJSON()); });
  try {
    await page.goto(browser.path('Acme', 'payments?type=links'));
    const row = page.getByTestId('payment-link-row').filter({ hasText: selected.name });
    await row.waitFor();
    await row.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByTestId('payment-link-dialog');
    await dialog.waitFor();
    const field = dialog.getByTestId('payment-link-name-input');
    expect(await field.inputValue()).toBe(selected.name);
    await field.fill('Studio late afternoon');
    expect(changes, 'opening and editing must not commit').toHaveLength(0);
    await dialog.getByTestId('payment-link-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByTestId('payment-link-name').getByText('Studio late afternoon', { exact: true }).waitFor();
    expect(changes).toHaveLength(1);
    const after = await links();
    expect(after.find(link => link.id === selected.id)).toMatchObject({ name: 'Studio late afternoon', url: selected.url });
    expect(after.find(link => link.id === neighbor.id)).toEqual(neighbor);
  } finally { await page.context().close(); }
}, 120_000);
