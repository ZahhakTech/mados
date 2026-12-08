// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { rowCheck } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import {
  CARD,
  DEPOSIT,
  OWNER,
  type Checkout,
  type Invoice,
  type Money,
  type Payment,
  bootPayments,
  checkout,
  code,
  complete,
  connect,
  contact,
  couponLimitHolds,
  deliver,
  deliverRaw,
  monthly,
  ok,
  oneTime,
  otherSubAccountsMoneyIsMissing,
  paidInvoice,
  payAccount,
  payOnPage,
  platformEvent,
  product,
  readInvoice,
  renewalAppliesOnce,
  rest,
  said,
  sentInvoice,
  signed,
  tokenOf,
  topUp,
  usd,
  visitor,
  visitorPaysOnlyItsOwnInvoice,
  wallet,
} from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPayments();
});
afterAll(async () => {
  await h.close();
});

const jpy = (yen: number): Money => ({ amountMicros: yen * 1_000_000, currency: 'JPY' });

async function giftBalance(codeName: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ b: string }>('SELECT balance_micros::text AS b FROM payments.gift_cards WHERE code = $1', [codeName]);
  return Number(rows[0]?.b ?? Number.NaN);
}

function refundsAtProvider(chargeId: string | null): number {
  return h.fakes.payments.refunds.filter((r) => r.chargeId === chargeId).reduce((sum, r) => sum + r.amountMicros, 0);
}

