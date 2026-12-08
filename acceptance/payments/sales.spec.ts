// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACME_USER, BIRCH_ADMIN, OWNER, usd } from '../_support/money.ts';
import { scopedKey } from '../_support/platform.ts';
import { CHECKOUT_TOOLS, P, PAY_TOOLS, buy, oneTime, paidInvoice, product, withPaymentsRights } from '../_support/payments.ts';
import { MISSING, R, ada, approvalOf, bob, call, done, forbidden, loggedBy, mentions, refused, rest, userId, withRole, ident } from '../_support/steps.ts';
import { IMPORT_TOOLS, historyImport, sendMarks, sentSince } from '../_support/imports.ts';
import { W, notEnrolled, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, listening } from '../workflows/helpers-triggers.ts';

async function adaOrder(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect'], quantity = 1) {
  await ada(h, expect);
  const kit = await product(h, expect);
  const callP = await product(h, expect, { name: 'Quick start call', oneTime: usd(30), monthly: null });
  const paid = await buy(h, expect, quantity === 1 ? [{ priceId: oneTime(kit).id }, { priceId: oneTime(callP).id }] : [{ priceId: oneTime(kit).id, quantity }]);
  if (!paid.order) throw new Error('the checkout made no order');
  return paid.order;
}

const ORDER = [...CHECKOUT_TOOLS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'payments.order.manage.ac1': ORDER,
  'payments.order.manage.ac2': ORDER,
  'payments.order.manage.ac3': ORDER,
  'payments.order.manage.ac4': ORDER,
  'payments.order.manage.ac5': ['approvals.get'],
  'payments.order.manage.ac6': [...IMPORT_TOOLS, ...LISTEN_TOOLS, 'contacts.create', 'payments.orders.list'],
  'payments.transaction.list.ac1': [...PAY_TOOLS, ...ORDER, 'payments.refunds.create'],
  'payments.transaction.list.ac2': [...PAY_TOOLS, 'records.owner.set'],
  'payments.transaction.list.ac4': [...PAY_TOOLS, 'keys.create'],
  'payments.transaction.list.ac5': ['approvals.get'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'payments.order.manage.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const wf = await listening(h, expect, `New order ${Date.now().toString(36)}`, trigger(W.TRIGGERS.orderPlaced, {}));
    const charges = h.fakes.payments.sent.length;
    const marks = sendMarks(h);
    const orders = [
      { contact: { email: a.email ?? '' }, number: `OLD-${Date.now().toString(36)}-1`, placedAt: '2026-02-03T10:00:00.000Z', currency: 'usd', lines: [{ name: 'Starter kit', quantity: 1, amount: 49 }] },
      { contact: { email: a.email ?? '' }, number: `OLD-${Date.now().toString(36)}-2`, placedAt: '2026-03-04T10:00:00.000Z', currency: 'usd', lines: [{ name: 'Refill pack', quantity: 2, amount: 15 }] },
    ];
    await historyImport(h, expect, { orders }, "importing Ada's two past orders with their source");
    const listed = await done(expect, rest(h, ACME_USER), P.OrderList, { contactId: a.id, limit: 50 }, "listing Ada's orders");
    const imported = listed.orders.filter((o) => o.imported);
    expect.equal(imported.map((o) => [o.contactId, o.source, o.status]).sort(), [[a.id, 'OtherCRM', 'paid'], [a.id, 'OtherCRM', 'paid']], `both show as imported orders linked to Ada (orders ${JSON.stringify(listed.orders.map((o) => [o.imported, o.source, o.status]))})`);
    expect.equal(h.fakes.payments.sent.length - charges, 0, 'nothing is charged');
    expect.equal(sentSince(h, marks, a), [], 'no receipt goes');
    await notEnrolled(h, expect, wf.id, a.id, 'no workflow starts');
  },

  'payments.order.manage.ac1': async ({ h, expect }) => {
    const order = await adaOrder(h, expect);
    const fulfilled = await done(
      expect,
      rest(h, ACME_USER),
      P.OrderFulfil,
      { id: order.id, lines: order.lines.map((l) => ({ lineId: l.id, quantity: l.quantity })), tracking: { carrier: 'La Poste', number: 'TRACK123' } },
      'marking both items fulfilled with a tracking number',
    );
    expect.equal([fulfilled.fulfilment, fulfilled.tracking?.number], ['fulfilled', 'TRACK123'], 'the order shows as fulfilled with the tracking number');
    await loggedBy(h, expect, order.id, ACME_USER, 'the fulfilment');
  },
  'payments.order.manage.ac2': async ({ h, expect }) => {
    const order = await adaOrder(h, expect);
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, P.OrderFulfil, { id: order.id, lines: order.lines.map((l) => ({ lineId: l.id, quantity: l.quantity })) }), `over ${d.surface}`);
      }
    });
    const still = (await done(expect, rest(h, OWNER), P.OrderList, { ids: [order.id] }, 'the order')).orders[0];
    expect.equal(still?.fulfilment, 'unfulfilled', 'the order is unchanged');
  },
  'payments.order.manage.ac3': async ({ h, expect }) => {
    const order = await adaOrder(h, expect, 2);
    const line = order.lines[0];
    if (!line) throw new Error('no line');
    const message = refused(expect, await call(rest(h, ACME_USER), P.OrderFulfil, { id: order.id, lines: [{ lineId: line.id, quantity: 3 }] }), 'invalid_input', 'marking 3 fulfilled', 'lines.0.quantity');
    mentions(expect, message, ['2'], 'the error says only 2 were ordered');
  },
  'payments.order.manage.ac4': async ({ h, expect }) => {
    const order = await adaOrder(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await done(expect, birch, P.OrderList, { ids: [order.id] }, "the Admin of Birch fetches Acme's order");
    const never = await done(expect, birch, P.OrderList, { ids: [MISSING] }, 'an id that never existed');
    expect.equal([theirs.orders.length, never.orders.length], [0, 0], 'not found, exactly as for an id that never existed');
    refused(expect, await call(birch, P.OrderFulfil, { id: order.id, lines: order.lines.map((l) => ({ lineId: l.id, quantity: 1 })) }), 'not_found', 'and it cannot be changed by id');
  },
  'payments.order.manage.ac5': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, P.OrderExport, {}), 'the assistant exports all orders');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'no file exists until someone approves');
  },
  'payments.transaction.list.ac1': async ({ h, expect }) => {
    const adaPaid = await paidInvoice(h, expect);
    const b = await bob(h, expect);
    const kit = await product(h, expect);
    const bought = await buy(h, expect, [{ priceId: oneTime(kit).id }], { email: ident(h, 'bob@example.com') });
    if (!bought.payment) throw new Error('no payment');
    await done(expect, rest(h, ACME_USER), P.RefundCreate, { paymentId: bought.payment.id }, 'refunding Bob');
    const month = new Date().toISOString().slice(0, 8) + '01';
    const list = await done(expect, rest(h, ACME_USER), P.TransactionList, { from: month, limit: 200 }, 'transactions for this month');
    const adas = list.transactions.find((t) => t.kind === 'payment' && t.invoiceId === adaPaid.invoice.id);
    const bobs = list.transactions.find((t) => t.kind === 'refund' && t.contactId === b.id);
    expect.ok(adas && adas.paymentAccountId !== null && adas.method === 'card' && adas.status === 'succeeded' && adas.contactId === adaPaid.contactId, "Ada's payment shows with its account, method, status and Contact");
    expect.ok(bobs && bobs.paymentAccountId !== null, "Bob's refund shows with its account and Contact");
    const ats = list.transactions.map((t) => Date.parse(t.at));
    expect.ok(ats.every((t, i) => i === 0 || (ats[i - 1] ?? t) >= t), 'newest first');
  },
  'payments.transaction.list.ac2': async ({ h, expect }) => {
    const sam = userId(h, 'Sam');
    const kim = userId(h, 'Kim');
    const adaPaid = await paidInvoiceOwned(h, expect, 'Ada Lovelace', sam);
    const bobPaid = await paidInvoiceOwned(h, expect, 'Bob', kim);
    await withRole(h, 'Sam', 'assigned', async () => {
      const list = await done(expect, rest(h, 'Sam'), P.TransactionList, { limit: 200 }, 'Sam lists transactions');
      expect.ok(list.transactions.some((t) => t.invoiceId === adaPaid), "Ada's show");
      expect.ok(!list.transactions.some((t) => t.invoiceId === bobPaid), "Bob's do not");
    });
  },
  'payments.transaction.list.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ACME_USER), P.TransactionList, { from: '2026-05-10', to: '2026-05-01' }), 'invalid_input', 'listing from 10 May to 1 May', 'to');
    mentions(expect, message, ['before'], 'the error says the range ends before it starts');
  },
  'payments.transaction.list.ac4': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect);
    const acme = (await done(expect, rest(h, ACME_USER), P.TransactionList, { limit: 200 }, "Acme's transactions")).transactions;
    expect.ok(acme.some((t) => t.id === payment.id), 'Acme has a transaction');
    const key = await scopedKey(h, expect, { payments: ['view'] }, { subAccount: 'Birch' });
    const birch = (await done(expect, key.driver, P.TransactionList, { limit: 200 }, 'the Birch key listing transactions over REST')).transactions;
    const acmeIds = new Set(acme.map((t) => t.id));
    expect.equal(birch.filter((t) => acmeIds.has(t.id)), [], "none of Acme's transactions is returned");
  },
  'payments.transaction.list.ac5': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, P.TransactionExport, {}), 'the assistant exports them all to CSV');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'no file exists until someone approves');
  },
} satisfies Bindings;

async function paidInvoiceOwned(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect'], contact: string, ownerId: string): Promise<string> {
  const { invoice } = await paidInvoice(h, expect, contact);
  await done(expect, rest(h, OWNER), R.OwnerSet, { recordId: invoice.contactId, ownerId }, `${contact} is owned`);
  return invoice.id;
}

export const failing = {} satisfies Bindings;
