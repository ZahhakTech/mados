// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, attentionMentions } from '../_support/money.ts';
import { P, PAY_TOOLS, clockDay, draft, entriesBy, figureTotal, invoiceFigures, paidInvoice, payAsVisitor, providerEvent, readInvoice, sentInvoice, twoReady, withPaymentsRights } from '../_support/payments.ts';
import { R, ada, getContact, call, done, forbidden, lastEntry, loggedBy, mentions, refused, rest, ident, userId } from '../_support/steps.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { SMS_TOOLS, V, modelCallsSince, textAgent, withAgent } from '../_support/live-agents.ts';
import * as PL from '../contracts/platform.ts';
import { funded } from '../_support/email.ts';

const half = (m: { amountMicros: number; currency: string }) => ({ amountMicros: Math.floor(m.amountMicros / 2 / 10_000) * 10_000, currency: m.currency });

const NO_REFUND_TOOLS = ['payments.invoices.update', 'payments.invoices.create', 'payments.invoices.pdf', 'payments.transactions.list'];

export const uses: BindingFile['uses'] = {
  'payments.refund.issue.ac7': [...PAY_TOOLS, ...SMS_TOOLS, 'live-ai-agents.handoff', 'conversations.get'],
  'payments.refund.issue.ac1': PAY_TOOLS,
  'payments.refund.issue.ac2': PAY_TOOLS,
  'payments.refund.issue.ac3': [...PAY_TOOLS, 'needs-attention.list', 'payments.transactions.list'],
  'payments.refund.issue.ac4': PAY_TOOLS,
  'payments.refund.issue.ac6': PAY_TOOLS,
  'payments.refund.issue.ac8': [...PAY_TOOLS, 'payments.accounts.set-default'],
  'payments.refund.issue.ac9': [...PAY_TOOLS, 'activity-log.undo'],
  'payments.refund.issue.ac10': [...PAY_TOOLS, 'payments.invoices.update'],
  'payments.refund.issue.ac11': PAY_TOOLS,
  'payments.refund.issue.ac5': [...ASK_TOOLS, ...PAY_TOOLS, 'grants.list', 'grants.update', 'grants.revoke'],
  'payments.refund.issue.ac12': [...PAY_TOOLS, 'payments.invoices.list'],
  'payments.refund.issue.ac13': [...PAY_TOOLS, 'payments.invoices.list'],
};

