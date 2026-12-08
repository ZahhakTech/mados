// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, code, ok, readInvoice, rest, said, tokenOf, usd, visitor, type Invoice, type Money, type Payment } from './attack-payments.ts';
import { DAY, bootLifecycle, emailsTo, everyMonth, person, plan, sendInvoice } from './attack-payments-lifecycle.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
  ok(await rest(h).call('payments.manual-methods.update', { methods: [{ method: 'cash', on: true, instructions: 'Pay at the front desk when you collect.' }, { method: 'bank-transfer', on: true, instructions: 'Sort code 20-00-00, account 55779911, quote your order number.' }] }), 'switching cash and bank transfer on');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, undefined, subAccount);
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
interface OrderOut { id: string; status: string; paymentIds: string[]; total: Money }
type Paid = Payment & { createdAt: string };
interface Placed { order: OrderOut; payment?: Paid | null }
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};
const orderNow = async (id: string) => ok<{ orders: OrderOut[] }>(await owner().call('payments.orders.list', { limit: 200 }), 'listing orders').orders.find((o) => o.id === id);
const paidEvents = async (orderId: string) =>
  (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = 'payments.order.paid' AND data::text LIKE '%' || $1 || '%'", [orderId])).rows[0]?.n ?? 0;

async function stocked(name: string, dollars: number, stock: number) {
  const made = await plan(h, [{ amount: usd(dollars) }], 'Acme', name);
  const withStock = ok<{ variants: { id: string }[] }>(await owner().call('payments.products.update', { id: made.id, options: [{ option: 'Size', values: ['Standard'] }], variants: [{ options: { Size: 'Standard' }, stock }] }), 'giving it stock');
  const variantId = withStock.variants[0]?.id ?? '';
  const stockNow = async () => ok<{ variants: { stock: number | null }[] }>(await owner().call('payments.products.get', { id: made.id }), 'reading its stock').variants[0]?.stock;
  return { priceId: made.prices[0]?.id ?? '', variantId, stockNow };
}
async function start(items: Record<string, unknown>[], email: string, extra: Record<string, unknown> = {}): Promise<string> {
  const by = extra['upsell'] === undefined ? visitor(h) : owner();
  return ok<{ id: string }>(await by.call('payments.checkouts.create', { items, customer: { email }, ...extra }), 'starting the checkout').id;
}
const pay = (id: string, input: Record<string, unknown>): Promise<Outcome> => visitor(h).call('payments.checkouts.complete', { id, ...input });

describe('a cash order', () => {
  it('regression: is unpaid, with no receipt, no payments.order.paid and nothing at the provider, until staff mark it paid; then it is paid once, with its receipt', async () => {
    const email = 'rosalie.adegoke@example.com';
    const lamp = await stocked('Brass reading lamp', 64, 3);
    const charges = h.fakes.payments.sent.length;
    const mark = h.fakes.email.sent.length;
    const id = await start([{ priceId: lamp.priceId, variantId: lamp.variantId, quantity: 1 }], email);
    const placed = ok<Placed>(await pay(id, { method: 'cash' }), 'placing the cash order');
    await settle();
    const page = ok<{ awaiting: { method: string; instructions: string } | null }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: id }), 'opening its page');
    const before = { status: (await orderNow(placed.order.id))?.status, paidEvents: await paidEvents(placed.order.id), receipts: emailsTo(h, email, mark).filter((m) => /receipt|paid/i.test(m.subject)).length, atProvider: h.fakes.payments.sent.length - charges, stock: await lamp.stockNow(), awaiting: page.awaiting?.method };
    expect(JSON.stringify(before)).toBe(JSON.stringify({ status: 'unpaid', paidEvents: 0, receipts: 0, atProvider: 0, stock: 2, awaiting: 'cash' }));
    const twice = await Promise.all([owner().call('payments.orders.mark-paid', { id: placed.order.id }), owner().call('payments.orders.mark-paid', { id: placed.order.id })]);
    await settle();
    const after = { marked: twice.filter((o) => o.ok).length, status: (await orderNow(placed.order.id))?.status, paidEvents: await paidEvents(placed.order.id), receipts: emailsTo(h, email, mark).filter((m) => /receipt|paid/i.test(m.subject)).length, atProvider: h.fakes.payments.sent.length - charges };
    expect(JSON.stringify(after), twice.map(said).join(' | ')).toBe(JSON.stringify({ marked: 1, status: 'paid', paidEvents: 1, receipts: 1, atProvider: 0 }));
    const again = await owner().call('payments.orders.mark-unpaid', { id: placed.order.id });
    expect(code(again), said(again)).toBe('invalid_input');
  });

  const couponUses = async (codeOf: string) => ok<{ coupons: { code: string; redemptions: number }[] }>(await owner().call('payments.coupons.list', { limit: 200 }), 'listing coupons').coupons.find((c) => c.code === codeOf)?.redemptions;

  it('regression: marked unpaid gives back its stock and its coupon use, and can then be marked neither paid nor unpaid', async () => {
    const vase = await stocked('Stoneware vase', 80, 1);
    ok(await owner().call('payments.coupons.create', { code: 'FIRSTVASE', amountOff: usd(10), maxRedemptions: 1 }), 'adding the coupon');
    const id = await start([{ priceId: vase.priceId, variantId: vase.variantId, quantity: 1 }], 'leander.osei@example.com', { couponCode: 'FIRSTVASE' });
    const placed = ok<Placed>(await pay(id, { method: 'bank-transfer' }), 'placing the order');
    expect(JSON.stringify({ stock: await vase.stockNow(), coupon: await couponUses('FIRSTVASE'), total: placed.order.total.amountMicros / 1e6 })).toBe(JSON.stringify({ stock: 0, coupon: 1, total: 70 }));
    ok(await owner().call('payments.orders.mark-unpaid', { id: placed.order.id, reason: 'The transfer never arrived.' }), 'marking it unpaid');
    await settle();
    const later = [await owner().call('payments.orders.mark-paid', { id: placed.order.id }), await owner().call('payments.orders.mark-unpaid', { id: placed.order.id })];
    expect(JSON.stringify({ stock: await vase.stockNow(), coupon: await couponUses('FIRSTVASE'), later: later.map(code), paidEvents: await paidEvents(placed.order.id) }), later.map(said).join(' | ')).toBe(
      JSON.stringify({ stock: 1, coupon: 0, later: ['invalid_input', 'invalid_input'], paidEvents: 0 }),
    );
  });

  it('regression: whose first part a gift card pays is placed with the rest to pay by bank transfer, and marked unpaid puts that part back on the card', async () => {
    const bowl = await stocked('Olive wood bowl', 70, 2);
    const gift = ok<{ id: string; code: string }>(await owner().call('payments.gift-cards.issue', { amount: usd(30) }), 'issuing the gift card');
    const balance = async () => ok<{ giftCards: { id: string; balance: Money }[] }>(await owner().call('payments.gift-cards.list', { limit: 200 }), 'listing gift cards').giftCards.find((g) => g.id === gift.id)?.balance.amountMicros;
    const id = await start([{ priceId: bowl.priceId, variantId: bowl.variantId, quantity: 1 }], 'clementine.afolabi@example.com');
    const placed = await pay(id, { method: 'bank-transfer', giftCardCode: gift.code });
    expect(code(placed), said(placed)).toBe('ok');
    const order = (placed as { data: Placed }).data.order;
    const held = await balance();
    ok(await owner().call('payments.orders.mark-unpaid', { id: order.id, reason: 'The transfer never arrived.' }), 'marking it unpaid');
    await settle();
    expect(JSON.stringify({ held, back: await balance(), stock: await bowl.stockNow() })).toBe(JSON.stringify({ held: 0, back: 30_000_000, stock: 2 }));
  });

  it("regression: is marked paid with the day it was paid: a past day dates its payment, and a day to come is refused", async () => {
    const stool = await stocked('Oak step stool', 45, 5);
    const id = await start([{ priceId: stool.priceId, variantId: stool.variantId, quantity: 1 }], 'ottilie.banerjee@example.com');
    const placed = ok<Placed>(await pay(id, { method: 'cash' }), 'placing the cash order');
    const tomorrow = await owner().call('payments.orders.mark-paid', { id: placed.order.id, paidOn: day(1) });
    expect(code(tomorrow), said(tomorrow)).toBe('invalid_input');
    const done = ok<{ payment: Paid }>(await owner().call('payments.orders.mark-paid', { id: placed.order.id, paidOn: day(-3), note: 'Paid in cash at the counter' }), 'marking it paid three days ago');
    expect(done.payment.createdAt.slice(0, 10)).toBe(day(-3));
  });

  it("regression: of another Sub-account is not found, and a card order held for its bank check is never settled by hand", async () => {
    const tray = await stocked('Walnut serving tray', 38, 5);
    const id = await start([{ priceId: tray.priceId, variantId: tray.variantId, quantity: 1 }], 'cosima.eze@example.com');
    const placed = ok<Placed>(await pay(id, { method: 'cash' }), 'placing the cash order');
    const fromBirch = [await owner('Birch').call('payments.orders.mark-paid', { id: placed.order.id }), await owner('Birch').call('payments.orders.mark-unpaid', { id: placed.order.id })];
    const held = await start([{ priceId: tray.priceId, variantId: tray.variantId, quantity: 1 }], 'aurelio.madsen@example.com');
    const heldOrder = ok<Placed>(await pay(held, { card: 'tok_fake_3ds' }), 'placing a card order its bank checks');
    const byHand = [await owner().call('payments.orders.mark-paid', { id: heldOrder.order.id }), await owner().call('payments.orders.mark-unpaid', { id: heldOrder.order.id })];
    expect(JSON.stringify({ fromBirch: fromBirch.map(code), byHand: byHand.map(code), cashOrder: (await orderNow(placed.order.id))?.status, heldOrder: (await orderNow(heldOrder.order.id))?.status }), [...fromBirch, ...byHand].map(said).join(' | ')).toBe(
      JSON.stringify({ fromBirch: ['not_found', 'not_found'], byHand: ['invalid_input', 'invalid_input'], cashOrder: 'unpaid', heldOrder: 'unpaid' }),
    );
  });
});

