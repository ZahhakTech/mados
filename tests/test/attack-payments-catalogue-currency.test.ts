// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, code, complete, ok, rest, said, tokenOf, usd, visitor, type Invoice, type Money } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, everyMonth, payInvoice, person, plan, readSub, saveCard, type Sub } from './attack-payments-lifecycle.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, undefined, subAccount);
const eur = (units: number): Money => ({ amountMicros: Math.round(units * 1e6), currency: 'EUR' });
const jpy = (units: number): Money => ({ amountMicros: Math.round(units * 1e6), currency: 'JPY' });
const clockDay = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const refusedAll = (outcomes: Outcome[]) => expect(outcomes.map(code), outcomes.map(said).join(' | ')).toEqual(outcomes.map(() => 'invalid_input'));

describe('a product deleted with a live subscription', () => {
  it('regression: the subscription renews at the price it was sold at, once, and nothing new can be sold on the deleted price', async () => {
    const dagny = await person(h, 'Dagny', 'Olatunji');
    const card = await saveCard(h, dagny.id);
    const p = await plan(h, [everyMonth(usd(48))]);
    const priceId = p.prices[0]?.id ?? '';
    const sub = ok<{ subscription: Sub }>(await owner().call('payments.subscriptions.create', { contactId: dagny.id, priceId, paymentMethodId: card.id }), 'starting').subscription;
    ok(await owner().call('payments.products.delete', { id: p.id }), 'deleting the product');
    const before = chargesOf(h, dagny.id).length;
    await h.clock.advance(Date.parse(sub.currentPeriodEnd) - h.clock.now() + HOUR);
    expect({ charges: chargesOf(h, dagny.id).slice(before).map((c) => c.amountMicros / 1e6), status: (await readSub(h, sub.id)).status }).toEqual({ charges: [48], status: 'active' });
    const florian = await person(h, 'Florian', 'Adeleke');
    const hisCard = await saveCard(h, florian.id);
    const fresh = [
      await owner().call('payments.subscriptions.create', { contactId: florian.id, priceId, paymentMethodId: hisCard.id }),
      await visitor(h).call('payments.checkouts.create', { items: [{ priceId, quantity: 1 }], customer: { email: florian.email } }),
      await owner().call('payments.invoices.create', { contactId: florian.id, lines: [{ priceId, quantity: 1 }] }),
      await owner().call('payments.links.create', { name: 'Monthly plan', items: [{ priceId, quantity: 1 }] }),
    ];
    expect(fresh.map((o) => (o.ok ? 'sold' : 'refused')), fresh.map(said).join(' | ')).toEqual(['refused', 'refused', 'refused', 'refused']);
    await owner().call('payments.subscriptions.cancel', { id: sub.id, at: 'now' });
  });

  it('regression: a price taken off sale by a new amount keeps renewing its subscriber at the old amount', async () => {
    const yusuf = await person(h, 'Yusuf', 'Bergström');
    const card = await saveCard(h, yusuf.id);
    const p = await plan(h, [everyMonth(usd(20))]);
    const old = p.prices[0];
    const sub = ok<{ subscription: Sub }>(await owner().call('payments.subscriptions.create', { contactId: yusuf.id, priceId: old?.id, paymentMethodId: card.id }), 'starting').subscription;
    ok(await owner().call('payments.products.update', { id: p.id, prices: [{ id: old?.id, amount: usd(26), recurring: { interval: 'month', every: 1 } }] }), 'raising the price');
    const before = chargesOf(h, yusuf.id).length;
    await h.clock.advance(Date.parse(sub.currentPeriodEnd) - h.clock.now() + HOUR);
    expect(chargesOf(h, yusuf.id).slice(before).map((c) => c.amountMicros / 1e6)).toEqual([20]);
    await owner().call('payments.subscriptions.cancel', { id: sub.id, at: 'now' });
  });
});

