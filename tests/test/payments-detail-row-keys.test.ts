// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { clientTree, person, prose, template } from './attack-documents-fields.ts';
import { bootPayments, ok, OWNER, paidInvoice, rest, usd } from './attack-payments.ts';

let h: Harness;
let document: { id: string; title: string };
let invoiceId: string;
let paymentId: string;

beforeAll(async () => {
  h = await bootPayments();
  const customer = await person(h, 'July', 'Green');
  const agreement = await template(h, { body: prose(clientTree()) });
  document = ok(await rest(h).call('payments.documents.create', { templateId: agreement.id, recipients: [{ contactId: customer.id }] }), 'save a draft Agreement');
  const paid = await paidInvoice(h, { amount: usd(53) });
  invoiceId = paid.invoice.id;
  paymentId = paid.payment.id;
}, 120_000);
afterAll(async () => { await h?.close(); });

it.each(['documents', 'transactions'] as const)('opens the selected %s row by pointer, then by keyboard and keeps Escape available', async section => {
  const browser = await h.browser();
  const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
  try {
    await page.goto(browser.path('Acme', 'payments?type=' + section));
    const isDocument = section === 'documents';
    const row = isDocument ? page.getByTestId('document-row').filter({ hasText: document.title }) : page.getByTestId('transaction-row-' + paymentId);
    const panel = page.getByTestId(isDocument ? 'document-detail' : 'transaction-panel');
    const detail = isDocument ? panel.getByRole('heading', { name: document.title }) : panel.locator('a[href$="/invoices/' + invoiceId + '"]');
    for (const input of ['pointer', 'keyboard', 'keyboard']) {
      if (input === 'pointer') {
        await row.getByRole('cell').first().click();
      } else {
        await row.focus();
        await page.keyboard.press('Enter');
      }
      await page.waitForLoadState('networkidle');
      expect(await panel.count(), input + ' activation keeps the detail mounted').toBe(1);
      await detail.waitFor();
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
    }
  } finally { await page.context().close(); }
}, 90_000);