async function entryOf(action: string, objectId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, objectId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry for ${objectId}`);
  return id;
}

describe('Refunds', () => {
  it('never go past what was paid: too much, a refund of a refund, a fully refunded payment, another currency', async () => {
    const { payment } = await paidInvoice(h, { amount: usd(80) });
    const owner = rest(h);
    const before = h.fakes.payments.refunds.length;
    expect(code(await owner.call('payments.refunds.create', { paymentId: payment.id, amount: usd(80.01) }))).toBe('invalid_input');
    expect(code(await owner.call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: 80_000_000, currency: 'EUR' } }))).toBe('invalid_input');
    expect(code(await owner.call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: 1, currency: 'USD' } }))).toBe('invalid_input');
    expect(code(await owner.call('payments.refunds.create', { paymentId: payment.id, amount: usd(-5) }))).toBe('invalid_input');
    const first = ok<{ refund: { id: string } }>(await owner.call('payments.refunds.create', { paymentId: payment.id }), 'refunding everything');
    expect(code(await owner.call('payments.refunds.create', { paymentId: first.refund.id }))).toBe('not_found');
    expect(code(await owner.call('payments.refunds.create', { paymentId: payment.id }))).toBe('invalid_input');
    expect(h.fakes.payments.refunds.length - before).toBe(1);
    expect(refundsAtProvider(payment.providerPaymentId)).toBe(80_000_000);
  });

  it('racing on one payment never refund more than it took, at the provider or in the ledger', async () => {
    const { payment, invoice } = await paidInvoice(h, { amount: usd(100) });
    const results = await Promise.all([0, 1, 2, 3].map(() => rest(h).call('payments.refunds.create', { paymentId: payment.id, amount: usd(40) })));
    const done = results.filter((r) => r.ok).length;
    expect(done, results.map(said).join(' | ')).toBe(2);
    expect(refundsAtProvider(payment.providerPaymentId)).toBe(80_000_000);
    const after = await readInvoice(h, invoice.id);
    expect(after.amountRefunded.amountMicros).toBe(80_000_000);
    const [full, rest_] = await Promise.all([rest(h).call('payments.refunds.create', { paymentId: payment.id }), rest(h).call('payments.refunds.create', { paymentId: payment.id })]);
    expect([full, rest_].filter((r) => r.ok).length).toBe(1);
    expect(refundsAtProvider(payment.providerPaymentId)).toBe(100_000_000);
  });

  it('regression: refunding a payment made with a gift card records a refund and puts nothing back on the card', async () => {
    await payAccount(h);
    const gift = ok<{ code: string }>(await rest(h).call('payments.gift-cards.issue', { amount: usd(50) }), 'issuing a gift card');
    const p = await product(h, { oneTime: usd(30) });
    const c = await checkout(h, [{ priceId: oneTime(p).id }]);
    const paid = ok<{ payment: Payment | null }>(await visitor(h).call('payments.checkouts.complete', { id: c.id, giftCardCode: gift.code }), 'paying with the gift card');
    expect(paid.payment?.method).toBe('gift-card');
    expect(await giftBalance(gift.code)).toBe(20_000_000);
    const refunded = await rest(h).call('payments.refunds.create', { paymentId: paid.payment?.id });
    expect(refunded.ok ? await giftBalance(gift.code) : 50_000_000, said(refunded)).toBe(50_000_000);
  });
});

describe('Invoices', () => {
  it('paid by two visitors at once are charged once', async () => {
    const { invoice } = await sentInvoice(h);
    const before = h.fakes.payments.sent.length;
    const results = await Promise.all([payOnPage(h, invoice), payOnPage(h, invoice), payOnPage(h, invoice)]);
    expect(results.filter((r) => r.ok).length, results.map(said).join(' | ')).toBe(1);
    expect(h.fakes.payments.sent.length - before).toBe(1);
    const after = await readInvoice(h, invoice.id);
    expect([after.status, after.amountPaid.amountMicros]).toEqual(['paid', 100_000_000 + DEPOSIT]);
  });

  it('paid again with the same operation id after a lost reply are charged once', async () => {
    const { invoice } = await sentInvoice(h);
    const before = h.fakes.payments.sent.length;
    const operationId = randomUUID();
    const input = { token: tokenOf(invoice.payUrl), card: CARD };
    const first = await visitor(h).call('payments.invoices.pay', input, { operationId, loseFirstReply: true });
    const again = await visitor(h).call('payments.invoices.pay', input, { operationId });
    expect(again.ok, `${said(first)} then ${said(again)}`).toBe(true);
    expect(h.fakes.payments.sent.length - before).toBe(1);
  });

  it('paid in parts at once never take more than is due', async () => {
    const { invoice } = await sentInvoice(h, { allowPartial: true });
    const before = h.fakes.payments.sent.length;
    const results = await Promise.all([0, 1, 2].map(() => payOnPage(h, invoice, { amount: usd(40) })));
    expect(results.filter((r) => r.ok).length, results.map(said).join(' | ')).toBe(2);
    const charged = h.fakes.payments.sent.slice(before).reduce((sum, c) => sum + c.amountMicros, 0);
    const after = await readInvoice(h, invoice.id);
    expect([charged, after.amountPaid.amountMicros, after.amountDue.amountMicros]).toEqual([80_000_000, 80_000_000 + DEPOSIT, 20_000_000]);
    expect(code(await payOnPage(h, invoice, { amount: usd(20.01) }))).toBe('invalid_input');
  });

  it("of another Sub-account are missing to its staff, whatever they try", async () => {
    await otherSubAccountsMoneyIsMissing(h);
  });

  it('a visitor holding one page token pays only that invoice', async () => {
    await visitorPaysOnlyItsOwnInvoice(h);
  });

  it('a visitor reaches no staff tool: no refund, no ledger, no reading an invoice by id', async () => {
    const { invoice, payment } = await paidInvoice(h);
    const v = visitor(h);
    for (const [tool, input] of [
      ['payments.refunds.create', { paymentId: payment.id }],
      ['payments.transactions.list', {}],
      ['payments.invoices.pdf', { id: invoice.id }],
      ['payments.invoices.void', { id: invoice.id }],
      ['payments.gift-cards.issue', { amount: usd(10) }],
    ] as const) {
      expect(code(await v.call(tool, input)), tool).toBe('unauthenticated');
    }
    const card = await v.call('payments.invoices.pay', { id: invoice.id, paymentMethodId: randomUUID() });
    expect(code(card)).not.toBe('ok');
  });

  it('take distinct numbers when drafted at once, and an undone draft never lets a number be used twice', async () => {
    await payAccount(h);
    const c = await contact(h);
    const draft = () => rest(h).call('payments.invoices.create', { contactId: c.id, lines: [{ description: 'Line', unitAmount: usd(10), quantity: 1 }] });
    const made = (await Promise.all([0, 1, 2, 3, 4].map(draft))).map((r) => ok<Invoice>(r, 'drafting'));
    const numbers = made.map((i) => Number(i.number.replace(/\D/g, ''))).sort((a, b) => a - b);
    expect(new Set(numbers).size).toBe(5);
    expect((numbers.at(-1) ?? 0) - (numbers[0] ?? 0)).toBe(4);
    const newest = made.find((i) => Number(i.number.replace(/\D/g, '')) === numbers.at(-1));
    const middle = made.find((i) => Number(i.number.replace(/\D/g, '')) === numbers[2]);
    if (!newest || !middle) throw new Error('no drafts');
    ok(await rest(h).call('activity-log.undo', { entryId: await entryOf('payments.invoices.create', newest.id) }), 'undoing the newest draft');
    ok(await rest(h).call('activity-log.undo', { entryId: await entryOf('payments.invoices.create', middle.id) }), 'undoing a draft in the middle');
    const again = await Promise.all([0, 1].map(draft));
    again.forEach((r) => ok(r, 'drafting again'));
    const { rows } = await h.pools.admin.query<{ number: string; n: number }>(
      `SELECT number, count(*)::int AS n FROM payments.invoices WHERE sub_account_id = $1 AND deleted_at IS NULL GROUP BY number HAVING count(*) > 1`,
      [h.world.subAccount('Acme').id],
    );
    expect(rows).toEqual([]);
  });

  it('regression: a line whose total passes the largest safe integer of millionths is not refused as invalid input', async () => {
    await payAccount(h);
    const c = await contact(h);
    const outcome = await rest(h).call('payments.invoices.create', { contactId: c.id, lines: [{ description: 'Huge', unitAmount: usd(5_000_000_000), quantity: 2 }] });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
  });

  it('regression: a custom Role with send in Payments but no Conversations rights cannot send an invoice by email (payments.invoices.send calls conversations.send undeclared)', async () => {
    await payAccount(h);
    ok(await topUp(h, usd(10), randomUUID()), 'topping up the Wallet, so the Owner can send the same invoice');
    const c = await contact(h);
    const draft = ok<Invoice>(await rest(h).call('payments.invoices.create', { contactId: c.id, lines: [{ description: 'Work', unitAmount: usd(100), quantity: 1 }] }), 'drafting an invoice');
    const owner = await h.tenant(OWNER, null);
    const clerk = await h.roles.create(owner, { name: `Billing clerk ${randomUUID().slice(0, 6)}`, rights: { payments: ['view', 'edit', 'send'], contacts: ['view'] } });
    await h.roles.assign(owner, h.world.user('Kim').id, { roleId: clerk.id ?? '' });
    try {
      const sent = await rest(h, 'Kim').call('payments.invoices.send', { ids: [draft.id], channels: ['email'] });
      expect(code(sent), said(sent)).toBe('ok');
      expect((await readInvoice(h, draft.id)).status).not.toBe('draft');
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
  });
});

describe('Checkouts', () => {
  it('completed several times at once charge once and make one order', async () => {
    await payAccount(h);
    const p = await product(h);
    const c = await checkout(h, [{ priceId: oneTime(p).id }]);
    const before = h.fakes.payments.sent.length;
    const results = await Promise.all([complete(h, c.id), complete(h, c.id), complete(h, c.id)]);
    expect(results.filter((r) => r.ok).length, results.map(said).join(' | ')).toBe(1);
    expect(h.fakes.payments.sent.length - before).toBe(1);
    const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM payments.orders WHERE checkout_id = $1', [c.id]);
    expect(rows[0]?.n).toBe(1);
  });

  it('a coupon limited to one use goes on one of two orders paid at once', async () => {
    await couponLimitHolds(h);
  });

  it('one gift card paying two orders at once never goes below zero, and the card pays the rest', async () => {
    await payAccount(h);
    const gift = ok<{ code: string }>(await rest(h).call('payments.gift-cards.issue', { amount: usd(50) }), 'issuing a gift card');
    const p = await product(h, { oneTime: usd(30) });
    const a = await checkout(h, [{ priceId: oneTime(p).id }]);
    const b = await checkout(h, [{ priceId: oneTime(p).id }]);
    const before = h.fakes.payments.sent.length;
    const results = await Promise.all([complete(h, a.id, { giftCardCode: gift.code }), complete(h, b.id, { giftCardCode: gift.code })]);
    expect(results.every((r) => r.ok), results.map(said).join(' | ')).toBe(true);
    expect(await giftBalance(gift.code)).toBe(0);
    const charged = h.fakes.payments.sent.slice(before).reduce((sum, c) => sum + c.amountMicros, 0);
    expect(charged).toBe(10_000_000);
    const gift2 = ok<{ code: string }>(await rest(h).call('payments.gift-cards.issue', { amount: usd(10) }), 'issuing another');
    const c = await checkout(h, [{ priceId: oneTime(p).id }]);
    expect(code(await visitor(h).call('payments.checkouts.complete', { id: c.id, giftCardCode: gift2.code }))).toBe('invalid_input');
    expect(await giftBalance(gift2.code)).toBe(10_000_000);
  });

  it('add up with a tax, a percentage coupon and shipping together, in whole cents, tax on the discounted price', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(33.33) });
    ok(await rest(h).call('payments.taxes.create', { label: `VAT ${randomUUID().slice(0, 4)}`, rateBps: 2000, productIds: [p.id] }), 'adding the tax rate');
    const codeName = `TENOFF${randomUUID().slice(0, 6).toUpperCase()}`;
    ok(await rest(h).call('payments.coupons.create', { code: codeName, percentOffBps: 1000 }), 'adding the coupon');
    const rate = ok<{ id: string }>(await rest(h).call('payments.shipping.create', { label: `UK post ${randomUUID().slice(0, 4)}`, countries: ['GB'], kind: 'flat', amount: usd(5) }), 'adding the rate');
    const address = { lines: ['1 High Street'], city: 'London', region: null, postalCode: 'N1 1AA', country: 'GB' };
    const c = await checkout(h, [{ priceId: oneTime(p).id, quantity: 3 }], { couponCode: codeName, customer: { email: `uk-${randomUUID()}@example.com`, address } });
    const before = h.fakes.payments.sent.length;
    const paid = ok<{ order: { subtotal?: Money; discount: Money; shipping: Money | null; tax: Money; total: Money } }>(await complete(h, c.id, { shippingRateId: rate.id }), 'paying');
    const { discount, shipping, tax, total } = paid.order;
    const charged = h.fakes.payments.sent.slice(before).map((x) => x.amountMicros);
    const subtotal = 99_990_000;
    for (const m of [discount, tax, total, shipping ?? usd(0)]) expect(m.amountMicros % 10_000).toBe(0);
    expect(discount.amountMicros).toBe(10_000_000);
    expect(shipping?.amountMicros).toBe(5_000_000);
    expect(tax.amountMicros).toBe(18_000_000);
    expect(total.amountMicros).toBe(subtotal - discount.amountMicros + 5_000_000 + tax.amountMicros);
    expect(charged).toEqual([total.amountMicros]);
  });

  it('gift cards redeemed at the counter at once never go below zero', async () => {
    const gift = ok<{ code: string }>(await rest(h).call('payments.gift-cards.issue', { amount: usd(25) }), 'issuing a gift card');
    const results = await Promise.all([0, 1, 2, 3].map(() => rest(h).call('payments.gift-cards.redeem', { code: gift.code, amount: usd(10) })));
    expect(results.filter((r) => r.ok).length).toBe(2);
    expect(await giftBalance(gift.code)).toBe(5_000_000);
  });

  it("a price id is a token for its own Sub-account only, and charges nothing by itself", async () => {
    await payAccount(h);
    await payAccount(h, 'Birch');
    const acme = await product(h);
    const birch = await product(h, { subAccount: 'Birch' });
    const before = h.fakes.payments.sent.length;
    const mixed = await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(acme).id }, { priceId: oneTime(birch).id }] });
    expect(code(mixed)).toBe('not_found');
    const named = await visitor(h, 'Birch').call('payments.checkouts.create', { items: [{ priceId: oneTime(acme).id }, { priceId: oneTime(birch).id }] });
    expect(code(named)).toBe('not_found');
    const c = await checkout(h, [{ priceId: oneTime(acme).id }]);
    expect(c.total.amountMicros).toBe(49_000_000);
    expect(h.fakes.payments.sent.length).toBe(before);
  });

  it("regression: a coupon's per-customer limit is never enforced: one buyer uses a once-per-customer code twice", async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(40) });
    const codeName = `PERONE${randomUUID().slice(0, 6).toUpperCase()}`;
    ok(await rest(h).call('payments.coupons.create', { code: codeName, percentOffBps: 5000, perCustomer: 1 }), 'adding the coupon');
    const email = `repeat-${randomUUID()}@example.com`;
    const buy = async () => {
      const made = await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(p).id }], customer: { email }, couponCode: codeName });
      if (!made.ok) return made;
      return complete(h, (made.data as Checkout).id);
    };
    const first = ok<{ order: { discount: Money } }>(await buy(), 'the first use');
    expect(first.order.discount.amountMicros).toBe(20_000_000);
    const second = await buy();
    const discount = second.ok ? (second.data as { order: { discount: Money } }).order.discount.amountMicros : 0;
    expect(discount, said(second)).toBe(0);
  });

  it("regression: an amount-off coupon in US dollars is taken off a yen order as if it were yen, leaving half a yen to charge", async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: jpy(1000) });
    const codeName = `HALFUSD${randomUUID().slice(0, 6).toUpperCase()}`;
    ok(await rest(h).call('payments.coupons.create', { code: codeName, amountOff: usd(0.5) }), 'adding the coupon');
    const c = await checkout(h, [{ priceId: oneTime(p).id }], { couponCode: codeName });
    const before = h.fakes.payments.sent.length;
    const paid = await complete(h, c.id);
    const charged = h.fakes.payments.sent.slice(before).map((x) => x.amountMicros);
    expect([c.total.amountMicros % 1_000_000, ...charged.map((m) => m % 1_000_000)], `${JSON.stringify(c.total)} ${said(paid)}`).toEqual([0, ...charged.map(() => 0)]);
    expect(c.discount.amountMicros, 'a dollar coupon takes no yen off').toBe(0);
  });

  it('regression: a shipping rate in US dollars is added to a yen order as if it were yen, and the card is charged a fraction of a yen', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: jpy(1500) });
    const rate = ok<{ id: string }>(await rest(h).call('payments.shipping.create', { label: `Dollar post ${randomUUID().slice(0, 4)}`, countries: ['JP'], kind: 'flat', amount: usd(4.99) }), 'adding the rate');
    const address = { lines: ['1-1 Chiyoda'], city: 'Tokyo', region: null, postalCode: '100-0001', country: 'JP' };
    const c = await checkout(h, [{ priceId: oneTime(p).id }], { customer: { email: `jp-${randomUUID()}@example.com`, address } });
    const before = h.fakes.payments.sent.length;
    const paid = await complete(h, c.id, { shippingRateId: rate.id });
    const charged = h.fakes.payments.sent.slice(before).map((x) => x.amountMicros);
    expect(paid.ok ? charged.every((m) => m % 1_000_000 === 0) : true, `${said(paid)} charged ${JSON.stringify(charged)}`).toBe(true);
    expect(paid.ok ? charged : [], 'the yen order is charged in whole yen, never 1500 yen plus 4.99 of something').not.toEqual([1_504_990_000]);
  });

  it('regression: a total that rose after the payer saw it is charged without asking them to confirm it', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(49) });
    const c = await checkout(h, [{ priceId: oneTime(p).id }]);
    expect(c.total.amountMicros).toBe(49_000_000);
    ok(await rest(h).call('payments.products.update', { id: p.id, prices: [{ id: oneTime(p).id, amount: usd(99) }] }), 'raising the price');
    const before = h.fakes.payments.sent.length;
    const paid = await complete(h, c.id);
    expect(code(paid), said(paid)).toBe('invalid_input');
    expect(h.fakes.payments.sent.length - before).toBe(0);
  });

  it('regression: a once-per-customer coupon is used again after a recovered checkout', async () => {
    await payAccount(h);
    const p = await product(h, { oneTime: usd(40) });
    const codeName = `ONCE${randomUUID().slice(0, 6).toUpperCase()}`;
    ok(await rest(h).call('payments.coupons.create', { code: codeName, percentOffBps: 5000, perCustomer: 1 }), 'a coupon once per customer');
    const customer = { email: `again-${randomUUID()}@example.com` };
    const first = ok<Checkout>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(p).id }], customer, couponCode: codeName }), 'her first checkout with it');
    await h.pools.admin.query("UPDATE payments.checkouts SET status = 'abandoned' WHERE id = $1", [first.id]);
    ok(await complete(h, first.id), 'paying the abandoned checkout');
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.checkouts WHERE id = $1', [first.id]);
    const second = await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(p).id }], customer, couponCode: codeName });
    expect({ first: rows[0]?.status, second: code(second) }, said(second)).toEqual({ first: 'recovered', second: 'invalid_input' });
  });
});

describe('Subscriptions', () => {
  it('regression: a subscription starts with a coupon code that does not exist', async () => {
    await payAccount(h);
    const c = await contact(h);
    const card = ok<{ id: string }>(await rest(h).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree to future charges.' }), 'saving a card');
    const p = await product(h, { monthly: usd(19) });
    const outcome = await rest(h).call('payments.subscriptions.create', { contactId: c.id, priceId: monthly(p).id, paymentMethodId: card.id, couponCode: 'NO-SUCH-CODE' });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
  });

  it('a renewal event delivered three times moves the period on once', async () => {
    await renewalAppliesOnce(h);
  });
});

describe('Provider events', () => {
  it('replayed, or forged with a bad signature, change nothing', async () => {
    const { invoice } = await sentInvoice(h);
    const before = h.fakes.payments.sent.length;
    const paid = ok<{ payment: Payment }>(await payOnPage(h, invoice), 'paying');
    const charge = h.fakes.payments.sent[before];
    const accountId = invoice.paymentAccountId ?? '';
    const event = signed({ type: 'refund.succeeded', data: { refundId: `re_${randomUUID()}`, paymentId: charge?.id, amountMicros: 30_000_000, currency: 'USD' } });
    ok(await deliverRaw(h, accountId, event.payload, event.signature), 'the refund event');
    const again = await deliverRaw(h, accountId, event.payload, event.signature);
    expect(again.ok && (again.data as { applied: boolean }).applied).toBe(false);
    const forged = signed({ type: 'refund.succeeded', data: { refundId: `re_${randomUUID()}`, paymentId: charge?.id, amountMicros: 70_000_000, currency: 'USD' } }, 'not-the-secret');
    expect(code(await deliverRaw(h, accountId, forged.payload, forged.signature))).toBe('unauthenticated');
    const after = await readInvoice(h, invoice.id);
    expect(after.amountRefunded.amountMicros).toBe(30_000_000);
    expect(paid.payment.status).toBe('succeeded');
  });

  it("naming another Sub-account's Payment account touch nothing of Acme's", async () => {
    const { invoice } = await sentInvoice(h);
    const before = h.fakes.payments.sent.length;
    ok(await payOnPage(h, invoice), 'paying');
    const charge = h.fakes.payments.sent[before];
    const birch = await payAccount(h, 'Birch');
    for (const type of ['refund.succeeded', 'payment.failed', 'dispute.created']) {
      await deliver(h, birch.id, { type, data: { refundId: `re_${randomUUID()}`, paymentId: charge?.id, amountMicros: charge?.amountMicros, currency: 'USD', invoiceId: invoice.id } });
    }
    const after = await readInvoice(h, invoice.id);
    expect([after.status, after.amountRefunded.amountMicros]).toEqual(['paid', 0]);
  });

  it("regression: one Payment account's signed onboarding event, posted again naming another Account's Payment account, makes that account ready", async () => {
    const acme = await payAccount(h);
    const juniper = await connect(h, { subAccount: 'Juniper', who: 'Owner of Juniper', ready: false });
    expect(juniper.canTakePayments).toBe(false);
    const event = signed({ type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } });
    ok(await deliverRaw(h, acme.id, event.payload, event.signature), "Acme's own event");
    await deliverRaw(h, juniper.id, event.payload, event.signature);
    const list = ok<{ accounts: { id: string; canTakePayments: boolean }[] }>(await rest(h, 'Owner of Juniper', 'Juniper').call('payments.accounts.list', {}), 'listing');
    expect(list.accounts.find((a) => a.id === juniper.id)?.canTakePayments).toBe(false);
  });
});

describe('Account-to-Account sales', () => {
  const KESTREL = 'Owner of Kestrel';
  const harbor = () => rest(h, OWNER, null);
  const usd = (dollars: number): Money => ({ amountMicros: dollars * 1_000_000, currency: 'USD' });
  let seller: { accountId: string; paymentAccountId: string } | null = null;

  async function juniperSells(): Promise<{ accountId: string; paymentAccountId: string }> {
    if (seller) return seller;
    const { account } = ok<{ account: { id: string } }>(await rest(h, KESTREL, null).call('payments.accounts.connect', { provider: 'fake' }), "connecting Kestrel's Payment account");
    ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'the ready event');
    seller = { accountId: h.world.account('Kestrel').id, paymentAccountId: account.id };
    return seller;
  }
  const charge = (input: Record<string, unknown>) => harbor().call('payments.account-sales.charge', input);
  const sale = (sellerAccountId: string, extra: Record<string, unknown> = {}) => ({
    sellerAccountId,
    amount: usd(1),
    card: CARD,
    description: 'Anything',
    reference: `attack-${randomUUID()}`,
    ...extra,
  });

  it('regression: payments.account-sales.charge charges a card through any Account that takes payments, with no sale of theirs behind it, at any amount the caller names', async () => {
    const kestrel = await juniperSells();
    const before = h.fakes.payments.sent.length;
    const out = await charge(sale(kestrel.accountId, { amount: usd(7) }));
    expect({ answer: code(out), charges: h.fakes.payments.sent.length - before }, said(out)).toEqual({ answer: 'not_found', charges: 0 });
  });

  it("regression: payments.account-sales.charge answers the buyer the seller's own Payment account id", async () => {
    const kestrel = await juniperSells();
    const out = await charge(sale(kestrel.accountId));
    expect(JSON.stringify(out)).not.toContain(kestrel.paymentAccountId);
  });

  it('regression: snapshots.purchase sent again with the same operation id does not answer the first purchase, or charges the card again', async () => {
    await juniperSells();
    const kestrel = rest(h, KESTREL, null);
    const snap = ok<{ id: string }>(
      await kestrel.call('snapshots.create', { name: `Starter ${randomUUID().slice(0, 8)}`, fromSubAccountId: h.world.subAccount('Kestrel').id, items: [{ kind: 'pipeline', all: true }] }),
      "Kestrel's Snapshot",
    );
    const link = ok<{ token: string }>(await kestrel.call('snapshots.share-links.create', { id: snap.id, price: usd(5) }), 'selling it by link');
    const operationId = randomUUID();
    const before = h.fakes.payments.sent.length;
    const first = ok<{ paymentId: string | null; snapshot: { id: string } | null }>(
      await harbor().call('snapshots.purchase', { token: link.token, card: CARD }, { operationId }),
      'Harbor buys it',
    );
    const again = await harbor().call('snapshots.purchase', { token: link.token, card: CARD }, { operationId });
    const answer = again.ok ? (again.data as { paymentId: string | null; snapshot: { id: string } | null }) : null;
    expect(
      { answer: answer ? { paymentId: answer.paymentId, snapshot: answer.snapshot?.id } : code(again), charges: h.fakes.payments.sent.length - before },
      said(again),
    ).toEqual({ answer: { paymentId: first.paymentId, snapshot: first.snapshot?.id }, charges: 1 });
  });

  async function snapshotForSale(seller: string, subAccount: string): Promise<string> {
    const d = rest(h, seller, null);
    const snap = ok<{ id: string }>(
      await d.call('snapshots.create', { name: `Starter ${randomUUID().slice(0, 8)}`, fromSubAccountId: h.world.subAccount(subAccount).id, items: [{ kind: 'pipeline', all: true }] }),
      `${seller}'s Snapshot`,
    );
    return ok<{ token: string }>(await d.call('snapshots.share-links.create', { id: snap.id, price: usd(5) }), 'selling it by link').token;
  }

  it('refuses a negative amount, a sale to itself and a seller with no ready Payment account, charging nothing', async () => {
    const kestrel = await juniperSells();
    const before = h.fakes.payments.sent.length;
    expect(code(await charge(sale(kestrel.accountId, { amount: { amountMicros: -1_000_000, currency: 'USD' } })))).toBe('invalid_input');
    const { account } = ok<{ account: { id: string } }>(await harbor().call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Account-level Payment account");
    ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }), 'the ready event');
    const own = await snapshotForSale(OWNER, 'Acme');
    expect(code(await harbor().call('snapshots.purchase', { token: own, card: CARD })), 'Harbor buying its own Snapshot').toBe('invalid_input');
    ok(await harbor().call('payments.accounts.disconnect', { id: account.id }), "disconnecting Harbor's Payment account");
    const unpaid = await rest(h, KESTREL, null).call('snapshots.purchase', { token: own, card: CARD });
    expect(code(unpaid), `Kestrel buying from Harbor, which has no ready Account-level Payment account: ${said(unpaid)}`).toBe('invalid_input');
    expect(h.fakes.payments.sent.length - before).toBe(0);
  });

  it('is refused from a Sub-account session', async () => {
    const kestrel = await juniperSells();
    expect(code(await rest(h, OWNER, 'Acme').call('payments.account-sales.charge', sale(kestrel.accountId)))).not.toBe('ok');
  });
});