describe('a product deleted while on an invoice', () => {
  it('a sent invoice keeps its line, name and amount, and is paid in full at what it showed', async () => {
    const liesel = await person(h, 'Liesel', 'Akinwande');
    const p = await plan(h, [{ amount: usd(140) }], 'Acme', 'Oak dining chair');
    const priceId = p.prices[0]?.id;
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: liesel.id, lines: [{ priceId, quantity: 2 }] }), 'drafting');
    const sent = ok<{ invoices: { invoice: Invoice }[] }>(await owner().call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), 'sending').invoices[0]?.invoice;
    ok(await owner().call('payments.products.delete', { id: p.id }), 'deleting the product');
    const page = ok<{ invoice: { lines: { description: string; total: Money }[]; amountDue: Money } }>(await visitor(h).call('payments.invoice-pages.get', { token: tokenOf(sent?.payUrl ?? '') }), 'opening the page');
    expect({ lines: page.invoice.lines.map((l) => [l.description, l.total.amountMicros / 1e6]), due: page.invoice.amountDue.amountMicros / 1e6 }).toEqual({ lines: [['Oak dining chair', 280]], due: 280 });
    const paid = await payInvoice(h, sent as Invoice);
    expect({ charged: paid.payment.amount.amountMicros / 1e6, status: paid.invoice.status }).toEqual({ charged: 280, status: 'paid' });
  });

  it('a draft with the deleted product still sends at the price it was drafted at, or is refused naming the line: it never goes out at nothing', async () => {
    const osvaldo = await person(h, 'Osvaldo', 'Lindahl');
    const p = await plan(h, [{ amount: usd(75) }], 'Acme', 'Ceramic planter');
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: osvaldo.id, lines: [{ priceId: p.prices[0]?.id, quantity: 1 }] }), 'drafting');
    ok(await owner().call('payments.products.delete', { id: p.id }), 'deleting the product');
    const sent = await owner().call('payments.invoices.send', { ids: [draft.id], channels: ['email'] });
    const after = ok<{ invoice: Invoice }>(await owner().call('payments.invoices.pdf', { id: draft.id }), 'reading it back').invoice;
    expect({ total: after.total.amountMicros / 1e6, status: sent.ok ? after.status : 'draft' }, said(sent)).toEqual({ total: 75, status: sent.ok ? 'sent' : 'draft' });
  });

  it('regression: a recurring invoice whose product was deleted still issues at the price it was scheduled at, or tells staff in Needs attention: it never stops without a word', async () => {
    const ragnhild = await person(h, 'Ragnhild', 'Eze');
    const p = await plan(h, [{ amount: usd(90) }], 'Acme', 'Quarterly pest control');
    const schedule = ok<{ id: string }>(
      await owner().call('payments.invoices.schedules.create', { contactId: ragnhild.id, lines: [{ priceId: p.prices[0]?.id, quantity: 1 }], interval: 'week', startsOn: clockDay(1), timeZone: 'UTC', count: 2 }),
      'scheduling',
    );
    ok(await owner().call('payments.products.delete', { id: p.id }), 'deleting the product');
    await h.clock.advance(2 * DAY);
    const issued = ok<{ issuedInvoiceIds: string[] }>(await owner().call('payments.invoices.schedules.update', { id: schedule.id }), 'reading the schedule').issuedInvoiceIds;
    const attention = ok<{ items: { title: string; detail?: string }[] }>(await owner().call('needs-attention.list', {}), 'listing Needs attention').items.filter((i) => /recurring|schedule|Quarterly pest control/i.test(`${i.title} ${i.detail ?? ''}`));
    expect({ issuedOrTold: issued.length === 1 || attention.length > 0 }, `issued ${issued.length}, Needs attention ${JSON.stringify(attention)}`).toEqual({ issuedOrTold: true });
    if (issued[0]) expect(ok<{ invoice: Invoice }>(await owner().call('payments.invoices.pdf', { id: issued[0] }), 'reading the issued invoice').invoice.total.amountMicros).toBe(90_000_000);
  });
});