describe('what a checkout refuses to take by hand', () => {
  it('regression: a method switched off, a card beside a method, a renewing price and a checkout with an upsell place no order', async () => {
    const mug = await stocked('Enamel mug', 14, 9);
    const club = await plan(h, [everyMonth(usd(22))], 'Acme', 'Coffee club');
    const extra = await plan(h, [{ amount: usd(9) }], 'Acme', 'Mug lid');
    const orders = (await h.pools.admin.query('SELECT 1 FROM payments.orders')).rows.length;
    const items = [{ priceId: mug.priceId, variantId: mug.variantId, quantity: 1 }];
    const outcomes = [
      await pay(await start(items, 'ines.okafor@example.com'), { method: 'check' }),
      await pay(await start(items, 'ines.okafor@example.com'), { method: 'cash', card: CARD }),
      await pay(await start([{ priceId: club.prices[0]?.id, quantity: 1 }], 'ines.okafor@example.com'), { method: 'cash' }),
      await pay(await start(items, 'ines.okafor@example.com', { upsell: [extra.prices[0]?.id] }), { method: 'cash' }),
    ];
    expect(JSON.stringify({ codes: outcomes.map(code), ordersPlaced: (await h.pools.admin.query('SELECT 1 FROM payments.orders')).rows.length - orders, stock: await mug.stockNow() }), outcomes.map(said).join(' | ')).toBe(
      JSON.stringify({ codes: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], ordersPlaced: 0, stock: 9 }),
    );
  });

  it('regression: a method switched off after an order was placed with it leaves that order to be marked paid, and takes no new one', async () => {
    const jug = await stocked('Glass water jug', 27, 4);
    const items = [{ priceId: jug.priceId, variantId: jug.variantId, quantity: 1 }];
    const placed = ok<Placed>(await pay(await start(items, 'benedetta.nwosu@example.com'), { method: 'bank-transfer' }), 'placing the order');
    const off = await owner().call('payments.manual-methods.update', { methods: [{ method: 'bank-transfer', on: false }] });
    const next = await pay(await start(items, 'benedetta.nwosu@example.com'), { method: 'bank-transfer' });
    const marked = await owner().call('payments.orders.mark-paid', { id: placed.order.id });
    ok(await owner().call('activity-log.undo', { entryId: ((off.ok ? off.operation : null) as { entryId?: string } | null)?.entryId }), 'undoing the switch off');
    const back = ok<{ methods: { method: string; on: boolean; instructions: string }[] }>(await owner().call('payments.manual-methods.get', {}), 'reading the methods').methods.find((m) => m.method === 'bank-transfer');
    expect(JSON.stringify({ next: code(next), marked: code(marked), back }), `${said(next)} | ${said(marked)}`).toBe(
      JSON.stringify({ next: 'invalid_input', marked: 'ok', back: { method: 'bank-transfer', on: true, instructions: 'Sort code 20-00-00, account 55779911, quote your order number.' } }),
    );
  });
});