describe('Spending caps', () => {
  it("a reached daily or monthly cap answers as that cap, naming it, not as an empty Wallet, even with the slice empty", async () => {
    const acme = h.world.subAccount('Acme').id;
    const account = rest(h, OWNER, null);
    const lookup = async () => rest(h).call('phone-lookups.run', { contactId: (await contact(h)).id, phone: '+12025550143' });
    const zero = { amountMicros: 0, currency: 'USD' };
    try {
      ok(await account.call('wallet.caps.update', { subAccountId: acme, daily: zero, monthly: null }), "Acme's daily cap of nothing");
      const daily = await lookup();
      expect(code(daily), said(daily)).toBe('quota_exceeded');
      expect(said(daily)).toMatch(/daily spending cap/);
      expect(said(daily)).not.toMatch(/Wallet is empty/);
      ok(await account.call('wallet.caps.update', { subAccountId: acme, daily: null, monthly: zero }), "Acme's monthly cap of nothing");
      const monthly = await lookup();
      expect(code(monthly), said(monthly)).toBe('quota_exceeded');
      expect(said(monthly)).toMatch(/monthly spending cap/);
      expect(said(monthly)).not.toMatch(/Wallet is empty/);
    } finally {
      ok(await account.call('wallet.caps.update', { subAccountId: acme, daily: null, monthly: null }), "Acme's caps taken off");
    }
  });
});

