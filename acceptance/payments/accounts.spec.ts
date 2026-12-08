// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, BIRCH_ADMIN, OWNER, accountScope, attentionMentions, withoutRight } from '../_support/money.ts';
import {
  CHECKOUT_TOOLS, P, PAY_TOOLS, SUBSCRIPTION_TOOLS, TYPED_CARD, accounts, connectReady, entriesBy, holds, oneTime, paidInvoice, payOnCheckoutPage, paymentAccount, product, providerEvent, readInvoice, rowsHolding,
  sentInvoice, payAsVisitor, subscription, twoReady, visitor,
} from '../_support/payments.ts';
import { R, approvalOf, call, done, forbidden, ident, mentions, refused, rest, undoLast, userId } from '../_support/steps.ts';

const APPROVALS = ['approvals.get'];

export const uses: BindingFile['uses'] = {
  'payments.account.connect.ac3': ['needs-attention.list'],
  'payments.account.connect.ac5': [...SUBSCRIPTION_TOOLS, 'payments.subscriptions.cancel'],
  'payments.account.connect.ac6': APPROVALS,
  'payments.account.connect.ac7': ['payments.accounts.set-default'],
  'payments.account.connect.ac8': [...CHECKOUT_TOOLS, 'payments.checkouts.list', 'payments.transactions.list'],
  'payments.account.connect.ac9': ['payments.accounts.set-default'],
  'payments.account.default.ac1': [...PAY_TOOLS, 'payments.accounts.connect', 'payments.accounts.list'],
  'payments.account.default.ac3': ['payments.accounts.connect', 'payments.accounts.list'],
  'payments.account.default.ac4': [...APPROVALS, 'payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive'],
  'payments.account.default.ac5': ['activity-log.undo', 'payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive'],
  'payments.account.default.ac6': [...SUBSCRIPTION_TOOLS, 'payments.subscriptions.pause'],
};