describe('a payment recorded by hand on an invoice', () => {
  it('regression: is dated the day it was paid, never a day to come, sends the Contact a receipt, and its refund asks no provider and is on the invoice', async () => {
    const who = await person(h, 'Hortense', 'Mbeki');
    const invoice = await sendInvoice(h, who, [['Upholstery repair', 180]], { allowPartial: true });
    const future = await owner().call('payments.invoices.record-payment', { id: invoice.id, amount: usd(60), method: 'check', paidOn: day(1) });
    expect(code(future), said(future)).toBe('invalid_input');
    const mark = h.fakes.email.sent.length;
    const recorded = ok<{ invoice: Invoice; payment: Paid }>(await owner().call('payments.invoices.record-payment', { id: invoice.id, amount: usd(60), method: 'check', paidOn: day(-5), note: 'Cheque 000481' }), 'recording the cheque');
    await settle();
    const receipts = emailsTo(h, who.email, mark).length;
    const refunds = h.fakes.payments.refunds.length;
    ok(await owner().call('payments.refunds.create', { paymentId: recorded.payment.id }), 'refunding the cheque');
    const after = await readInvoice(h, invoice.id);
    expect(JSON.stringify({ paidOn: recorded.payment.createdAt.slice(0, 10), dueAfterPaying: recorded.invoice.amountDue.amountMicros / 1e6, receipts, atProvider: h.fakes.payments.refunds.length - refunds, refunded: after.amountRefunded.amountMicros / 1e6 })).toBe(
      JSON.stringify({ paidOn: day(-5), dueAfterPaying: 120, receipts: 1, atProvider: 0, refunded: 60 }),
    );
  });
});