describe('stock at a checkout', () => {
  type Stocked = { id: string; prices: { id: string }[]; variants: { id: string; stock: number | null }[] };
  const stockOf = async (id: string) => ok<Stocked>(await owner().call('payments.products.get', { id }), 'reading the product').variants.map((v) => v.stock);
  async function boughtByPriceAlone(priceId: string, quantity: number, email: string): Promise<{ sold: number; told: string }> {
    const started = await visitor(h).call('payments.checkouts.create', { items: [{ priceId, quantity }], customer: { email } });
    if (!started.ok) return { sold: 0, told: said(started) };
    const paid = await complete(h, (started.data as { id: string }).id);
    const told = `${JSON.stringify((started.data as { changes: unknown }).changes)} ${said(paid)}`;
    return { sold: paid.ok ? (paid.data as { order: { lines: { quantity: number }[] } }).order.lines.reduce((n, l) => n + l.quantity, 0) : 0, told };
  }

  it('regression: a product with no options and 2 in stock sells no more than 2: a checkout of 5 is refused or told it is sold out', async () => {
    const made = await plan(h, [{ amount: usd(16) }], 'Acme', 'Beeswax candle');
    const stocked = ok<Stocked>(await owner().call('payments.products.update', { id: made.id, variants: [{ options: {}, stock: 2 }] }), 'giving it 2 in stock');
    expect(stocked.variants.map((v) => v.stock)).toEqual([2]);
    const { sold, told } = await boughtByPriceAlone(made.prices[0]?.id ?? '', 5, 'hyacinth.oyelade@example.com');
    expect(JSON.stringify({ sold, stockLeft: await stockOf(made.id), aboutStock: /stock|sold out/i.test(told) }), told).toBe(JSON.stringify({ sold: 0, stockLeft: [2], aboutStock: true }));
  });

  it('regression: a product sold in two colours, 1 of each in stock, is not sold by its price alone past its stock: a checkout of 5 naming no colour is refused', async () => {
    const made = await plan(h, [{ amount: usd(52) }], 'Acme', 'Wool blanket');
    ok(await owner().call('payments.products.update', { id: made.id, options: [{ option: 'Colour', values: ['Rust', 'Cream'] }], variants: [{ options: { Colour: 'Rust' }, stock: 1 }, { options: { Colour: 'Cream' }, stock: 1 }] }), 'adding its colours');
    const { sold, told } = await boughtByPriceAlone(made.prices[0]?.id ?? '', 5, 'peregrine.adeoye@example.com');
    expect(JSON.stringify({ sold, stockLeft: await stockOf(made.id), aboutStock: /stock|sold out|colour|option|variant|choose/i.test(told) }), told).toBe(JSON.stringify({ sold: 0, stockLeft: [1, 1], aboutStock: true }));
  });
});

