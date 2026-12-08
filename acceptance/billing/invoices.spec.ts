// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { AGENCY, BILLING_TOOLS, BL, STUDIO, addsUp, chargesSince, freshPeriod, invoices, makeClients, onPlan, ownerOf, passPeriod, touch, touchAll, usage } from '../_support/billing.ts';
import { ACME_USER, OWNER } from '../_support/money.ts';
import { C, MISSING, call, done, forbidden, mentions, refused } from '../_support/steps.ts';
import * as A from '../contracts/account.ts';

const SETUP = [...BILLING_TOOLS, 'contacts.create', 'contacts.list', 'clients.create', 'clients.pause', 'clients.delete'];

export const uses: BindingFile['uses'] = {
  'billing.invoice.monthly.ac1': SETUP,
  'billing.invoice.monthly.ac2': SETUP,
  'billing.invoice.monthly.ac3': SETUP,
  'billing.invoice.monthly.ac4': SETUP,
  'billing.invoice.monthly.ac5': SETUP,
  'billing.invoice.monthly.ac6': SETUP,
};

const USD = (units: number) => units * 1_000_000;

export default {
  'billing.invoice.monthly.ac1': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    const owner = ownerOf(h);
    const made = await makeClients(h, expect, 317, 'Client');
    try {
      const worked = made.slice(0, 297);
      const heavy = made.slice(0, 50);
      const [browsed, paused, trashed] = made.slice(314, 317);
      if (!browsed || !paused || !trashed) throw new Error('317 Sub-accounts were not made');
      await done(expect, h.as(OWNER, { subAccount: browsed.name }).driver('rest'), C.ContactList, { limit: 5 }, `browsing ${browsed.name}`);
      await done(expect, owner, A.ClientsPause, { id: paused.id }, `pausing ${paused.name}`);
      await done(expect, owner, A.ClientsDelete, { id: trashed.id, confirmName: trashed.name }, `deleting ${trashed.name}`);
      await touchAll(h, expect, ['Acme', 'Birch', 'Cedar', ...worked.map((m) => m.name)]);
      await usage(h, heavy.map((m) => ({ subAccountId: m.id, cents: 700 })));

      const estimate = await done(expect, owner, BL.EstimateGet, {}, 'the estimate just before the period ends');
      expect.equal(
        { extras: estimate.extras.length, extrasTotal: estimate.extrasTotal.amountMicros, subtotal: estimate.subtotal.amountMicros },
        { extras: 0, extrasTotal: 0, subtotal: USD(99) },
        'the estimate: 99 USD (the founding price) before tax, nothing for the 300 active Sub-accounts',
      );

      const before = (await invoices(h, expect)).length;
      const mark = h.fakes.payments.sent.length;
      await passPeriod(h, expect);
      const all = await invoices(h, expect);
      expect.equal(all.length, before + 1, 'one invoice');
      const inv = all[0];
      if (!inv) return;
      addsUp(expect, inv, 'the invoice');
      expect.equal(inv.lines.map((l) => [l.kind, l.amount.amountMicros]), [['plan', USD(99)]], '99 USD for the next period, with no line for any Sub-account or its usage');
      expect.ok(inv.lines.every((l) => l.subAccountId === null), 'no line names a Sub-account');
      const charged = chargesSince(h, mark);
      expect.equal(charged.map((c) => c.amountMicros), [inv.total.amountMicros], 'the card is charged the total once');
      expect.equal([inv.subtotal, inv.tax, inv.total], [estimate.subtotal, estimate.tax, estimate.total], 'the estimate just before matched it');
    } finally {
      for (const m of made) await call(owner, A.ClientsPause, { id: m.id });
    }
  },
  'billing.invoice.monthly.ac2': async ({ h, expect }) => {
    let b = await freshPeriod(h, expect, STUDIO);
    for (let i = 0; i < 6 && b.credit.amountMicros > 0; i++) b = await passPeriod(h, expect);
    expect.equal([b.plan?.id, b.credit.amountMicros], [STUDIO, 0], "Harbor is on the Studio Plan, at the founding price its place keeps, with no credit left");
    for (const name of ['Acme', 'Birch', 'Cedar']) await touch(h, expect, name);
    const mark = h.fakes.payments.sent.length;
    await passPeriod(h, expect);
    const [inv] = await invoices(h, expect);
    if (!inv) throw new Error('no invoice');
    expect.equal(inv.lines.map((l) => [l.kind, l.amount.amountMicros]), [['plan', USD(19)]], "one line, for the Studio Plan at its 19 USD founding price");
    addsUp(expect, inv, 'the invoice');
    expect.equal(chargesSince(h, mark).map((c) => c.amountMicros), [inv.total.amountMicros], 'charged 19 USD plus tax');
  },
  'billing.invoice.monthly.ac3': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    const before = (await invoices(h, expect)).length;
    const mark = h.fakes.payments.sent.length;
    for (let i = 0; i < 3; i++) await passPeriod(h, expect);
    const all = await invoices(h, expect);
    expect.equal(all.length, before + 3, 'exactly three new invoices');
    const three = all.slice(0, 3).reverse();
    for (let i = 1; i < three.length; i++) expect.equal(three[i]?.periodStart, three[i - 1]?.periodEnd, 'each period starts where the last ended');
    for (const inv of three) expect.equal(inv.status, 'paid', `invoice ${inv.number} is paid`);
    expect.equal(new Set(three.map((i) => i.paymentId)).size, 3, 'each by its own payment');
    expect.equal(chargesSince(h, mark).length, 3, 'each charged once');
  },
  'billing.invoice.monthly.ac4': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, BL.InvoicesList, {}), `over ${d.surface}`);
  },
  'billing.invoice.monthly.ac5': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    const [inv] = await invoices(h, expect);
    if (!inv) throw new Error('Harbor has no invoice');
    const juniper = ownerOf(h, 'Juniper');
    const theirs = await call(juniper, BL.InvoicesGet, { id: inv.id });
    const missing = await call(juniper, BL.InvoicesGet, { id: MISSING });
    expect.refused(theirs, 'not_found', "Harbor's invoice from Juniper");
    expect.refused(missing, 'not_found', 'an invoice that does not exist');
    expect.equal(!theirs.ok && !missing.ok && theirs.error.message === missing.error.message, true, 'exactly as for one that does not exist');
  },
  'billing.invoice.monthly.ac6': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    const message = refused(expect, await call(h.as(OWNER, { subAccount: null }).driver('cli'), BL.InvoicesList, { from: '2026-05-10', to: '2026-05-01' }), 'invalid_input', 'invoices from 10 May to 1 May', 'to');
    mentions(expect, message, ['before'], 'the error says the range ends before it starts');
  },
} satisfies Bindings;
