// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { AGENCY, BILLING_TOOLS, BL, addsUp, billing, invoice, invoices, linesOf, onPlan, ownerOf, passPeriod } from '../_support/billing.ts';
import { ACME_USER, OWNER } from '../_support/money.ts';
import { call, done, forbidden, loggedBy, refused } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'billing.invoice.details.ac1': BILLING_TOOLS,
  'billing.invoice.details.ac2': BILLING_TOOLS,
  'billing.invoice.details.ac3': BILLING_TOOLS,
  'billing.invoice.details.ac4': BILLING_TOOLS,
  'billing.invoice.details.ac5': BILLING_TOOLS,
};

const DETAILS = {
  name: 'Harbor Digital LLC',
  email: 'billing@harbor.example',
  address: { lines: ['1 Harbor Way'], city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' },
  taxId: '12-3456789',
};

async function withDetails(h: Harness, expect: Expect) {
  await onPlan(h, expect, AGENCY);
  if ((await billing(h, expect)).details.email !== DETAILS.email) await done(expect, ownerOf(h), BL.DetailsUpdate, DETAILS, "setting Harbor's billing details");
}

export default {
  'billing.invoice.details.ac1': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    const [earlier] = await invoices(h, expect);
    if (!earlier) throw new Error('Harbor has no paid invoice');
    const out = await done(expect, ownerOf(h), BL.DetailsUpdate, DETAILS, "the Owner sets Harbor's billing details");
    expect.equal(out.details, DETAILS, 'the details are kept');
    await loggedBy(h, expect, out.subscriptionId ?? '', OWNER, 'the billing details');
    await passPeriod(h, expect);
    const [next] = await invoices(h, expect);
    expect.equal(next?.billedTo, DETAILS, 'the new invoice is addressed to them');
    expect.equal((await invoice(h, expect, earlier.id)).billedTo, earlier.billedTo, 'the earlier one is unchanged');
  },
  'billing.invoice.details.ac2': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    await passPeriod(h, expect);
    const [inv] = await invoices(h, expect);
    if (!inv) throw new Error('no invoice');
    const opened = await invoice(h, expect, inv.id);
    expect.ok(opened.number.length > 0, 'it has a number');
    expect.ok(Date.parse(opened.periodStart) < Date.parse(opened.periodEnd), 'and the period');
    expect.equal(linesOf(opened, 'plan').length, 1, 'one line for the Plan');
    expect.ok(opened.tax.amountMicros >= 0 && opened.tax.currency === 'USD', 'the tax');
    addsUp(expect, opened, 'the invoice');
    expect.ok(opened.status === 'paid' && opened.receiptId !== null && opened.paymentId !== null, 'and a receipt for the payment');
  },
  'billing.invoice.details.ac3': async ({ h, expect }) => {
    await withDetails(h, expect);
    const mails = h.fakes.email.sent.length;
    await passPeriod(h, expect);
    const [inv] = await invoices(h, expect);
    if (!inv) throw new Error('no invoice');
    const sent = h.fakes.email.sent.slice(mails).filter((m) => m.to.includes(DETAILS.email)).map((m) => `${m.subject} ${m.text ?? ''} ${m.html ?? ''}`);
    expect.ok(sent.some((m) => m.includes(inv.number)), `the invoice is emailed to the billing email: ${sent.join(' | ').slice(0, 300)}`);
    expect.ok(sent.some((m) => /receipt/i.test(m)), 'with its receipt once paid');
  },
  'billing.invoice.details.ac4': async ({ h, expect }) => {
    await withDetails(h, expect);
    refused(expect, await call(ownerOf(h), BL.DetailsUpdate, { taxId: 'GB123' }), 'invalid_input', 'a tax id not valid for the United States', 'taxId');
    expect.equal((await billing(h, expect)).details, DETAILS, 'the details are unchanged');
  },
  'billing.invoice.details.ac5': async ({ h, expect }) => {
    await withDetails(h, expect);
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, BL.DetailsUpdate, { name: 'Someone else' }), `over ${d.surface}`);
    expect.equal((await billing(h, expect)).details, DETAILS, 'nothing changes');
  },
} satisfies Bindings;