describe('one currency per document', () => {
  it('regression: a price in euros beside a line in dollars is refused on an invoice, a draft changed, an estimate, a recurring invoice and a checkout', async () => {
    const who = await person(h, 'Anselm', 'Okpara');
    const p = await plan(h, [{ amount: usd(30) }, { amount: eur(30) }], 'Acme', 'Consultation hour');
    const inUsd = p.prices.find((x) => x.amount.currency === 'USD')?.id;
    const inEur = p.prices.find((x) => x.amount.currency === 'EUR')?.id;
    const mixed = [{ priceId: inEur, quantity: 1 }, { description: 'Travel', unitAmount: usd(12), quantity: 1 }];
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ priceId: inUsd, quantity: 1 }] }), 'drafting in dollars');
    refusedAll([
      await owner().call('payments.invoices.create', { contactId: who.id, lines: mixed }),
      await owner().call('payments.invoices.update', { id: draft.id, lines: [{ priceId: inUsd, quantity: 1 }, { priceId: inEur, quantity: 1 }] }),
      await owner().call('payments.estimates.create', { contactIds: [who.id], lines: mixed, expiresOn: clockDay(30) }),
      await owner().call('payments.invoices.schedules.create', { contactId: who.id, lines: mixed, interval: 'month', startsOn: clockDay(1), timeZone: 'UTC' }),
      await visitor(h).call('payments.checkouts.create', { items: [{ priceId: inUsd, quantity: 1 }, { priceId: inEur, quantity: 1 }], customer: { email: who.email } }),
    ]);
    expect(ok<{ invoice: Invoice }>(await owner().call('payments.invoices.pdf', { id: draft.id }), 'the draft').invoice.total).toEqual(usd(30));
  });

  it('regression: a payment link takes no price in euros beside one in dollars: no checkout of it could ever be paid', async () => {
    const p = await plan(h, [{ amount: usd(30) }, { amount: eur(30) }], 'Acme', 'Tasting evening');
    const link = await owner().call('payments.links.create', { name: 'Tasting evening', items: p.prices.map((x) => ({ priceId: x.id, quantity: 1 })) });
    expect(code(link), said(link)).toBe('invalid_input');
  });

  it('a typed line with no currency beside a euro price is in euros, and the invoice totals in euros', async () => {
    const who = await person(h, 'Mireille', 'Onyango');
    const p = await plan(h, [{ amount: eur(80) }], 'Acme', 'Portrait session');
    const inv = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ priceId: p.prices[0]?.id, quantity: 1 }, { description: 'Prints', unitAmount: { amount: 20 }, quantity: 1 }] }), 'drafting');
    expect({ currency: inv.currency, total: inv.total }).toEqual({ currency: 'EUR', total: eur(100) });
  });

  it('a euro invoice takes no payment in dollars: recorded by hand, asked on its page, or refunded', async () => {
    const who = await person(h, 'Evangeline', 'Sørensen');
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Wedding flowers', unitAmount: eur(400), quantity: 1 }], allowPartial: true }), 'drafting in euros');
    const sent = ok<{ invoices: { invoice: Invoice }[] }>(await owner().call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), 'sending').invoices[0]?.invoice as Invoice;
    const before = h.fakes.payments.sent.length;
    refusedAll([
      await owner().call('payments.invoices.record-payment', { id: sent.id, amount: usd(400), method: 'cash' }),
      await visitor(h).call('payments.invoices.pay', { token: tokenOf(sent.payUrl), card: CARD, amount: usd(100) }),
    ]);
    const paid = await payInvoice(h, sent, eur(100));
    expect({ charged: h.fakes.payments.sent.slice(before).map((c) => [c.amountMicros / 1e6, c.currency]), due: paid.invoice.amountDue }).toEqual({ charged: [[100, 'EUR']], due: eur(300) });
  });

  it('a subscription in euros takes nothing off for a coupon of 10 dollars: it is refused or leaves the price whole, never 10 euros less', async () => {
    const who = await person(h, 'Leopoldine', 'Nwosu');
    const card = await saveCard(h, who.id);
    const p = await plan(h, [everyMonth(eur(50))]);
    ok(await owner().call('payments.coupons.create', { code: 'TENDOLLARS', amountOff: usd(10), duration: 'forever' }), 'adding the coupon');
    const before = chargesOf(h, who.id).length;
    const out = await owner().call('payments.subscriptions.create', { contactId: who.id, priceId: p.prices[0]?.id, paymentMethodId: card.id, couponCode: 'TENDOLLARS' });
    const charged = chargesOf(h, who.id).slice(before).map((c) => c.amountMicros / 1e6);
    expect({ charged }, said(out)).toEqual({ charged: out.ok ? [50] : [] });
    if (out.ok) await owner().call('payments.subscriptions.cancel', { id: (out.data as { subscription: Sub }).subscription.id, at: 'now' });
  });

  it('regression: a gift card in dollars pays nothing of a euro order', async () => {
    const p = await plan(h, [{ amount: eur(40) }], 'Acme', 'Linen tablecloth');
    const gift = ok<{ code: string }>(await owner().call('payments.gift-cards.issue', { amount: usd(40) }), 'issuing the gift card');
    const started = ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: p.prices[0]?.id, quantity: 1 }], customer: { email: 'ottoline.mbah@example.com' } }), 'starting');
    const out = await complete(h, started.id, { giftCardCode: gift.code });
    expect(code(out), said(out)).toBe('invalid_input');
  });
});

