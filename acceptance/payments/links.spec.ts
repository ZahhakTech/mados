// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ACME_USER } from '../_support/money.ts';
import { ACCOUNT_TOOLS, P, oneTime, payAsVisitor, paymentAccount, product, tokenOf, visitor, withPaymentsRights } from '../_support/payments.ts';
import { R, ada, approvalOf, bob, call, lastEntry, cast, done, forbidden, many, mentions, poll, refused, rest, undoLast, ident } from '../_support/steps.ts';
import { stopped } from '../consent/support.ts';
import { ACCOUNT_TOOLS as CHANNEL_TOOLS, channelAccount } from '../_support/messaging.ts';

async function link(h: Harness, expect: Expect, adjustable?: { min: number; max: number }) {
  await paymentAccount(h, expect);
  const p = await product(h, expect);
  const made = await done(expect, rest(h, ACME_USER), P.LinkCreate, { items: [{ priceId: oneTime(p).id, quantity: 1, ...(adjustable ? { adjustable } : {}) }] }, "a link for 'Starter kit'");
  return { link: made, product: p };
}

const LINK = [...ACCOUNT_TOOLS, 'payments.products.create', 'payments.checkouts.create', 'payments.checkouts.complete'];
const TEXT = [...ACCOUNT_TOOLS, 'contacts.create', 'payments.products.create', 'payments.invoices.pay', 'payments.invoices.pdf', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'payments.payment-link.send.ac1': [...TEXT, ...CHANNEL_TOOLS],
  'payments.payment-link.send.ac2': TEXT,
  'payments.payment-link.send.ac3': TEXT,
  'payments.payment-link.send.ac4': [...TEXT, ...CHANNEL_TOOLS],
  'payments.payment-link.send.ac5': TEXT,
  'payments.link.create.ac1': [...LINK, 'contacts.create'],
  'payments.link.create.ac2': LINK,
  'payments.link.create.ac3': [...ACCOUNT_TOOLS, 'payments.products.create'],
  'payments.link.create.ac4': LINK,
  'payments.link.create.ac6': [...LINK, 'activity-log.undo'],
  'payments.payment-link.send.ac6': [...TEXT, 'consent.withdraw', ...CHANNEL_TOOLS],
  'payments.link.create.ac5': [...LINK, 'contacts.create', 'records.bulk.start', 'approvals.get'],
};

