// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootPayments, checkout, complete, ok, oneTime, OWNER, payAccount, product, rest, usd } from './attack-payments.ts';

let h: Harness;
type BuyerRow = { id: string; number: string; contactId: string; label: string };
const invoices: BuyerRow[] = [];
const orders: BuyerRow[] = [];
beforeAll(async () => {
  h = await bootPayments();
  await payAccount(h);
  const price = oneTime(await product(h, { oneTime: usd(1) }));
  const owner = rest(h);
  const people = [];
  for (const name of ['Jun', 'Ella', 'Kiran', 'Lara', 'Amir', 'Niall', '']) {
    const email = (name.toLowerCase() || 'garden') + '.buyer@example.com';
    const buyer = ok<{ id: string }>(await owner.call('contacts.create', { ...(name ? { firstName: name } : {}), email }), 'create the fixture buyer');
    people.push({ id: buyer.id, email, label: name || email });
  }
  for (const person of [...people, people[1]!]) {
    const invoice = ok<{ id: string; number: string }>(await owner.call('payments.invoices.create', { contactId: person.id, lines: [{ description: 'Garden guide', quantity: 1, unitAmount: usd(1) }] }), 'save a draft invoice');
    const begun = await checkout(h, [{ priceId: price.id, quantity: 1 }], { customer: { email: person.email } });
    const { order } = ok<{ order: { id: string; number: string } }>(await complete(h, begun.id), 'complete the checkout at the fake provider');
    invoices.push({ ...invoice, contactId: person.id, label: person.label });
    orders.push({ ...order, contactId: person.id, label: person.label });
  }
}, 180_000);
afterAll(async () => { await h?.close(); });

it.each(['invoice', 'order'] as const)('resolves the %s table buyers by ID, then opens one detailed document', async kind => {
  const documents = kind === 'invoice' ? invoices : orders;
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const reads: URL[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/api/contacts/get') || (url.pathname.endsWith('/api/contacts/list') && url.searchParams.has('ids'))) reads.push(url);
  });
  try {
    await page.goto(browser.path('Acme', kind === 'invoice' ? 'payments' : 'payments?type=orders'));
    const row = (d: BuyerRow) => page.getByTestId(kind + '-row-' + d.number);
    for (const d of documents) await row(d).getByText(d.label, { exact: true }).waitFor();
    const contacts = [...new Set(documents.map(doc => doc.contactId))].sort();
    expect(contacts).toHaveLength(7);
    const batches = reads.filter(url => url.pathname.endsWith('/list'));
    expect({ single: reads.length - batches.length, batches: batches.length }).toEqual({ single: 0, batches: 1 });
    expect(batches[0]!.searchParams.getAll('ids').sort()).toEqual(contacts);
    expect(batches[0]!.searchParams.get('count')).toBe('false');

    const selected = documents[3]!;
    const individual = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname.endsWith('/api/contacts/get') && url.searchParams.get('id') === selected.contactId;
    });
    if (kind === 'invoice') await row(selected).press('Enter');
    else await row(selected).click();
    if (kind === 'invoice') {
      await page.waitForURL(url => url.pathname.endsWith('/payments/invoices/' + selected.id));
      await page.getByTestId('invoice-editor').getByText(selected.label, { exact: true }).first().waitFor();
    } else {
      const panel = page.getByTestId('order-panel');
      await panel.getByText(selected.label, { exact: true }).waitFor();
      await panel.getByText(new RegExp(selected.number)).first().waitFor();
    }
    await individual;
    expect(reads.filter(url => url.pathname.endsWith('/get')).map(url => url.searchParams.get('id'))).toEqual([selected.contactId]);
  } finally { await page.context().close(); }
}, 120_000);

it('keeps Order details open for a keyboard user and lets the row’s fulfil button act independently', async () => {
  const selected = orders[0]!;
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  const fulfilments: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname.endsWith('/api/payments/orders/fulfil')) fulfilments.push(req.method());
  });
  try {
    await page.goto(browser.path('Acme', 'payments?type=orders'));
    const row = page.getByTestId('order-row-' + selected.number);
    const panel = page.getByTestId('order-panel');
    await row.getByText(selected.label, { exact: true }).waitFor();
    for (let visit = 0; visit < 2; visit++) {
      await row.focus();
      await page.keyboard.press('Enter');
      await page.waitForLoadState('networkidle');
      expect(await panel.count(), 'the opening Enter leaves the Order panel mounted').toBe(1);
      await panel.getByText(selected.label, { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
    }
    const button = row.getByRole('button', { name: 'Mark fulfilled' });
    await button.focus();
    await page.keyboard.press('Enter');
    await row.getByText('Fulfilled', { exact: true }).waitFor();
    expect(fulfilments).toEqual(['POST']);
    expect(await panel.count()).toBe(0);
  } finally { await page.context().close(); }
}, 120_000);
