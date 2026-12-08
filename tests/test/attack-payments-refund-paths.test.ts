// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { CARD, accounts, code, complete, deliver, oneTime, ok, payAccount, readInvoice, rest, said, tokenOf, usd, visitor, type Invoice, type Money, type Payment } from './attack-payments.ts';
import { bootLifecycle, partialsNeverPassThePayment, payInvoice, person, plan, refundGoesBackWhereItWasTaken, sendInvoice, transactionsOf } from './attack-payments-lifecycle.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface RefundOut {
  refund: { id: string; status: string; amount: Money; paymentAccountId: string | null };
  payment: Payment;
}
const owner = () => rest(h);
const refundOf = (paymentId: string, dollars?: number, operationId?: string) =>
  owner().call('payments.refunds.create', { paymentId, ...(dollars === undefined ? {} : { amount: usd(dollars) }) }, operationId ? { operationId } : {});
const made = (since: number) => h.fakes.payments.refunds.slice(since).map((r) => r.amountMicros / 1e6);
const paymentNow = async (id: string) => ok<{ amount: Money; refunded: Money; status: string }>(await owner().call('payments.payments.get', { id }), 'reading the payment');

describe('partial refunds', () => {
  it('regression: three 90 USD refunds of a 150 USD payment asked at once: one is made, 90 USD goes back, the payment reads 90 USD refunded', async () => {
    await partialsNeverPassThePayment(h);
  });

  it('regression: 60 USD then 90 USD of a 150 USD payment leave nothing to refund, and the invoice reads refunded 150 USD', async () => {
    const tobias = await person(h, 'Tobias', 'Engström');
    const { payment, invoice } = await payInvoice(h, await sendInvoice(h, tobias, [['Gutter clearing', 150]]));
    const since = h.fakes.payments.refunds.length;
    ok(await refundOf(payment.id, 60), 'refunding 60');
    ok(await refundOf(payment.id, 90), 'refunding 90');
    const third = await refundOf(payment.id, 0.01);
    expect(code(third), said(third)).toBe('invalid_input');
    expect(made(since)).toEqual([60, 90]);
    const after = await readInvoice(h, invoice.id);
    expect({ refunded: after.amountRefunded.amountMicros, paid: after.amountPaid.amountMicros, status: after.status }).toEqual({ refunded: 150_000_000, paid: 150_000_000, status: 'refunded' });
  });

  it('a refund of a fraction of a cent, of nothing and of a negative amount is refused, naming the amount, and nothing reaches the provider', async () => {
    const sunniva = await person(h, 'Sunniva', 'Balogun');
    const { payment } = await payInvoice(h, await sendInvoice(h, sunniva, [['Piano tuning', 95]]));
    const since = h.fakes.payments.refunds.length;
    const outcomes = [
      await owner().call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: 5_000, currency: 'USD' } }),
      await owner().call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: 0, currency: 'USD' } }),
      await owner().call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: -1_000_000, currency: 'USD' } }),
      await owner().call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: 10_000_000, currency: 'EUR' } }),
    ];
    expect(outcomes.map(code), outcomes.map(said).join(' | ')).toEqual(['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input']);
    expect(made(since)).toEqual([]);
    expect((await paymentNow(payment.id)).refunded.amountMicros).toBe(0);
  });
});