describe('tax inside the price and on top of it', () => {
  interface Line { quantity: number; unitAmount: Money; tax: Money; total: Money; taxRateBps: number }
  const sums = (inv: Invoice & { lines?: Line[]; subtotal?: Money; tax?: Money }) => {
    const lines = (inv as unknown as { lines: Line[] }).lines;
    return {
      lineTotals: lines.reduce((s, l) => s + l.total.amountMicros, 0),
      lineTax: lines.reduce((s, l) => s + l.tax.amountMicros, 0),
      gross: lines.reduce((s, l) => s + l.quantity * l.unitAmount.amountMicros, 0),
      subtotal: (inv as unknown as { subtotal: Money }).subtotal.amountMicros,
      tax: (inv as unknown as { tax: Money }).tax.amountMicros,
      total: inv.total.amountMicros,
      wholeCents: lines.every((l) => l.tax.amountMicros % 10_000 === 0 && l.total.amountMicros % 10_000 === 0),
    };
  };
  const LINES = [
    { description: 'Brass hinge', unitAmount: usd(0.99), quantity: 3 },
    { description: 'Cabinet handle', unitAmount: usd(33.33), quantity: 7 },
    { description: 'Wood glue', unitAmount: usd(0.01), quantity: 1 },
    { description: 'Delivery', unitAmount: usd(19.95), quantity: 1 },
  ];

  it('on top at 8.875%: each line bears its own tax in whole cents, the lines add up to the totals, and subtotal plus tax is the total', async () => {
    const who = await person(h, 'Bronislava', 'Achieng', 'Birch');
    ok(await owner('Birch').call('payments.taxes.create', { label: 'City sales tax', rateBps: 888 }), 'adding the tax');
    const inv = ok<Invoice>(await owner('Birch').call('payments.invoices.create', { contactId: who.id, lines: LINES }), 'drafting');
    const s = sums(inv);
    expect({ gross: s.gross, subtotal: s.subtotal, linesAddUp: s.lineTotals === s.total && s.lineTax === s.tax, adds: s.subtotal + s.tax === s.total, wholeCents: s.wholeCents }).toEqual({ gross: 256_240_000, subtotal: 256_240_000, linesAddUp: true, adds: true, wholeCents: true });
    expect(Math.abs(s.tax - Math.round(256_240_000 * 0.0888))).toBeLessThanOrEqual(LINES.length * 10_000);
  });

  it('inside the price at 8.88%: the total is exactly the prices, the tax shown is inside it, and subtotal plus tax is the total', async () => {
    ok(await owner('Birch').call('payments.settings.update', { pricesIncludeTax: true }), 'prices include tax');
    try {
      const who = await person(h, 'Cyprian', 'Halvorsen', 'Birch');
      const inv = ok<Invoice>(await owner('Birch').call('payments.invoices.create', { contactId: who.id, lines: LINES }), 'drafting');
      const s = sums(inv);
      expect({ total: s.total, linesAddUp: s.lineTotals === s.total && s.lineTax === s.tax, adds: s.subtotal + s.tax === s.total, wholeCents: s.wholeCents, taxInside: s.tax > 0 && s.tax < s.total }).toEqual({ total: 256_240_000, linesAddUp: true, adds: true, wholeCents: true, taxInside: true });
    } finally {
      ok(await owner('Birch').call('payments.settings.update', { pricesIncludeTax: false }), 'prices exclude tax again');
    }
  });

  it('in yen, which has no cents: 8.88% on 333 yen three times is whole yen on every line and in the totals, and half a yen is refused', async () => {
    const who = await person(h, 'Katsuro', 'Vilhjálmsson', 'Birch');
    const inv = ok<Invoice>(await owner('Birch').call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Tea whisk', unitAmount: jpy(333), quantity: 3 }, { description: 'Tea bowl', unitAmount: jpy(1), quantity: 1 }] }), 'drafting in yen');
    const lines = (inv as unknown as { lines: Line[] }).lines;
    const s = sums(inv);
    expect({ wholeYen: lines.every((l) => l.tax.amountMicros % 1_000_000 === 0 && l.total.amountMicros % 1_000_000 === 0), subtotal: s.subtotal, adds: s.subtotal + s.tax === s.total && s.lineTotals === s.total }).toEqual({ wholeYen: true, subtotal: 1_000_000_000, adds: true });
    const half = await owner('Birch').call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Tea scoop', unitAmount: jpy(100.5), quantity: 1 }] });
    expect(code(half), said(half)).toBe('invalid_input');
  });
});