export default {
  'payments.account.connect.ac1': async ({ h, expect }) => {
    const ready = await connectReady(h, expect, { subAccount: 'Acme', who: ACME_ADMIN });
    expect.equal([ready.status, ready.canTakePayments, ready.provider], ['ready', true, P.FAKE_PROVIDER], 'the Payment account shows as ready and can take payments');
    const byStaff = await entriesBy(h, ready.id, 'user');
    expect.equal(byStaff.map((e) => e.principalId), [userId(h, ACME_ADMIN)], 'one Activity log entry names the Admin');
  },
  'payments.account.connect.ac2': async ({ h, expect }) => {
    const before = (await accounts(h, expect)).length;
    await withoutRight(h, 'payments', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.AccountsConnect, { provider: P.FAKE_PROVIDER }), `connecting over ${d.surface}`);
    });
    expect.equal((await accounts(h, expect)).length, before, 'nothing is connected');
  },
  'payments.account.connect.ac3': async ({ h, expect }) => {
    const { account } = await done(expect, rest(h, ACME_ADMIN), P.AccountsConnect, { provider: P.FAKE_PROVIDER }, 'connecting');
    await providerEvent(h, expect, account.id, { type: 'account.updated', data: { ready: false, requirements: ['bank account details'], lossesCarriedBy: 'provider' } });
    const listed = (await accounts(h, expect)).find((a) => a.id === account.id);
    expect.equal([listed?.status, listed?.canTakePayments], ['onboarding', false], 'the account shows as not ready and takes no payments');
    expect.ok(listed?.requirements.includes('bank account details'), 'it lists what the provider still needs');
    await attentionMentions(expect, h, ACME_ADMIN, ['bank account details'], 'Needs attention says what the provider still needs', 'Acme');
  },
  'payments.account.connect.ac4': async ({ h, expect }) => {
    const first = await paymentAccount(h, expect);
    const second = await connectReady(h, expect, { provider: P.FAKE_PROVIDER_B });
    const list = await accounts(h, expect);
    for (const id of [first.id, second.id]) expect.ok(list.some((a) => a.id === id && a.status === 'ready'), 'both are listed as ready');
    expect.equal(list.find((a) => a.isDefault)?.id, first.id, 'the first stays the default for new sales');
  },
  'payments.account.connect.ac5': async ({ h, expect }) => {
    const { subscription: sub } = await subscription(h, expect);
    const admin = rest(h, ACME_ADMIN);
    try {
      const message = refused(expect, await call(admin, P.AccountsDisconnect, { id: sub.paymentAccountId }), 'invalid_input', 'disconnecting the account', 'id');
      mentions(expect, message, ['subscription'], 'the error says the running subscription must be moved or ended first');
      expect.ok((await accounts(h, expect)).some((a) => a.id === sub.paymentAccountId && a.status === 'ready'), 'the account stays connected');
    } finally {
      await done(expect, rest(h, OWNER), P.SubscriptionCancel, { id: sub.id, at: 'now' }, 'ending the subscription for later steps');
    }
  },
  'payments.account.connect.ac6': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const before = (await accounts(h, expect)).length;
    const assistant = h.assistant(ACME_ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, P.AccountsConnect, { provider: P.FAKE_PROVIDER }), 'the assistant connects a second account');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await accounts(h, expect)).length, before, 'nothing is connected until someone approves');
  },
  'payments.account.connect.ac7': async ({ h, expect }) => {
    const acme = await paymentAccount(h, expect);
    await paymentAccount(h, expect, 'Birch');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), P.AccountsList, {}, 'the Admin of Birch lists Payment accounts');
    expect.ok(birch.accounts.length > 0 && birch.accounts.every((a) => a.id !== acme.id), "only Birch's are listed");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.AccountsSetDefault, { id: acme.id }), 'not_found', "Acme's id answers not found");
  },
  'payments.account.connect.ac8': async ({ h, expect }) => {
    const account = await paymentAccount(h, expect);
    expect.equal(account.provider, P.FAKE_PROVIDER, 'Acme sells through its fake Payment account');
    const kit = await product(h, expect, { monthly: null });
    const email = ident(h, 'ada@example.com');
    const checkout = await done(expect, visitor(h), P.CheckoutCreate, { items: [{ priceId: oneTime(kit).id, quantity: 1 }], customer: { email } }, 'a visitor starts a checkout on an order form');
    const charges = h.fakes.payments.sent.length;
    const payments = async () => (await done(expect, rest(h, ACME_USER), P.TransactionList, { kind: 'payment', limit: 200 }, 'listing the payments')).transactions;
    const known = new Set((await payments()).map((p) => p.id));
    const { sent } = await payOnCheckoutPage(h, expect, checkout.id, 'the visitor pays with a test card');
    const paid = (await done(expect, rest(h, ACME_USER), P.CheckoutList, { status: 'paid', limit: 200 }, 'listing the paid checkouts')).checkouts.find((c) => c.id === checkout.id);
    expect.ok(paid !== undefined, 'the checkout is paid');
    expect.equal(h.fakes.payments.sent.length - charges, 1, 'by one charge at the fake provider');
    const theirs = (await payments()).filter((p) => !known.has(p.id));
    expect.equal(theirs.map((p) => [p.method, p.status, p.amount.amountMicros, p.paymentAccountId]), [['card', 'succeeded', oneTime(kit).amount.amountMicros, account.id]], "as one card payment on Acme's fake Payment account");
    const ours = sent.filter((r) => r.body !== '');
    expect.ok(ours.some((r) => r.body.includes(checkout.id)), `the page paid through our servers with the provider's token: ${JSON.stringify(ours.map((r) => r.url))}`);
    for (const r of sent) {
      expect.ok(!r.url.includes(TYPED_CARD.number) && !r.body.includes(TYPED_CARD.number) && !holds(r.body, TYPED_CARD.code), `no request to our servers holds the card number or its security code: ${r.url}`);
    }
    expect.equal(await rowsHolding(h, TYPED_CARD.number), [], 'no row of ours holds the card number');
    expect.ok(!JSON.stringify(h.unexpectedErrors).includes(TYPED_CARD.number) && !JSON.stringify(h.refusals).includes(TYPED_CARD.number), 'and no log of ours');
  },
  'payments.account.connect.ac9': async ({ h, expect }) => {
    const harbor = await connectReady(h, expect, { subAccount: null, who: OWNER });
    expect.equal([harbor.subAccountId, harbor.canTakePayments], [null, true], "Harbor's own Payment account is ready");
    const own = await done(expect, accountScope(h), P.AccountsList, {}, "Harbor's Payment accounts");
    expect.ok(own.accounts.some((a) => a.id === harbor.id), 'it is listed for Harbor');
    for (const sub of ['Acme', 'Birch', 'Cedar']) {
      const listed = await done(expect, rest(h, OWNER, sub), P.AccountsList, {}, `${sub}'s Payment accounts`);
      expect.ok(!listed.accounts.some((a) => a.id === harbor.id), `${sub} does not list Harbor's account`);
      refused(expect, await call(rest(h, OWNER, sub), P.AccountsSetDefault, { id: harbor.id }), 'not_found', `${sub} cannot sell through it`);
    }
  },
  'payments.account.default.ac1': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const ada = await paidInvoice(h, expect, 'Ada Lovelace');
    try {
      await done(expect, rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: second.id }, 'making the second account the default');
      const bob = await sentInvoice(h, expect, { contact: 'Bob' });
      const paid = await payAsVisitor(h, expect, bob.invoice);
      expect.equal(paid.payment.paymentAccountId, second.id, "Bob's payment is on the second account");
      expect.equal((await readInvoice(h, expect, ada.invoice.id)).paymentAccountId, first.id, "Ada's stays on the first");
      expect.equal(ada.payment.paymentAccountId, first.id, "Ada's payment was taken on the first");
    } finally {
      await done(expect, rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: first.id }, 'the first is the default again');
    }
  },
  'payments.account.default.ac2': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    await withoutRight(h, 'payments', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.AccountsSetDefault, { id: second.id }), `over ${d.surface}`);
    });
    expect.equal((await accounts(h, expect)).find((a) => a.isDefault)?.id, first.id, 'the default is unchanged');
  },
  'payments.account.default.ac3': async ({ h, expect }) => {
    const first = await paymentAccount(h, expect);
    const { account } = await done(expect, rest(h, ACME_ADMIN), P.AccountsConnect, { provider: P.FAKE_PROVIDER }, 'a second account, not ready');
    const message = refused(expect, await call(rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: account.id }), 'invalid_input', 'making it the default', 'id');
    mentions(expect, message, ['payments'], 'the error says the account cannot take payments yet');
    expect.equal((await accounts(h, expect)).find((a) => a.isDefault)?.id, first.id, 'the default is unchanged');
  },
  'payments.account.default.ac4': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const assistant = h.assistant(ACME_ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, P.AccountsSetDefault, { id: second.id }), 'the assistant makes the second the default');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await accounts(h, expect)).find((a) => a.isDefault)?.id, first.id, 'the default stays until someone approves');
  },
  'payments.account.default.ac5': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const admin = rest(h, ACME_ADMIN);
    await done(expect, admin, P.AccountsSetDefault, { id: second.id }, 'changing the default');
    await undoLast(h, expect, admin, second.id, 'undoing the change');
    expect.equal((await accounts(h, expect)).find((a) => a.isDefault)?.id, first.id, 'the old default is back for new sales');
  },
  'payments.account.default.ac6': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const { subscription: sub } = await subscription(h, expect);
    expect.equal(sub.paymentAccountId, first.id, "Ada's subscription runs on the first account");
    try {
      await done(expect, rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: second.id }, 'making the second the default');
      const read = await done(expect, rest(h, OWNER), P.SubscriptionPause, { id: sub.id, action: 'pause' }, 'reading the subscription by pausing it');
      expect.equal(read.paymentAccountId, first.id, "Ada's renewals stay on the first account");
      await done(expect, rest(h, OWNER), P.SubscriptionPause, { id: sub.id, action: 'resume' }, 'resuming it');
    } finally {
      await done(expect, rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: first.id }, 'the first is the default again');
      await done(expect, rest(h, OWNER), P.SubscriptionCancel, { id: sub.id, at: 'now' }, 'ending the subscription');
    }
  },
} satisfies Bindings;
