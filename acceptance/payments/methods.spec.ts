// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, attentionMentions, withoutRight } from '../_support/money.ts';
import { P, PAY_TOOLS, draft, newCharge, providerEvent, readInvoice, sentInvoice, tokenOf, visitor } from '../_support/payments.ts';
import { ada, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';

async function debited(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect']) {
  const { invoice } = await sentInvoice(h, expect, { extra: { methods: ['card', 'bank-debit'] } });
  const before = h.fakes.payments.sent.length;
  const paid = await done(expect, visitor(h), P.InvoicePay, { token: tokenOf(invoice.payUrl), method: 'bank-debit' }, 'Ada pays by bank debit');
  expect.equal([paid.payment.status, paid.invoice.status], ['processing', 'processing'], 'the invoice is processing until the confirmation');
  const charge = newCharge(h, before);
  if (!invoice.paymentAccountId) throw new Error('no Payment account');
  return { invoice, payment: paid.payment, accountId: invoice.paymentAccountId, providerId: charge?.id ?? paid.payment.providerPaymentId ?? paid.payment.id };
}

export const uses: BindingFile['uses'] = {
  'payments.method.extra.ac1': PAY_TOOLS,
  'payments.method.extra.ac2': [...PAY_TOOLS, 'needs-attention.list'],
  'payments.method.extra.ac4': [...PAY_TOOLS, 'payments.invoices.create'],
};

export default {
  'payments.method.extra.ac1': async ({ h, expect }) => {
    const { invoice, payment, accountId, providerId } = await debited(h, expect);
    await providerEvent(h, expect, accountId, { type: 'payment.succeeded', data: { paymentId: providerId, amountMicros: payment.amount.amountMicros, currency: payment.amount.currency, invoiceId: invoice.id } });
    expect.equal((await readInvoice(h, expect, invoice.id)).status, 'paid', 'then paid');
  },
  'payments.method.extra.ac2': async ({ h, expect }) => {
    const { invoice, payment, accountId, providerId } = await debited(h, expect);
    await providerEvent(h, expect, accountId, {
      type: 'payment.failed',
      data: { paymentId: providerId, amountMicros: payment.amount.amountMicros, currency: payment.amount.currency, invoiceId: invoice.id, reason: 'The debit was returned.' },
    });
    const after = await readInvoice(h, expect, invoice.id);
    expect.ok(['sent', 'overdue'].includes(after.status) && after.amountDue.amountMicros === invoice.total.amountMicros, 'the invoice is open again with the amount due');
    await attentionMentions(expect, h, ACME_ADMIN, ['payment'], 'Needs attention shows the failed payment', 'Acme');
  },
  'payments.method.extra.ac3': async ({ h, expect }) => {
    await withoutRight(h, 'payments', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.SettingsUpdate, { methods: { invoices: ['card', 'bank-debit'] } }), `over ${d.surface}`);
    });
  },
  'payments.method.extra.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const inv = await draft(h, expect, a.id);
    const message = refused(expect, await call(rest(h, ACME_USER), P.InvoiceUpdate, { id: inv.id, methods: ['card', 'pay-later'] }), 'invalid_input', 'offering pay-later through REST', 'methods');
    mentions(expect, message, ['support'], 'the error says the Payment account does not support it');
    expect.equal((await readInvoice(h, expect, inv.id)).methods.includes('pay-later'), false, 'the invoice is unchanged');
  },
} satisfies Bindings;