export default {
  'payments.payment-link.send.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    await paymentAccount(h, expect);
    const p = await product(h, expect);
    const before = h.fakes.sms.sent.length;
    const out = await done(expect, rest(h, ACME_USER), P.PaymentLinkSend, { contactId: b.id, items: [{ priceId: oneTime(p).id, quantity: 1 }] }, "texting Bob a link for 'Starter kit'");
    const sms = h.fakes.sms.sent.slice(before).find((m) => m.to === ident(h, '+12025550199'));
    expect.ok(sms?.body.includes(tokenOf(out.invoice.payUrl)), 'the captured SMS to +12025550199 has the link');
    const paid = await payAsVisitor(h, expect, out.invoice);
    expect.equal(paid.invoice.status, 'paid', 'the invoice behind it is paid');
  },
  'payments.payment-link.send.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const before = h.fakes.sms.sent.length;
    await withPaymentsRights(h, ['view', 'create', 'edit', 'delete', 'export', 'refund'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.PaymentLinkSend, { contactId: b.id, amount: { amountMicros: 10_000_000, currency: 'USD' } }), `over ${d.surface}`);
    });
    expect.equal(h.fakes.sms.sent.length, before, 'nothing is sent');
  },
  'payments.payment-link.send.ac3': async ({ h, expect }) => {
    const cy = await cast(h, expect, 'Cy');
    await paymentAccount(h, expect);
    const before = h.fakes.sms.sent.length;
    const message = refused(expect, await call(rest(h, ACME_USER), P.PaymentLinkSend, { contactId: cy.id, amount: { amountMicros: 10_000_000, currency: 'USD' } }), 'invalid_input', 'texting Cy a payment link', 'contactId');
    mentions(expect, message, ['phone'], 'the error says Cy has no phone');
    expect.equal(h.fakes.sms.sent.length, before, 'nothing is sent');
  },
  'payments.payment-link.send.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    await paymentAccount(h, expect);
    const p = await product(h, expect);
    const agent = h.liveAgent('Acme', { tools: [P.PaymentLinkSend.name] });
    const before = h.fakes.sms.sent.length;
    const out = await done(expect, agent.driver('internal'), P.PaymentLinkSend, { contactId: a.id, items: [{ priceId: oneTime(p).id, quantity: 1 }] }, "the Live AI agent texting Ada a link for 'Starter kit'");
    expect.equal(out.invoice.total.amountMicros, oneTime(p).amount.amountMicros, 'the link is at the catalogue price');
    await poll(async () => (h.fakes.sms.sent.slice(before).some((m) => m.to === a.phone && m.body.includes(tokenOf(out.invoice.payUrl))) ? true : null), 'Ada to get the link by SMS', 30_000);
    const entry = await lastEntry(h, out.invoice.id);
    expect.equal({ kind: entry.principalKind, id: entry.principalId }, { kind: 'live-ai-agent', id: agent.agent.id }, 'the Activity log names the Live AI agent');
  },
  'payments.payment-link.send.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await paymentAccount(h, expect);
    const p = await product(h, expect);
    const agent = h.liveAgent('Acme', { tools: [P.PaymentLinkSend.name] });
    const half = { amountMicros: Math.floor(oneTime(p).amount.amountMicros / 2), currency: oneTime(p).amount.currency };
    const before = h.fakes.sms.sent.length;
    const outcome = await call(agent.driver('internal'), P.PaymentLinkSend, { contactId: a.id, amount: half });
    expect.ok(!outcome.ok, `the Live AI agent sending a link at half price is refused: ${JSON.stringify(outcome)}`);
    expect.equal(h.fakes.sms.sent.length, before, 'no other price is sent');
  },
  'payments.payment-link.send.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    await stopped(h, expect, b.id);
    await paymentAccount(h, expect);
    const p = await product(h, expect);
    const before = h.fakes.sms.sent.length;
    const out = await done(expect, rest(h, ACME_USER), P.PaymentLinkSend, { contactId: b.id, items: [{ priceId: oneTime(p).id, quantity: 1 }] }, "texting Bob a link for 'Starter kit'");
    expect.ok(!out.sent && /opt|stop|unsubscrib/i.test(out.reason ?? ''), `the SMS is blocked with the opt-out reason: ${JSON.stringify({ sent: out.sent, reason: out.reason })}`);
    expect.equal(h.fakes.sms.sent.slice(before).filter((m) => m.to === b.phone).length, 0, 'nothing reaches Bob');
  },
  'payments.link.create.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const account = await paymentAccount(h, expect);
    const { link: l } = await link(h, expect);
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { linkToken: tokenOf(l.url), customer: { email: ident(h, 'bob@example.com') } }, 'Bob opens the link');
    const paid = await done(expect, v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD }, 'Bob pays through the link');
    const order = (await done(expect, rest(h, 'Owner of Harbor'), P.OrderList, { ids: [paid.order?.id ?? ''], limit: 1 }, 'reading the order as staff')).orders[0];
    expect.equal([order?.status, order?.paymentAccountId, order?.contactId], ['paid', account.id, b.id], 'an order for Bob is paid on the default Payment account and linked to his Contact');
  },
  'payments.link.create.ac2': async ({ h, expect }) => {
    const { link: l } = await link(h, expect);
    await done(expect, rest(h, ACME_USER), P.LinkUpdate, { id: l.id, active: false }, 'switching the link off');
    const before = h.fakes.payments.sent.length;
    const message = refused(expect, await call(visitor(h), P.CheckoutCreate, { linkToken: tokenOf(l.url), customer: { email: ident(h, 'bob@example.com') } }), 'invalid_input', 'paying through it', 'linkToken');
    mentions(expect, message, ['no longer'], 'the page says the link no longer works');
    expect.equal(h.fakes.payments.sent.length, before, 'refused before any charge');
  },
  'payments.link.create.ac3': async ({ h, expect }) => {
    const p = await product(h, expect);
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.LinkCreate, { items: [{ priceId: oneTime(p).id, quantity: 1 }] }), `over ${d.surface}`);
    });
  },
  'payments.link.create.ac4': async ({ h, expect }) => {
    const { link: l, product: p } = await link(h, expect, { min: 1, max: 5 });
    const before = h.fakes.payments.sent.length;
    const message = refused(
      expect,
      await call(visitor(h), P.CheckoutCreate, { linkToken: tokenOf(l.url), items: [{ priceId: oneTime(p).id, quantity: 6 }], customer: { email: ident(h, 'bob@example.com') } }),
      'invalid_input',
      'asking for 6',
      'items.0.quantity',
    );
    mentions(expect, message, ['5'], 'it says 5 is the most');
    expect.equal(h.fakes.payments.sent.length, before, 'nothing is charged');
  },
  'payments.link.create.ac5': async ({ h, expect }) => {
    const { link: l } = await link(h, expect);
    const ids = await many(h, expect, 200, (i) => ({ phone: `+1202555${String(3000 + i).padStart(4, '0')}` }));
    const before = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const outcome = await call(assistant, R.BulkStart, { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'sms', body: `Get your Starter kit: ${l.url}` } });
    const approvalId = approvalOf(expect, outcome, 'the assistant sends the link to 200 Contacts');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the send waits in the Approvals list');
    expect.equal(h.fakes.sms.sent.length, before, 'nothing goes until someone approves');
  },
  'payments.link.create.ac6': async ({ h, expect }) => {
    const { link: l } = await link(h, expect);
    const user = rest(h, ACME_USER);
    await done(expect, user, P.LinkUpdate, { id: l.id, active: false }, 'switching it off');
    await undoLast(h, expect, user, l.id, 'undoing it');
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { linkToken: tokenOf(l.url), customer: { email: ident(h, 'bob@example.com') } }, 'the link opens');
    const paid = await done(expect, v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD }, 'and takes a payment again');
    expect.equal(paid.order?.status, 'paid', 'the link takes payments again');
  },
} satisfies Bindings;
