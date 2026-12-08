// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { HARBOR_DIGITAL, signed } from '../_support/money.ts';
import { P, PAY_TOOLS, SUBSCRIPTION_TOOLS, newCharge, passPeriodEnd, paymentAccount, providerEvent, readInvoice, readSubscription, savedCard, sentInvoice, succeeded, tokenOf, visitor } from '../_support/payments.ts';
import { OWNER, usd } from '../_support/money.ts';
import { ada, call, done, poll, rest, ident } from '../_support/steps.ts';
import { scopedKey } from '../_support/platform.ts';

export const uses: BindingFile['uses'] = {
  'payments.event.receive.ac1': [...PAY_TOOLS, 'payments.transactions.list'],
  'payments.event.receive.ac2': [...PAY_TOOLS, 'payments.transactions.list'],
  'payments.event.receive.ac3': PAY_TOOLS,
  'payments.event.receive.ac4': [...PAY_TOOLS],
  'payments.event.receive.ac5': [...PAY_TOOLS, 'keys.create'],
  'payments.event.receive.ac6': [...PAY_TOOLS],
  'payments.event.receive.ac7': [...SUBSCRIPTION_TOOLS, 'payments.events.receive', 'payments.subscriptions.cancel', 'payments.transactions.list'],
};


async function adaPays(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect']) {
  const { invoice, contactId } = await sentInvoice(h, expect);
  const before = h.fakes.payments.sent.length;
  await done(expect, visitor(h), P.InvoicePay, { token: tokenOf(invoice.payUrl), card: P.FAKE_CARD }, 'Ada pays on the hosted page');
  const charge = newCharge(h, before);
  if (!charge) throw new Error('the fake provider captured no charge');
  if (!invoice.paymentAccountId) throw new Error('the invoice names no Payment account');
  return { invoice, contactId, charge, accountId: invoice.paymentAccountId };
}