describe('a Sub-account with no Payment account', () => {
  it('regression: sends an invoice once a manual method is on: its page shows the instructions and no card fields, and a card paid on it is refused', async () => {
    const who = await person(h, 'Evander', 'Solheim', 'Birch');
    const draft = ok<Invoice>(await owner('Birch').call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Sauna bench oiling', unitAmount: usd(70), quantity: 1 }] }), 'drafting in Birch');
    const none = await owner('Birch').call('payments.invoices.send', { ids: [draft.id], channels: ['email'] });
    ok(await owner('Birch').call('payments.manual-methods.update', { methods: [{ method: 'cash', on: true, instructions: 'Pay the attendant.' }] }), 'switching cash on in Birch');
    const sent = ok<{ invoices: { invoice: Invoice }[] }>(await owner('Birch').call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), 'sending it').invoices[0]?.invoice as Invoice;
    const page = ok<{ fieldsUrl: string | null; manualMethods: { method: string; instructions: string }[] }>(await visitor(h, 'Birch').call('payments.invoice-pages.get', { token: tokenOf(sent.payUrl) }), 'opening its page');
    const card = await visitor(h, 'Birch').call('payments.invoices.pay', { token: tokenOf(sent.payUrl), card: CARD });
    expect(JSON.stringify({ withNoneOn: code(none), fieldsUrl: page.fieldsUrl, manualMethods: page.manualMethods, card: code(card) }), `${said(none)} | ${said(card)}`).toBe(
      JSON.stringify({ withNoneOn: 'invalid_input', fieldsUrl: null, manualMethods: [{ method: 'cash', instructions: 'Pay the attendant.' }], card: 'invalid_input' }),
    );
  });
});