describe('an invoice paid in two parts', () => {
  it('each part is refunded on its own payment only: 40 USD of the first 100 USD part, then all of the second 200 USD part, and the invoice reads paid 300, refunded 240, owing nothing more', async () => {
    const oluwaseun = await person(h, 'Oluwaseun', 'Marchetti');
    const invoice = await sendInvoice(h, oluwaseun, [['Bathroom tiling', 300]], { allowPartial: true });
    const first = await payInvoice(h, invoice, usd(100));
    const second = await payInvoice(h, invoice);
    expect(second.payment.amount.amountMicros).toBe(200_000_000);
    const since = h.fakes.payments.refunds.length;
    ok(await refundOf(first.payment.id, 40), 'refunding 40 of the first part');
    const tooMuch = await refundOf(first.payment.id, 100);
    expect(code(tooMuch), said(tooMuch)).toBe('invalid_input');
    ok(await refundOf(second.payment.id), 'refunding the second part');
    expect(h.fakes.payments.refunds.slice(since).map((r) => [r.chargeId, r.amountMicros / 1e6])).toEqual([
      [first.payment.providerPaymentId, 40],
      [second.payment.providerPaymentId, 200],
    ]);
    const after = await readInvoice(h, invoice.id);
    expect({ paid: after.amountPaid.amountMicros / 1e6, refunded: after.amountRefunded.amountMicros / 1e6, due: after.amountDue.amountMicros / 1e6, status: after.status }).toEqual({ paid: 300, refunded: 240, due: 0, status: 'partly-refunded' });
  });

  it('a refunded part does not make the invoice payable again on its page: the page takes no second 100 USD for work already paid and refunded', async () => {
    const leopold = await person(h, 'Leopold', 'Nakamura');
    const invoice = await sendInvoice(h, leopold, [['Fence repair', 100]]);
    const { payment } = await payInvoice(h, invoice);
    ok(await refundOf(payment.id), 'refunding it all');
    const before = h.fakes.payments.sent.length;
    const again = await visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD });
    expect({ again: code(again), charged: h.fakes.payments.sent.length - before }, said(again)).toEqual({ again: 'invalid_input', charged: 0 });
  });
});

describe('the Payment account that took the payment', () => {
  it('regression: a refund after the default became another provider goes back through the first account and provider, on the charge it was taken as', async () => {
    await refundGoesBackWhereItWasTaken(h);
  });

  it('a refund after the account that took the payment was disconnected still goes to the provider, or is refused: it never reads refunded with no money moved', async () => {
    const h2 = await bootLifecycle();
    try {
      const account = await payAccount(h2);
      const cordelia = await person(h2, 'Cordelia', 'Abernathy');
      const { payment, invoice } = await payInvoice(h2, await sendInvoice(h2, cordelia, [['Chimney sweep', 110]]));
      ok(await rest(h2).call('payments.accounts.disconnect', { id: account.id }), 'disconnecting the account');
      expect((await accounts(h2)).find((a) => a.id === account.id)?.status).toBe('disconnected');
      const since = h2.fakes.payments.refunds.length;
      const out = await rest(h2).call('payments.refunds.create', { paymentId: payment.id, amount: usd(110) });
      const atProvider = h2.fakes.payments.refunds.slice(since).map((r) => r.amountMicros / 1e6);
      const read = await readInvoice(h2, invoice.id);
      expect({ ok: out.ok, atProvider, refunded: read.amountRefunded.amountMicros / 1e6 }, said(out)).toEqual(out.ok ? { ok: true, atProvider: [110], refunded: 110 } : { ok: false, atProvider: [], refunded: 0 });
    } finally {
      await h2.close();
    }
  });
});

describe('a refund with no answer yet', () => {
  it('holds its amount off the payment: while a 70 USD refund of 100 USD is pending, 30 USD more is taken, 31 USD is refused, and the same operation again answers the pending refund, never a second', async () => {
    const anneliese = await person(h, 'Anneliese', 'Ferreira');
    const { payment } = await payInvoice(h, await sendInvoice(h, anneliese, [['Carpet cleaning', 100]]));
    const since = h.fakes.payments.refunds.length;
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    const operationId = `refund-${payment.id}`;
    const first = ok<RefundOut>(await refundOf(payment.id, 70, operationId), 'the refund whose answer is lost');
    expect(first.refund.status).toBe('pending');
    const again = ok<RefundOut>(await refundOf(payment.id, 70, operationId), 'the same operation again');
    expect(again.refund.id).toBe(first.refund.id);
    const tooMuch = await refundOf(payment.id, 31);
    expect(code(tooMuch), said(tooMuch)).toBe('invalid_input');
    ok(await refundOf(payment.id, 30), 'the 30 USD left');
    expect(made(since).sort()).toEqual([30, 70]);
    expect((await paymentNow(payment.id)).refunded.amountMicros).toBe(100_000_000);
  });

  it("a pending refund the provider then fails gives its amount back, and the payment and its invoice stop reading it as refunded", async () => {
    const bartholomew = await person(h, 'Bartholomew', 'Oyelaran');
    const { payment, invoice } = await payInvoice(h, await sendInvoice(h, bartholomew, [['Tree surgery', 220]]));
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    const first = ok<RefundOut>(await refundOf(payment.id, 220), 'the refund whose answer is lost');
    expect(first.refund.status).toBe('pending');
    const key = (await h.pools.admin.query<{ provider_key: string }>('SELECT provider_key FROM payments.refunds WHERE id = $1', [first.refund.id])).rows[0]?.provider_key;
    const took = (await accounts(h)).find((a) => a.id === payment.paymentAccountId);
    ok(await deliver(h, took?.id ?? '', { type: 'refund.failed', data: { paymentId: payment.providerPaymentId, idempotencyKey: key, amountMicros: 220_000_000, reason: 'The card issuer returned the refund.' } }, took?.provider), 'the refund.failed event');
    const after = await readInvoice(h, invoice.id);
    expect({ refunded: (await paymentNow(payment.id)).refunded.amountMicros, invoiceRefunded: after.amountRefunded.amountMicros, status: after.status }).toEqual({ refunded: 0, invoiceRefunded: 0, status: 'paid' });
    expect(code(await refundOf(payment.id, 220.01))).toBe('invalid_input');
  });
});