export default {
  'payments.event.receive.ac5': async ({ h, expect }) => {
    const { invoice } = await sentInvoice(h, expect);
    if (!invoice.paymentAccountId) throw new Error('the invoice names no Payment account');
    const key = await scopedKey(h, expect, { payments: ['view', 'edit'] });
    const made = signed({ type: 'payment.succeeded', data: { paymentId: `pay_made_up_${invoice.id}`, amountMicros: invoice.total.amountMicros, currency: invoice.total.currency, invoiceId: invoice.id } }, 'not-the-provider-secret');
    const outcome = await key.driver.call(P.EventsReceive.name, { provider: P.FAKE_PROVIDER, paymentAccountId: invoice.paymentAccountId, payload: made.payload, signature: made.signature });
    expect.ok(!outcome.ok, `the App posting a made-up payment succeeded event over REST is refused: ${JSON.stringify(outcome)}`);
    expect.equal((await readInvoice(h, expect, invoice.id)).status, 'sent', 'the invoice stays sent');
  },
  'payments.event.receive.ac1': async ({ h, expect }) => {
    const { invoice, charge, accountId } = await adaPays(h, expect);
    await providerEvent(h, expect, accountId, { type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, invoiceId: invoice.id } });
    expect.equal((await readInvoice(h, expect, invoice.id)).status, 'paid', 'the invoice shows paid');
    const payments = (await done(expect, rest(h, 'Acme User'), P.TransactionList, { kind: 'payment', limit: 200 }, 'transactions')).transactions.filter((t) => t.invoiceId === invoice.id);
    expect.equal(payments.map((t) => [t.status, t.paymentAccountId]), [['succeeded', accountId]], 'one payment is linked to it on the Payment account named in the event');
  },
  'payments.event.receive.ac2': async ({ h, expect }) => {
    const { invoice, charge, accountId } = await adaPays(h, expect);
    const event = { id: `evt_${invoice.id}`, type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, invoiceId: invoice.id } };
    await providerEvent(h, expect, accountId, event);
    await h.engine?.settle();
    const emails = h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length;
    const again = await providerEvent(h, expect, accountId, event);
    expect.equal(again.applied, false, 'the same event again changes nothing');
    await h.engine?.settle();
    const payments = (await done(expect, rest(h, 'Acme User'), P.TransactionList, { kind: 'payment', limit: 200 }, 'transactions')).transactions.filter((t) => t.invoiceId === invoice.id);
    expect.equal(payments.length, 1, 'one payment');
    expect.equal(h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length, emails, 'no second receipt');
  },
  'payments.event.receive.ac3': async ({ h, expect }) => {
    const { invoice, charge, accountId } = await adaPays(h, expect);
    const half = Math.floor(charge.amountMicros / 2 / 10_000) * 10_000;
    await providerEvent(h, expect, accountId, { type: 'refund.succeeded', data: { refundId: `re_${invoice.id}`, paymentId: charge.id, amountMicros: half, currency: charge.currency } });
    await providerEvent(h, expect, accountId, { type: 'payment.succeeded', data: { paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, invoiceId: invoice.id } });
    const after = await readInvoice(h, expect, invoice.id);
    expect.equal([after.status, after.amountPaid.amountMicros, after.amountRefunded.amountMicros], ['partly-refunded', charge.amountMicros, half], 'the invoice ends paid in full and half refunded (partly refunded), as when the events arrive in order');
  },
  'payments.event.receive.ac4': async ({ h, expect }) => {
    const { invoice, charge, accountId } = await adaPays(h, expect);
    const before = await readInvoice(h, expect, invoice.id);
    const { payload, signature } = signed({ type: 'refund.succeeded', data: { refundId: `re_${invoice.id}`, paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency } }, 'not-the-secret');
    const outcome = await h.anonymous(HARBOR_DIGITAL).driver('rest').call(P.EventsReceive.name, { provider: P.FAKE_PROVIDER, paymentAccountId: accountId, payload, signature });
    expect.refused(outcome, 'unauthenticated', 'an event with a bad signature');
    const after = await readInvoice(h, expect, invoice.id);
    expect.equal([after.status, after.amountRefunded.amountMicros], [before.status, before.amountRefunded.amountMicros], 'nothing changes because of it');
  },
  'payments.event.receive.ac6': async ({ h, expect }) => {
    const { invoice, charge } = await adaPays(h, expect);
    const before = await readInvoice(h, expect, invoice.id);
    const birch = await paymentAccount(h, expect, 'Birch');
    const { payload, signature } = signed({ type: 'refund.succeeded', data: { refundId: 're_birch', paymentId: charge.id, amountMicros: charge.amountMicros, currency: charge.currency, invoiceId: invoice.id } });
    const outcome = await h.anonymous(HARBOR_DIGITAL).driver('rest').call(P.EventsReceive.name, { provider: P.FAKE_PROVIDER, paymentAccountId: birch.id, payload, signature });
    expect.ok(!outcome.ok || (outcome.data as { applied?: boolean }).applied === false, 'an event signed for Birch changes nothing');
    const after = await readInvoice(h, expect, invoice.id);
    expect.equal([after.status, after.amountRefunded.amountMicros], [before.status, before.amountRefunded.amountMicros], "Ada's invoice in Acme is unchanged");
  },
  'payments.event.receive.ac7': async ({ h, expect }) => {
    const account = await paymentAccount(h, expect);
    const week = { interval: 'week', every: 1 } as const;
    const p = await done(expect, rest(h, OWNER), P.ProductCreate, { name: `Weekly box ${ident(h, 'w')}`, prices: [{ amount: usd(15), recurring: week }] }, 'a weekly price');
    const price = p.prices[0];
    if (!price) throw new Error('the weekly product has no price');
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const started = await done(expect, rest(h, OWNER), P.SubscriptionCreate, { contactId: a.id, priceId: price.id, paymentMethodId: card.id }, "Ada's weekly subscription");
    const sub = started.subscription;
    try {
      const end = Date.parse(sub.currentPeriodEnd);
      const event = { id: `evt_renewed_${sub.id}`, type: 'subscription.renewed', data: { subscriptionId: sub.id } };
      await providerEvent(h, expect, account.id, event);
      const again = await providerEvent(h, expect, account.id, event);
      const moved = await readSubscription(h, expect, sub.id);
      expect.equal(Date.parse(moved.currentPeriodEnd) - end, 7 * 86_400_000, 'her period moves on one week');
      expect.equal(again.applied, false, 'once: the same event again changes nothing');
      const paid = (await succeeded(h, expect, a.id, sub.id)).length;
      await h.clock.advance(Math.max(end - h.clock.now(), 0) + 3_600_000);
      expect.equal((await succeeded(h, expect, a.id, sub.id)).length, paid, 'nothing comes due at the old end');
      await passPeriodEnd(h, expect, sub.id);
      await poll(async () => ((await succeeded(h, expect, a.id, sub.id)).length > paid ? true : null), "her next renewal, at the new period's end", 10_000);
    } finally {
      await call(rest(h, OWNER), P.SubscriptionCancel, { id: sub.id, at: 'now' });
    }
  },
} satisfies Bindings;
