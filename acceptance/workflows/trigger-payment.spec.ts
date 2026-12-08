// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as Pay from '../_support/payments.ts';
import { KIM, W, ada, done, enrolled, enrollmentsOf, key, rest, trigger } from '../_support/workflows.ts';
import { allEnrollments, handed, listening, quiet, refusedTrigger, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;
const P = Pay.P;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];
const PAID = [...Pay.PAY_TOOLS, 'payments.invoices.pdf'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.payment.ac1': [...LISTEN, ...PAID, 'contacts.create'],
  'workflows.trigger.payment.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.payment.ac3': ['workflows.create', 'workflows.get'],
  'workflows.trigger.payment.ac4': [...LISTEN, ...PAID, 'contacts.create', 'payments.events.receive'],
  'workflows.trigger.payment.ac6': [...LISTEN, ...PAID, 'contacts.create', 'payments.refunds.create'],
  'workflows.trigger.payment.ac7': [...LISTEN, ...Pay.CHECKOUT_TOOLS, ...Pay.ORDER_READ, 'payments.coupons.create'],
  'workflows.trigger.payment.ac5': [...LISTEN, ...Pay.SUBSCRIPTION_TOOLS, 'payments.subscriptions.cancel', 'payments.transactions.list'],
};

export default {
  'workflows.trigger.payment.ac5': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Payment problem', trigger(T.subscriptionFailed, {}));
    const { subscription: sub, contactId } = await Pay.subscription(h, expect, 'Bob');
    const bank = Pay.bankOf(h, contactId);
    try {
      bank.decline(1);
      await Pay.passPeriodEnd(h, expect, sub.id);
      await enrolled(h, expect, wf.id, contactId, "Bob enrolled once his renewal fails");
    } finally {
      bank.restore();
      await done(expect, rest(h, Pay.OWNER), P.SubscriptionCancel, { id: sub.id, at: 'now' }, "ending Bob's subscription").catch(() => undefined);
    }
  },

  'workflows.trigger.payment.ac1': async ({ h, expect }) => {
    const coaching = await Pay.product(h, expect, { name: `Coaching ${key('c')}`, monthly: null, oneTime: Pay.usd(200) });
    const wf = await listening(h, expect, 'Thank you', trigger(T.invoicePaid, { productId: coaching.id }));
    const a = await ada(h, expect);
    const invoice = await Pay.draft(h, expect, a.id, { lines: [{ priceId: Pay.oneTime(coaching).id, quantity: 1 }] });
    const sent = await Pay.send(h, expect, invoice.id);
    await Pay.payAsVisitor(h, expect, sent.invoice);
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her paid invoice');
    await handed(h, expect, e.id, [String(Pay.usd(200).amountMicros), coaching.id], "the payment's amount and product");
  },

  'workflows.trigger.payment.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Thank you', trigger(T.invoicePaid, {}));
  },

  'workflows.trigger.payment.ac3': async ({ h, expect }) => {
    await refusedTrigger(h, expect, 'Big orders', trigger(T.invoicePaid, {}, { filter: { field: 'amount', op: 'more_than', value: 'abc' } }), 'definition.triggers.0.filter');
  },

  'workflows.trigger.payment.ac4': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Thank you', trigger(T.invoicePaid, {}));
    const a = await ada(h, expect);
    const invoice = await Pay.draft(h, expect, a.id);
    const sent = await Pay.send(h, expect, invoice.id);
    const before = h.fakes.payments.sent.length;
    await Pay.payAsVisitor(h, expect, sent.invoice);
    const charge = Pay.newCharge(h, before);
    if (!charge || !sent.invoice.paymentAccountId) throw new Error('the payment left no charge on a Payment account');
    const event = { id: `evt_${key('dup')}`, type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, invoiceId: invoice.id } };
    await Pay.providerEvent(h, expect, sent.invoice.paymentAccountId, event);
    await Pay.providerEvent(h, expect, sent.invoice.paymentAccountId, event);
    await enrolled(h, expect, wf.id, a.id, 'Ada enrolled');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 1, 'Ada is enrolled once');
  },

  'workflows.trigger.payment.ac6': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Refund follow-up', trigger(T.refundMade, {}));
    const a = await ada(h, expect);
    const invoice = await Pay.draft(h, expect, a.id);
    const sent = await Pay.send(h, expect, invoice.id);
    const paid = await Pay.payAsVisitor(h, expect, sent.invoice);
    await done(expect, rest(h, KIM), P.RefundCreate, { paymentId: paid.payment.id }, "Kim refunds Ada's payment");
    await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the refund');
  },

  'workflows.trigger.payment.ac7': async ({ h, expect }) => {
    const code = 'SPRING10';
    const wf = await listening(h, expect, 'Coupon used', trigger(T.couponRedeemed, { code }));
    await done(expect, rest(h, Pay.OWNER), P.CouponCreate, { code, percentOffBps: 1000 }, 'adding the coupon SPRING10');
    const p = await Pay.product(h, expect, { monthly: null });
    const email = `ada-${key('c')}@example.com`;
    const bought = await Pay.buy(h, expect, [{ priceId: Pay.oneTime(p).id }], { email, couponCode: code });
    const contactId = (await Pay.orderAsStaff(h, expect, bought.order?.id)).contactId;
    if (!contactId) throw new Error('the order names no Contact');
    const e = await enrolled(h, expect, wf.id, contactId, 'Ada enrolled by the coupon');
    await handed(h, expect, e.id, [code], 'the coupon');
    expect.ok((await allEnrollments(h, expect, wf.id)).length >= 1, 'the workflow started');
  },
} satisfies Bindings;