describe('The Wallet', () => {
  it('a dispute of a top-up applies once: replayed, sent again under another event id, won twice', async () => {
    const start = (await wallet(h)).balance.amountMicros;
    const top = ok<{ topUp: { paymentId: string } }>(await topUp(h, usd(100), randomUUID()), 'topping up');
    expect((await wallet(h)).balance.amountMicros - start).toBe(100_000_000);
    const created = { type: 'dispute.created', data: { paymentId: top.topUp.paymentId, amountMicros: 100_000_000, feeMicros: 15_000_000, currency: 'USD' } };
    const withAccount = (e: { type: string; data: Record<string, unknown> }, id?: string) => ({ ...(id ? { id } : {}), ...e });
    const evt = `evt_${randomUUID()}`;
    ok(await platformEvent(h, withAccount(created, evt)), 'the dispute');
    expect((await wallet(h)).balance.amountMicros - start).toBe(0);
    await platformEvent(h, withAccount(created, evt));
    await platformEvent(h, withAccount(created));
    expect((await wallet(h)).balance.amountMicros - start, 'a second dispute event of one payment takes nothing more').toBe(0);
    const won = { type: 'dispute.won', data: { paymentId: top.topUp.paymentId, amountMicros: 100_000_000, currency: 'USD' } };
    ok(await platformEvent(h, withAccount(won)), 'the dispute won');
    await platformEvent(h, withAccount(won));
    expect((await wallet(h)).balance.amountMicros - start, 'winning twice gives back only what was taken').toBe(100_000_000);
  });

  it('a dispute won of a top-up never disputed, or naming a top-up through a client Payment account, gives and takes nothing', async () => {
    const top = ok<{ topUp: { paymentId: string } }>(await topUp(h, usd(5), randomUUID()), 'topping up');
    const start = (await wallet(h)).balance.amountMicros;
    await platformEvent(h, { type: 'dispute.won', data: { paymentId: top.topUp.paymentId, amountMicros: 5_000_000, currency: 'USD' } });
    expect((await wallet(h)).balance.amountMicros).toBe(start);
    const acme = await payAccount(h);
    await deliver(h, acme.id, { type: 'dispute.created', data: { paymentId: top.topUp.paymentId, amountMicros: 5_000_000, currency: 'USD' } });
    expect((await wallet(h)).balance.amountMicros).toBe(start);
    const juniperTop = ok<{ topUp: { paymentId: string } }>(await rest(h, 'Owner of Juniper', null).call('wallet.topups.create', { amount: usd(5) }, { operationId: randomUUID() }), "Juniper's top-up");
    await platformEvent(h, { type: 'dispute.created', data: { paymentId: juniperTop.topUp.paymentId, amountMicros: 5_000_000, currency: 'USD' } });
    expect((await wallet(h)).balance.amountMicros).toBe(start);
  });

  it('a top-up retried with the same operation id after a lost reply charges once', async () => {
    const before = h.fakes.payments.sent.length;
    const start = (await wallet(h)).balance.amountMicros;
    const operationId = randomUUID();
    const first = await rest(h, OWNER, null).call('wallet.topups.create', { amount: usd(3) }, { operationId, loseFirstReply: true });
    const again = await topUp(h, usd(3), operationId);
    expect(again.ok, `${said(first)} then ${said(again)}`).toBe(true);
    expect(h.fakes.payments.sent.length - before).toBe(1);
    expect((await wallet(h)).balance.amountMicros - start).toBe(3_000_000);
  });

  it("regression: a top-up whose provider reply is lost after the charge is charged a second time on a retry with the same operation id", async () => {
    const payments = h.fakes.payments;
    const real = payments.charge.bind(payments);
    const before = payments.sent.length;
    const start = (await wallet(h)).balance.amountMicros;
    const operationId = randomUUID();
    payments.charge = async (c) => {
      await real(c);
      throw new Error('socket hang up');
    };
    let first;
    try {
      first = await topUp(h, usd(4), operationId);
    } finally {
      payments.charge = real;
    }
    const again = await topUp(h, usd(4), operationId);
    const charged = payments.sent.slice(before).map((c) => c.amountMicros);
    const credited = (await wallet(h)).balance.amountMicros - start;
    expect({ charged, credited }, `${said(first)} then ${said(again)}`).toEqual({ charged: [4_000_000], credited: 4_000_000 });
  });

  it('top-ups racing the daily limit never pass it together', async () => {
    const view = await wallet(h);
    const room = view.topUpLimit.daily.amountMicros - view.topUpLimit.usedToday.amountMicros;
    const each = 400_000_000;
    const before = h.fakes.payments.sent.length;
    const start = view.balance.amountMicros;
    const results = await Promise.all([0, 1, 2, 3].map(() => topUp(h, { amountMicros: each, currency: 'USD' }, randomUUID())));
    const posted = results.filter((r) => r.ok).length;
    expect(posted, results.map(said).join(' | ')).toBe(Math.floor(room / each));
    expect(results.filter((r) => !r.ok).every((r) => code(r) === 'quota_exceeded')).toBe(true);
    expect(h.fakes.payments.sent.length - before).toBe(posted);
    expect((await wallet(h)).balance.amountMicros - start).toBe(posted * each);
  });

  it('cannot be asked for money back or moved to another Account, by anyone', async () => {
    const start = (await wallet(h)).balance.amountMicros;
    expect(code(await rest(h, OWNER, null).call('wallet.refunds.request', { amount: usd(5) }))).toBe('forbidden');
    const moved = await rest(h, OWNER, null).call('wallet.transfers.create', { toAccountId: h.world.account('Juniper').id, amount: usd(5) });
    expect(code(moved)).toBe('forbidden');
    expect(code(await rest(h, OWNER, null).call('wallet.refunds.legal', { accountId: h.world.account('Harbor').id, paymentId: 'ch_x', amount: usd(5), legalReason: 'Because' }))).not.toBe('ok');
    expect((await wallet(h)).balance.amountMicros).toBe(start);
  });

  it("'s ledger adds up after every attack above", async () => {
    const result = await rowCheck(h.pools.migrator);
    expect(result.failures).toEqual([]);
  });
});