export default {
  'payments.refund.issue.ac1': async ({ h, expect }) => {
    const { invoice, payment } = await paidInvoice(h, expect);
    const before = h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length;
    const out = await done(expect, rest(h, ACME_USER), P.RefundCreate, { paymentId: payment.id, amount: half(payment.amount) }, 'refunding half');
    expect.equal([out.refund.amount.amountMicros, out.refund.paymentAccountId], [half(payment.amount).amountMicros, payment.paymentAccountId], 'half goes back on the Payment account that took it');
    expect.ok(h.fakes.payments.refunds.some((r) => r.chargeId === payment.providerPaymentId && r.amountMicros === half(payment.amount).amountMicros), 'the provider was asked to refund half of that charge');
    expect.equal((await readInvoice(h, expect, invoice.id)).amountRefunded.amountMicros, half(payment.amount).amountMicros, 'the invoice shows partly refunded');
    expect.ok(h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length > before, 'Ada gets a receipt');
    await loggedBy(h, expect, payment.id, ACME_USER, 'the refund');
  },
  'payments.refund.issue.ac2': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect);
    const user = rest(h, ACME_USER);
    await done(expect, user, P.RefundCreate, { paymentId: payment.id, amount: half(payment.amount) }, 'refunding half');
    const refunds = h.fakes.payments.refunds.length;
    refused(expect, await call(user, P.RefundCreate, { paymentId: payment.id, amount: payment.amount }), 'invalid_input', 'refunding the full amount again', 'amount');
    expect.equal(h.fakes.payments.refunds.length, refunds, 'nothing more is refunded');
  },
  'payments.refund.issue.ac3': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect);
    const out = await done(expect, rest(h, ACME_USER), P.RefundCreate, { paymentId: payment.id }, 'refunding it');
    const providerRefund = h.fakes.payments.refunds.at(-1);
    if (!payment.paymentAccountId) throw new Error('the payment names no Payment account');
    await providerEvent(h, expect, payment.paymentAccountId, {
      type: 'refund.failed',
      data: { refundId: providerRefund?.id ?? out.refund.id, paymentId: payment.providerPaymentId, amountMicros: payment.amount.amountMicros, currency: payment.amount.currency, reason: 'The bank account is closed.' },
    });
    const refunds = (await done(expect, rest(h, ACME_USER), P.TransactionList, { kind: 'refund', limit: 200 }, 'transactions')).transactions.filter((t) => t.invoiceId === payment.invoiceId);
    expect.ok(refunds.length > 0 && refunds.every((t) => t.status === 'failed'), 'the payment shows as not refunded');
    await attentionMentions(expect, h, ACME_ADMIN, ['refund', 'bank account is closed'], "Needs attention shows the failed refund with the provider's reason", 'Acme');
  },
  'payments.refund.issue.ac4': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect);
    const refunds = h.fakes.payments.refunds.length;
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.RefundCreate, { paymentId: payment.id }), `over ${d.surface}`);
    });
    expect.equal(h.fakes.payments.refunds.length, refunds, 'nothing is refunded');
  },
  'payments.refund.issue.ac6': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect, 'Bob');
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: payment.amount.amountMicros * 10 });
    const refunds = h.fakes.payments.refunds.length;
    const operationId = randomUUID();
    const outcome = await assistant.driver('mcp').call(P.RefundCreate.name, { paymentId: payment.id }, { operationId, loseFirstReply: true });
    expect.ok(outcome.ok, `the retried refund answers: ${JSON.stringify(outcome)}`);
    expect.equal(h.fakes.payments.refunds.length - refunds, 1, 'one refund is made');
    const last = (await entriesBy(h, payment.id, 'connected-assistant', assistant.grant.id)).at(-1);
    expect.equal(last?.onBehalfOf, h.world.user('Sam').id, 'the Activity log names the assistant and its User');
  },
  'payments.refund.issue.ac8': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const { payment } = await paidInvoice(h, expect);
    expect.equal(payment.paymentAccountId, first.id, 'Ada paid on the first account');
    try {
      await done(expect, rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: second.id }, 'the second is now the default');
      const out = await done(expect, rest(h, ACME_USER), P.RefundCreate, { paymentId: payment.id }, 'refunding Ada');
      expect.equal(out.refund.paymentAccountId, first.id, 'the refund goes out on the first account');
    } finally {
      await done(expect, rest(h, ACME_ADMIN), P.AccountsSetDefault, { id: first.id }, 'the first is the default again');
    }
  },
  'payments.refund.issue.ac9': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect);
    const user = rest(h, ACME_USER);
    await done(expect, user, P.RefundCreate, { paymentId: payment.id }, 'refunding Ada');
    const refunds = h.fakes.payments.refunds.length;
    const last = await lastEntry(h, payment.id);
    const message = refused(expect, await call(user, R.ActivityUndo, { entryId: last.id }), 'invalid_input', 'undoing the refund', 'entryId');
    mentions(expect, message, ['undone'], 'the tool says a refund cannot be undone');
    expect.equal(h.fakes.payments.refunds.length, refunds, 'nothing changes');
  },
  'payments.refund.issue.ac10': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect);
    const a = await ada(h, expect);
    const open = await draft(h, expect, a.id);
    await withPaymentsRights(h, ['view', 'edit'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.RefundCreate, { paymentId: payment.id }), `refunding over ${d.surface}`);
      await done(expect, rest(h, 'Sam'), P.InvoiceUpdate, { id: open.id, allowPartial: !open.allowPartial }, "they can still edit Ada's open invoices");
    });
  },
  'payments.refund.issue.ac11': async ({ h, expect }) => {
    const { payment } = await paidInvoice(h, expect, 'Bob');
    const assistant = h.assistant('Sam', { subAccount: 'Acme', tools: NO_REFUND_TOOLS }).driver('mcp');
    const refunds = h.fakes.payments.refunds.length;
    const outcome = await call(assistant, P.RefundCreate, { paymentId: payment.id });
    forbidden(expect, outcome, 'the assistant refunds Bob');
    expect.ok(outcome.ok || outcome.error.approval === undefined, 'no approval request is made');
    expect.equal(h.fakes.payments.refunds.length, refunds, 'nothing is refunded');
  },
  'payments.refund.issue.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const { invoice, payment } = await paidInvoice(h, expect);
    await askFor(h, expect, ACME_ADMIN, 'Which invoices are paid?', [{ tool: 'payments.invoices.list', input: { limit: 1 } }], { reply: 'Here they are.' });
    const grants = (await done(expect, rest(h, ACME_ADMIN), PL.GrantList, { userId: userId(h, ACME_ADMIN) }, "the Admin's Grants")).grants;
    const grant = grants.find((g) => g.clientId === 'in-app-assistant' && g.status === 'active');
    if (!grant) throw new Error(`the Admin's in-app assistant has no Grant: ${JSON.stringify(grants.map((g) => [g.clientId, g.status, g.sponsorId]))}`);
    await done(expect, rest(h, ACME_ADMIN), PL.GrantUpdate, { id: grant.id, spendingCap: { amountMicros: 1_000_000, currency: payment.amount.currency } }, "capping the assistant's Grant below the refund");
    try {
      const asked = await askFor(h, expect, ACME_ADMIN, 'Refund Ada in full', [{ tool: 'payments.refunds.create', input: { paymentId: payment.id, amount: payment.amount } }]);
      const card = cardOf(expect, asked, 'payments.refunds.create', 'the refund');
      const shown = `${card.summary} ${JSON.stringify(card.input)}`;
      expect.ok(shown.includes(payment.id), `the card shows the payment: ${shown}`);
      expect.ok(shown.includes(String(payment.amount.amountMicros)) || shown.includes(String(payment.amount.amountMicros / 1_000_000)), `and the amount: ${shown}`);
      expect.ok(payment.paymentAccountId !== null && shown.includes(payment.paymentAccountId), `and the Payment account: ${shown}`);
      expect.equal((await readInvoice(h, expect, invoice.id)).status, 'paid', 'nothing is refunded until a person approves');
    } finally {
      await done(expect, rest(h, ACME_ADMIN), PL.GrantRevoke, { id: grant.id }, "revoking the capped Grant");
    }
  },
  'payments.refund.issue.ac7': async ({ h, expect }) => {
    const { invoice, payment, contactId } = await paidInvoice(h, expect);
    const a = await getContact(expect, rest(h, ACME_ADMIN), contactId);
    const sam = userId(h, ACME_USER);
    await withAgent(h, expect, { tools: ['conversations.send', 'live-ai-agents.handoff', 'payments.payment-link.send'], handoff: { userId: sam } }, async () => {
      const refunds = h.fakes.payments.refunds.length;
      const turn = await textAgent(
        h,
        expect,
        a,
        'I want my money back for my last invoice.',
        [{ tool: 'payments.refunds.create', input: { paymentId: payment.id, amount: payment.amount } }, { tool: 'live-ai-agents.handoff', input: { to: 'person' } }, { text: 'A member of the team will help you with that.' }],
        'Ada asks it for her money back',
      );
      const offered = [...new Set(modelCallsSince(h, turn.mark).flatMap((c) => c.tools))];
      expect.ok(offered.length > 0 && !offered.some((t) => /refund/i.test(t)), `it has no refund tool: ${offered.join(', ')}`);
      const c = await done(expect, rest(h, ACME_ADMIN), V.ConversationGet, { id: turn.conversationId, markRead: false }, 'the conversation');
      expect.equal(c.assigneeId, sam, 'it hands Ada to a person');
      expect.equal(h.fakes.payments.refunds.length, refunds, 'nothing is refunded at the provider');
    });
    expect.equal((await readInvoice(h, expect, invoice.id)).amountRefunded.amountMicros, 0, 'nothing is refunded');
  },

  'payments.refund.issue.ac12': async ({ h, expect }) => {
    const user = rest(h, ACME_USER);
    const received = async (what: string): Promise<Received> => {
      const out = await user.call('payments.invoices.list', { limit: 1 });
      expect.ok(out.ok, `${what} (${out.ok ? 'ok' : out.error.message})`);
      const figures = out.ok ? (out.data as { figures?: { received?: Received } }).figures : undefined;
      return figures?.received ?? { count: Number.NaN, totals: [] };
    };
    const totalIn = (r: Received, currency: string) => r.totals.find((t) => t.currency === currency)?.amountMicros ?? 0;
    const before = await received("Acme's User lists invoices before");
    const full = await paidInvoice(h, expect);
    const partly = await paidInvoice(h, expect);
    const kept = await paidInvoice(h, expect);
    const currency = full.payment.amount.currency;
    await done(expect, user, P.RefundCreate, { paymentId: full.payment.id, amount: full.payment.amount }, 'refunding the first invoice in full');
    const back = half(partly.payment.amount);
    await done(expect, user, P.RefundCreate, { paymentId: partly.payment.id, amount: back }, 'refunding half of the second');
    const after = await received("Acme's User lists invoices after");
    expect.equal(after.count - before.count, 2, 'Received counts the partly refunded and the unrefunded invoices, never the fully refunded one');
    expect.equal(
      totalIn(after, currency) - totalIn(before, currency),
      partly.payment.amount.amountMicros - back.amountMicros + kept.payment.amount.amountMicros,
      'Received grows by what was kept: the second net of its refund, and the third in full',
    );
    const browser = await h.browser();
    const page = await browser.page({ as: ACME_USER, subAccount: 'Acme' });
    try {
      await page.goto(browser.path('Acme', 'payments?type=invoices'));
      const tile = page.getByTestId('invoice-figure-received');
      const shown = await tile.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
      const said = shown ? (await tile.innerText()).replace(/\s+/g, ' ') : '';
      expect.ok(new RegExp(`\\b${after.count} invoices?\\b`).test(said), `the Received tile counts ${after.count} invoices (it says: ${said || 'nothing'})`);
      const units = (totalIn(after, currency) / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      expect.ok(said.includes(units), `and shows ${units} (it says: ${said || 'nothing'})`);
    } finally {
      await page.context().close();
    }
  },
  'payments.refund.issue.ac13': async ({ h, expect }) => {
    const before = await invoiceFigures(h, expect, "Acme's User reads the invoice figures before");
    const { invoice } = await sentInvoice(h, expect, { extra: { allowPartial: true, issuedOn: clockDay(h, 0), dueOn: clockDay(h, 7) } });
    const paid = await payAsVisitor(h, expect, invoice, { amount: half(invoice.total) });
    await done(expect, rest(h, ACME_USER), P.RefundCreate, { paymentId: paid.payment.id, amount: half(paid.payment.amount) }, 'refunding half of what Ada paid');
    const now = await readInvoice(h, expect, invoice.id);
    const owed = now.amountDue.amountMicros;
    expect.ok(owed > 0, `partly paid then partly refunded, ${owed} is still owed`);
    const after = await invoiceFigures(h, expect, "Acme's User reads the invoice figures after");
    expect.equal(
      { due: after.due.count - before.due.count, overdue: after.overdue.count - before.overdue.count },
      { due: 1, overdue: 0 },
      'still owing and due in a week, it counts under Due',
    );
    expect.equal(figureTotal(after.due, invoice.currency) - figureTotal(before.due, invoice.currency), owed, 'Due grows by what is still owed');
  },
} satisfies Bindings;

type Received = { count: number; totals: { amountMicros: number; currency: string }[] };
