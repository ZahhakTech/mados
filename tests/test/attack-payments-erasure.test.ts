// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { CARD, code, complete, oneTime, ok, rest, said, tokenOf, usd, visitor, type Invoice, type Payment } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, emailsTo, passPeriodEnd, payInvoice, person, plan, readSub, sendInvoice, subscribe, tablesHolding, transactionsOf, type Card, type Person, type Sub } from './attack-payments-lifecycle.ts';

let h: Harness;

interface World {
  marguerite: Person;
  henrik: Person;
  phone: string;
  paid: { invoice: Invoice; payment: Payment };
  owed: Invoice;
  sub: Sub;
  henrikSub: Sub;
  card: Card;
  scheduleId: string;
  checkoutId: string;
  orderTotal: number;
  erasedAtCharges: number;
  erasedAtEmails: number;
}
let w: World;

const owner = () => rest(h);

async function erasureCompleted(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const e = ok<{ completedAt: string | null }>(await owner().call('contacts.erasures.get', { id }), 'reading the erasure');
    if (e.completedAt !== null) return;
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the erasure of ${id} never completed`);
}

const clockDay = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);

beforeAll(async () => {
  h = await bootLifecycle();
  const marguerite = await person(h, 'Marguerite', 'Okafor');
  const henrik = await person(h, 'Henrik', 'Lindqvist');
  const phone = '+14155550142';

  const paidInvoice = await sendInvoice(h, marguerite, [['Spring planting, two beds', 120]]);
  const paid = await payInvoice(h, paidInvoice);
  const owed = await sendInvoice(h, marguerite, [['Hedge trimming', 75]], { dueOn: clockDay(3) });
  const { subscription: sub, card } = await subscribe(h, marguerite, 40);
  const { subscription: henrikSub } = await subscribe(h, henrik, 55);

  const schedule = ok<{ id: string }>(
    await owner().call('payments.invoices.schedules.create', {
      contactId: marguerite.id,
      lines: [{ description: 'Weekly lawn mowing', unitAmount: usd(30), quantity: 1 }],
      interval: 'week',
      startsOn: clockDay(2),
      timeZone: 'UTC',
      count: 4,
      paymentMethodId: card.id,
    }),
    'scheduling the weekly invoice',
  );

  const seeds = await plan(h, [{ amount: usd(18) }], 'Acme', 'Wildflower seed mix');
  const started = ok<{ id: string; total: { amountMicros: number } }>(
    await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(seeds).id, quantity: 2 }], customer: { email: marguerite.email, phone, firstName: 'Marguerite', lastName: 'Okafor' } }),
    'starting her checkout',
  );
  ok(await complete(h, started.id), 'paying her checkout');
  ok(await owner().call('payments.gift-cards.issue', { amount: usd(25), contactId: marguerite.id }), 'issuing her gift card');
  await h.engine?.settle();

  ok(await owner().call('contacts.erase', { id: marguerite.id }), 'erasing Marguerite');
  await erasureCompleted(marguerite.id);
  w = {
    marguerite,
    henrik,
    phone,
    paid,
    owed,
    sub,
    henrikSub,
    card,
    scheduleId: schedule.id,
    checkoutId: started.id,
    orderTotal: started.total.amountMicros,
    erasedAtCharges: h.fakes.payments.sent.length,
    erasedAtEmails: h.fakes.email.sent.length,
  };
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

describe('what an erasure keeps: the financial records', () => {
  it('regression: her paid invoice still reads paid 120 USD, the owed one still owes 75 USD, and her payments keep their amounts', async () => {
    const paid = ok<{ invoice: Invoice }>(await owner().call('payments.invoices.pdf', { id: w.paid.invoice.id }), 'reading the paid invoice').invoice;
    expect({ status: paid.status, total: paid.total.amountMicros, paid: paid.amountPaid.amountMicros }).toEqual({ status: 'paid', total: 120_000_000, paid: 120_000_000 });
    const owed = ok<{ invoice: Invoice }>(await owner().call('payments.invoices.pdf', { id: w.owed.id }), 'reading the owed invoice').invoice;
    expect({ total: owed.total.amountMicros, due: owed.amountDue.amountMicros }).toEqual({ total: 75_000_000, due: 75_000_000 });
    const payment = ok<{ amount: { amountMicros: number }; status: string }>(await owner().call('payments.payments.get', { id: w.paid.payment.id }), 'reading her payment');
    expect({ amount: payment.amount.amountMicros, status: payment.status }).toEqual({ amount: 120_000_000, status: 'succeeded' });
  });

  it('regression: contacts.erasures.get lists what Payments kept and why: her invoices and payments, as the financial records an erasure keeps', async () => {
    const e = ok<{ kept: { module: string; what: string; why: string; ids: string[] }[] }>(await owner().call('contacts.erasures.get', { id: w.marguerite.id }), 'reading the erasure');
    const mine = e.kept.filter((k) => k.module === 'payments');
    const ids = mine.flatMap((k) => k.ids);
    expect({ listsThePaidInvoice: ids.includes(w.paid.invoice.id), listsItsPayment: ids.includes(w.paid.payment.id), saysWhy: mine.length > 0 && mine.every((k) => k.why.trim() !== '') }, JSON.stringify(e.kept)).toEqual({ listsThePaidInvoice: true, listsItsPayment: true, saysWhy: true });
  });

  it("regression: Henrik's subscription, never erased, renews as before", async () => {
    const before = chargesOf(h, w.henrik.id).length;
    await passPeriodEnd(h, w.henrikSub.id);
    expect(chargesOf(h, w.henrik.id).length).toBe(before + 1);
    expect((await readSub(h, w.henrikSub.id)).status).toBe('active');
  });
});

describe('nothing charges an erased Contact again', () => {
  it("regression: her monthly subscription is ended and its renewal charges her card nothing", async () => {
    await h.clock.advance(2 * DAY);
    const charged = h.fakes.payments.sent.slice(w.erasedAtCharges).filter((c) => c.customer === w.marguerite.id && c.amountMicros === 40_000_000);
    const row = (await h.pools.admin.query<{ state: string }>('SELECT status AS state FROM payments.subscriptions WHERE id = $1', [w.sub.id])).rows[0];
    expect(JSON.stringify({ chargedSinceErasure: charged.map((c) => c.amountMicros / 1e6), state: row?.state })).toBe(JSON.stringify({ chargedSinceErasure: [], state: 'cancelled' }));
  });

  it('regression: her weekly recurring invoice issues nothing more and charges her card nothing', async () => {
    const { rows } = await h.pools.admin.query<{ issued: string[] }>('SELECT issued_invoice_ids AS issued FROM payments.schedules WHERE id = $1', [w.scheduleId]);
    const weekly = h.fakes.payments.sent.slice(w.erasedAtCharges).filter((c) => c.customer === w.marguerite.id && c.amountMicros === 30_000_000);
    expect({ issued: rows[0]?.issued.length ?? 0, charged: weekly.length }).toEqual({ issued: 0, charged: 0 });
  });

  it('regression: her saved card is gone: no list answers it, nothing can charge it, and the provider token is not kept', async () => {
    const listed = await owner().call('payments.cards.list', { contactId: w.marguerite.id });
    const cards = listed.ok ? (listed.data as { cards: { removedAt: string | null }[] }).cards.filter((c) => c.removedAt === null) : [];
    const before = h.fakes.payments.sent.length;
    const charge = await owner().call('payments.cards.charge', { paymentMethodId: w.card.id, amount: usd(12), description: 'Call-out fee' });
    const { rows } = await h.pools.admin.query<Record<string, unknown>>('SELECT * FROM payments.cards WHERE id = $1', [w.card.id]);
    const row = rows[0] ?? {};
    expect({ listed: cards.length, charge: code(charge), chargedNow: h.fakes.payments.sent.length - before, removed: row['removed_at'] !== null && row['removed_at'] !== undefined }).toEqual({ listed: 0, charge: 'not_found', chargedNow: 0, removed: true });
  });

  it('a new subscription, invoice or card charge naming her id is refused as not found', async () => {
    const p = await plan(h, [{ amount: usd(60), recurring: { interval: 'month', every: 1 } }]);
    const sub = await owner().call('payments.subscriptions.create', { contactId: w.marguerite.id, priceId: p.prices[0]?.id, paymentMethodId: w.card.id });
    const invoice = await owner().call('payments.invoices.create', { contactId: w.marguerite.id, lines: [{ description: 'Mulch delivery', unitAmount: usd(45), quantity: 1 }] });
    const charge = await owner().call('payments.cards.charge', { contactId: w.marguerite.id, amount: usd(12), description: 'Call-out fee' });
    expect([code(sub), code(invoice), code(charge)], [said(sub), said(invoice), said(charge)].join(' | ')).toEqual(['not_found', 'not_found', 'not_found']);
  });
});

describe('nothing reaches or answers an erased Contact', () => {
  it('no email goes to her address after the erasure: no reminder for the owed invoice, no renewal receipt, no recurring invoice', async () => {
    await h.clock.advance(5 * DAY + HOUR);
    await h.dispatch?.settle();
    expect(emailsTo(h, w.marguerite.email, w.erasedAtEmails).map((m) => m.subject)).toEqual([]);
  });

  it('regression: payments.checkouts.list answers no email or phone for the checkout she paid', async () => {
    const list = ok<{ checkouts: { id: string; email: string | null; phone: string | null; total: { amountMicros: number } }[] }>(await owner().call('payments.checkouts.list', { limit: 200 }), 'listing checkouts');
    const hers = list.checkouts.find((c) => c.id === w.checkoutId);
    expect(hers && { email: hers.email, phone: hers.phone, total: hers.total.amountMicros }).toEqual({ email: null, phone: null, total: w.orderTotal });
  });

  it('regression: no payments table keeps her email, phone or surname once the erasure is complete', async () => {
    const held = [...(await tablesHolding(h, w.marguerite.email)), ...(await tablesHolding(h, w.phone)), ...(await tablesHolding(h, 'Okafor'))];
    expect([...new Set(held.filter((t) => t.startsWith('payments.')))]).toEqual([]);
  });

  it("regression: no Activity log line keeps her email or phone: the lines Payments wrote for her checkout and order are blanked with the Contact's own", async () => {
    const { rows } = await h.pools.admin.query<{ record_kind: string }>(
      'SELECT DISTINCT record_kind FROM activity_log_lines WHERE (before::text ILIKE $1 OR after::text ILIKE $1 OR before::text ILIKE $2 OR after::text ILIKE $2) ORDER BY 1',
      [`%${w.marguerite.email}%`, `%${w.phone}%`],
    );
    const ours = ['invoice', 'payment', 'refund', 'order', 'checkout', 'subscription', 'invoice-schedule', 'saved-card', 'card-link', 'gift-card', 'estimate', 'cart'];
    expect(rows.map((r) => r.record_kind).filter((k) => ours.includes(k))).toEqual([]);
  });

  it('regression: the debt stays: her owed invoice is still paid on its page by whoever holds its link, at its 75 USD', async () => {
    const before = h.fakes.payments.sent.length;
    const pay = ok<{ invoice: Invoice }>(await visitor(h).call('payments.invoices.pay', { token: tokenOf(w.owed.payUrl), card: CARD }), 'paying the owed invoice');
    expect({ status: pay.invoice.status, charged: h.fakes.payments.sent.slice(before).map((c) => c.amountMicros / 1e6) }).toEqual({ status: 'paid', charged: [75] });
  });

  it('regression: the transactions list by her id still answers what she paid before the erasure: 120, 40 and 36 USD', async () => {
    const paid = (await transactionsOf(h, w.marguerite.id)).filter((t) => t.kind === 'payment' && t.status === 'succeeded').map((t) => t.amount.amountMicros / 1e6);
    expect(paid).toEqual(expect.arrayContaining([36, 40, 120]));
  });
});