describe('payments no provider took', () => {
  it('a cash payment recorded by hand is refunded in the ledger only: nothing is asked of the provider, the invoice reads refunded, and the transactions list shows the refund with the method cash', async () => {
    const philomena = await person(h, 'Philomena', 'Stoltenberg');
    const invoice = await sendInvoice(h, philomena, [['Dog grooming', 65]]);
    const recorded = ok<{ invoice: Invoice; payment: Payment }>(await owner().call('payments.invoices.record-payment', { id: invoice.id, amount: usd(65), method: 'cash' }), 'recording cash');
    const since = h.fakes.payments.refunds.length;
    const out = ok<RefundOut>(await refundOf(recorded.payment.id, 25), 'refunding 25 of the cash');
    expect({ status: out.refund.status, atProvider: made(since) }).toEqual({ status: 'succeeded', atProvider: [] });
    const after = await readInvoice(h, invoice.id);
    expect({ refunded: after.amountRefunded.amountMicros / 1e6, status: after.status }).toEqual({ refunded: 25, status: 'partly-refunded' });
    const refunds = (await transactionsOf(h, philomena.id)).filter((t) => t.kind === 'refund');
    expect(refunds.map((t) => [t.amount.amountMicros / 1e6, t.method, t.status])).toEqual([[25, 'cash', 'succeeded']]);
  });
});

describe('an order', () => {
  it("refunded in two parts reads partly-refunded, then refunded, and its payment's refunds add up to what the card paid, tax and all", async () => {
    ok(await owner().call('payments.taxes.create', { label: 'State sales tax', rateBps: 825, region: { country: 'US' } }), 'adding a tax rate');
    const kettle = await plan(h, [{ amount: usd(33.33) }], 'Acme', 'Cast iron kettle');
    const started = ok<{ id: string; total: Money; tax: Money }>(
      await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(kettle).id, quantity: 3 }], customer: { email: 'wilhelmina.adeyemi@example.com', firstName: 'Wilhelmina', lastName: 'Adeyemi', address: { lines: ['410 Congress Avenue'], city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' } } }),
      'starting the checkout',
    );
    const courier = ok<{ id: string }>(await owner().call('payments.shipping.create', { label: 'Courier', countries: ['US'], kind: 'flat', amount: usd(6.5) }), 'adding a shipping rate');
    const paid = ok<{ order: { id: string; paymentIds: string[]; total: Money } }>(await complete(h, started.id, { shippingRateId: courier.id }), 'paying the checkout');
    const total = paid.order.total.amountMicros;
    expect({ wholeCents: total % 10_000 === 0, over: total > 114_000_000 }).toEqual({ wholeCents: true, over: true });
    const paymentId = paid.order.paymentIds[0] ?? '';
    const orderNow = async () => ok<{ orders: { id: string; status: string }[] }>(await owner().call('payments.orders.list', { limit: 200 }), 'listing orders').orders.find((o) => o.id === paid.order.id)?.status;
    ok(await refundOf(paymentId, 8.24), 'refunding 8.24');
    expect(await orderNow()).toBe('partly-refunded');
    ok(await refundOf(paymentId), 'refunding the rest');
    expect(await orderNow()).toBe('refunded');
    expect((await paymentNow(paymentId)).refunded.amountMicros).toBe(total);
  });
});