describe('an order placed to be paid by hand that nobody pays', () => {
  it("regression: holds its stock for a week, then gives the stock back and stays unpaid and payable: 8 days on the stock is back, and marking it paid takes it again", async () => {
    const kettle = await stocked('Copper kettle', 58, 2);
    const id = await start([{ priceId: kettle.priceId, variantId: kettle.variantId, quantity: 1 }], 'wilhelmina.adeyemi@example.com');
    const placed = ok<Placed>(await pay(id, { method: 'cash' }), 'placing the cash order');
    const atOnce = await kettle.stockNow();
    await h.clock.advance(6 * DAY);
    await settle();
    const afterSix = { stock: await kettle.stockNow(), status: (await orderNow(placed.order.id))?.status };
    await h.clock.advance(2 * DAY);
    await settle();
    const afterEight = { stock: await kettle.stockNow(), status: (await orderNow(placed.order.id))?.status };
    const late = await owner().call('payments.orders.mark-paid', { id: placed.order.id });
    await settle();
    expect(JSON.stringify({ atOnce, afterSix, afterEight, markedPaidLate: code(late), stockThen: await kettle.stockNow(), statusThen: (await orderNow(placed.order.id))?.status }), said(late)).toBe(
      JSON.stringify({ atOnce: 1, afterSix: { stock: 1, status: 'unpaid' }, afterEight: { stock: 2, status: 'unpaid' }, markedPaidLate: 'ok', stockThen: 1, statusThen: 'paid' }),
    );
  });

  it('regression: once its released stock was sold to someone else, marking it paid is refused naming the line, and it stays unpaid', async () => {
    const bell = await stocked('Brass ship bell', 73, 1);
    const id = await start([{ priceId: bell.priceId, variantId: bell.variantId, quantity: 1 }], 'cornelius.abiodun@example.com');
    const placed = ok<Placed>(await pay(id, { method: 'cash' }), 'placing the cash order');
    await h.clock.advance(8 * DAY);
    await settle();
    const released = await bell.stockNow();
    const other = await start([{ priceId: bell.priceId, variantId: bell.variantId, quantity: 1 }], 'marigold.eze@example.com');
    ok(await pay(other, { card: CARD }), 'someone else buying the last one by card');
    const late = await owner().call('payments.orders.mark-paid', { id: placed.order.id });
    const named = !late.ok && /Brass ship bell/.test(JSON.stringify(late.error));
    expect(JSON.stringify({ released, soldOut: await bell.stockNow(), markedPaidLate: code(late), named, status: (await orderNow(placed.order.id))?.status }), said(late)).toBe(
      JSON.stringify({ released: 1, soldOut: 0, markedPaidLate: 'invalid_input', named: true, status: 'unpaid' }),
    );
  });
});

describe("what a checkout's page offers to pay by hand", () => {
  interface PageOut { manualMethods: { method: string }[] }
  const offered = async (id: string) => ok<PageOut>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: id }), 'opening the page').manualMethods.map((m) => m.method).sort();

  it('regression: cash and bank transfer for a one-time sale, and none for a renewing price or a checkout with an upsell, which no method by hand can pay', async () => {
    const candle = await stocked('Beeswax candle', 12, 20);
    const club = await plan(h, [everyMonth(usd(18))], 'Acme', 'Candle club');
    const extra = await plan(h, [{ amount: usd(6) }], 'Acme', 'Candle snuffer');
    const items = [{ priceId: candle.priceId, variantId: candle.variantId, quantity: 1 }];
    const plain = await offered(await start(items, 'florian.achebe@example.com'));
    const renewing = await offered(await start([{ priceId: club.prices[0]?.id, quantity: 1 }], 'florian.achebe@example.com'));
    const withUpsell = await offered(await start(items, 'florian.achebe@example.com', { upsell: [extra.prices[0]?.id] }));
    expect(JSON.stringify({ plain, renewing, withUpsell })).toBe(JSON.stringify({ plain: ['bank-transfer', 'cash'], renewing: [], withUpsell: [] }));
  });
});

describe('Needs attention, for an order called off', () => {
  it('regression: says the amount in money (64.00 with its currency), not in millionths', async () => {
    const clock = await stocked('Mantel clock', 64, 4);
    const id = await start([{ priceId: clock.priceId, variantId: clock.variantId, quantity: 1 }], 'isadora.nkemelu@example.com');
    const placed = ok<Placed>(await pay(id, { method: 'cash' }), 'placing the cash order');
    const paymentId = placed.order.paymentIds[0] ?? placed.payment?.id ?? '';
    ok(await owner().call('payments.orders.mark-unpaid', { id: placed.order.id, reason: 'Never collected.' }), 'calling it off');
    await settle();
    const { rows } = await h.pools.admin.query<{ message: string }>("SELECT data::text AS message FROM outbox_events WHERE event_type = 'payments.needs-attention' AND data::text LIKE '%' || $1 || '%'", [paymentId]);
    const message = rows[0]?.message ?? '';
    expect(JSON.stringify({ items: rows.length, millionths: message.includes('64000000'), money: /(\$|USD\s?)64(\.00)?\b|64(\.00)?\s?USD/.test(message) }), message).toBe(JSON.stringify({ items: 1, millionths: false, money: true }));
  });
});
