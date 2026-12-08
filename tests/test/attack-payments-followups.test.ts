// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, code, monthly, ok, rest, said, tokenOf, usd, visitor, type Money, type Payment } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, declineFor, everyMonth, passPeriodEnd, person, plan, saveCard, subscribe, type Person, type Sub } from './attack-payments-lifecycle.ts';

interface OrderOut {
  id: string;
  status: string;
}
interface Placed {
  order: OrderOut;
}
interface Inv {
  id: string;
  status: string;
  total: Money;
  amountPaid: Money;
  amountRefunded: Money;
  amountRefunding: Money;
  amountDue: Money;
  payUrl: string;
  subscriptionId: string | null;
}
interface SubRead extends Sub {
  payments: (Payment & { invoiceId: string | null; subscriptionId: string | null })[];
  invoices: Inv[];
}
interface Txn {
  id: string;
  kind: string;
  amount: Money;
  refunded: Money | null;
  refunding: Money | null;
  refundable: Money | null;
  invoiceId: string | null;
}

let h: Harness;
let who: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Josephine', 'Aldridge');
  ok(await rest(h).call('payments.manual-methods.update', { methods: [{ method: 'cash', on: true, instructions: 'Pay at the counter when you collect.' }] }), 'switching cash on');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};
const pass = async (ms: number) => {
  await h.clock.advance(ms);
  await settle();
};
const orderNow = async (id: string) => ok<{ orders: OrderOut[] }>(await owner().call('payments.orders.list', { limit: 200 }), 'listing orders').orders.find((o) => o.id === id);
const readInvoice = async (id: string) => ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id) as Inv;
async function sentInvoice(description: string, dollars: number, contactId = who.id): Promise<Inv> {
  const made = ok<Inv>(await owner().call('payments.invoices.create', { contactId, lines: [line(description, dollars)] }), 'drafting');
  return ok<{ invoices: { invoice: Inv }[] }>(await owner().call('payments.invoices.send', { ids: [made.id], channels: ['email'] }), 'sending').invoices[0]?.invoice as Inv;
}
async function stocked(name: string, dollars: number, stock: number) {
  const made = await plan(h, [{ amount: usd(dollars) }], 'Acme', name);
  const withStock = ok<{ variants: { id: string }[] }>(await owner().call('payments.products.update', { id: made.id, options: [{ option: 'Size', values: ['Standard'] }], variants: [{ options: { Size: 'Standard' }, stock }] }), 'giving it stock');
  const variantId = withStock.variants[0]?.id ?? '';
  const stockNow = async () => ok<{ variants: { stock: number | null }[] }>(await owner().call('payments.products.get', { id: made.id }), 'reading its stock').variants[0]?.stock;
  return { priceId: made.prices[0]?.id ?? '', variantId, stockNow };
}
async function cashOrder(item: { priceId: string; variantId: string }, quantity: number, email: string): Promise<Placed> {
  const id = ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: item.priceId, variantId: item.variantId, quantity }], customer: { email } }), 'starting the checkout').id;
  return ok<Placed>(await visitor(h).call('payments.checkouts.complete', { id, method: 'cash' }), 'placing the cash order');
}

describe('an order to be paid by hand whose stock is given back', () => {
  it('regression: goes by the release days as they stand when its day comes: placed under 2 days and raised to 5 by staff while it waits (a change by an assistant waits for a person), it still holds its stock at 3 days and gives it back by 6; marked unpaid after that, it gives no stock back a second time and can no longer be marked paid', async () => {
    const urn = await stocked('Tea urn', 85, 3);
    const set = await owner().call('payments.manual-methods.update', { releaseAfterDays: 2 });
    try {
      const placed = await cashOrder(urn, 1, 'tobias.greenhalgh@example.com');
      await pass(DAY);
      const atOne = await urn.stockNow();
      const asked = await mcp().call('payments.manual-methods.update', { releaseAfterDays: 5 });
      const raised = await owner().call('payments.manual-methods.update', { releaseAfterDays: 5 });
      const read = ok<{ releaseAfterDays: number }>(await cli().call('payments.manual-methods.get', {}), 'reading the days over the CLI').releaseAfterDays;
      await pass(2 * DAY);
      const atThree = await urn.stockNow();
      await pass(3 * DAY);
      const atSix = { stock: await urn.stockNow(), status: (await orderNow(placed.order.id))?.status };
      const unpaid = await owner().call('payments.orders.mark-unpaid', { id: placed.order.id });
      await settle();
      const afterUnpaid = await urn.stockNow();
      const paidAfter = await owner().call('payments.orders.mark-paid', { id: placed.order.id });
      const bad = [await owner().call('payments.manual-methods.update', { releaseAfterDays: 0 }), await owner().call('payments.manual-methods.update', { releaseAfterDays: 366 })];
      expect(JSON.stringify({ set: code(set), atOne, asked: code(asked), raised: code(raised), read, atThree, atSix, unpaid: code(unpaid), afterUnpaid, paidAfter: paidAfter.ok, stockThen: await urn.stockNow(), bad: bad.map(code) }), [set, raised, unpaid, paidAfter].map(said).join(' | ').slice(0, 1200)).toBe(
        JSON.stringify({ set: 'ok', atOne: 2, asked: 'approval_required', raised: 'ok', read: 5, atThree: 2, atSix: { stock: 3, status: 'unpaid' }, unpaid: 'ok', afterUnpaid: 3, paidAfter: false, stockThen: 3, bad: ['invalid_input', 'invalid_input'] }),
      );
    } finally {
      await owner().call('payments.manual-methods.update', { releaseAfterDays: 7 });
    }
  });

  it('regression: of two of a product: marked paid twice at once after the release, it takes its two back once and is paid once; with one of them sold meanwhile it is refused naming the line and takes neither', async () => {
    const lamp = await stocked('Anglepoise lamp', 120, 2);
    const vase = await stocked('Studio vase', 64, 2);
    const both = await cashOrder(lamp, 2, 'henrietta.lockyer@example.com');
    const short = await cashOrder(vase, 2, 'rupert.fanshawe@example.com');
    await pass(8 * DAY);
    const released = [await lamp.stockNow(), await vase.stockNow()];
    const other = ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: vase.priceId, variantId: vase.variantId, quantity: 1 }], customer: { email: 'minerva.castleton@example.com' } }), "someone else's checkout").id;
    ok(await visitor(h).call('payments.checkouts.complete', { id: other, card: CARD }), 'someone else buying one vase by card');
    const twice = await Promise.all([owner().call('payments.orders.mark-paid', { id: both.order.id }), owner().call('payments.orders.mark-paid', { id: both.order.id })]);
    const late = await owner().call('payments.orders.mark-paid', { id: short.order.id });
    await settle();
    const paidEvents = (await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = 'payments.order.paid' AND data::text LIKE '%' || $1 || '%'", [both.order.id])).rows[0]?.n;
    expect(
      JSON.stringify({ released, anyInternal: twice.some((o) => code(o) === 'internal'), won: twice.filter((o) => o.ok).length >= 1, lamps: await lamp.stockNow(), lampOrder: (await orderNow(both.order.id))?.status, paidEvents, late: code(late), named: !late.ok && /Studio vase/.test(JSON.stringify(late.error)), vases: await vase.stockNow(), vaseOrder: (await orderNow(short.order.id))?.status }),
      [...twice, late].map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ released: [2, 2], anyInternal: false, won: true, lamps: 0, lampOrder: 'paid', paidEvents: 1, late: 'invalid_input', named: true, vases: 1, vaseOrder: 'unpaid' }));
  });
});

describe("an erased Contact's saved cards at the provider", () => {
  const cardsOf = async (contactId: string) => (await h.pools.admin.query<{ waiting: boolean; tries: number }>('SELECT detach_token IS NOT NULL AS waiting, coalesce(detach_tries, 0)::int AS tries FROM payments.cards WHERE contact_id = $1 ORDER BY id', [contactId])).rows;
  const tokensOf = async (ids: string[]) => (await h.pools.admin.query<{ provider_token: string | null }>('SELECT provider_token FROM payments.cards WHERE id = ANY($1::uuid[])', [ids])).rows.map((r) => r.provider_token);

  it("regression: are removed there once each, soon after the erasure and never again; another Contact's card is not asked for, and still pays their invoice", async () => {
    const leaver = await person(h, 'Ignatius', 'Fairclough');
    const stayer = await person(h, 'Dorothea', 'Winslow');
    const first = await saveCard(h, leaver.id);
    const second = await saveCard(h, leaver.id);
    const kept = await saveCard(h, stayer.id);
    const [a, b] = await tokensOf([first.id, second.id]);
    const mark = h.fakes.payments.detachedCards.length;
    ok(await owner().call('contacts.erase', { id: leaver.id }), 'erasing the Contact');
    const rowsAtOnce = await cardsOf(leaver.id);
    const detachedAtOnce = h.fakes.payments.detachedCards.length - mark;
    const atOnce = { cards: rowsAtOnce.length, waitingOrRemoved: rowsAtOnce.filter((c) => !c.waiting).length <= detachedAtOnce };
    await pass(10 * 60_000);
    const soon = h.fakes.payments.detachedCards.slice(mark).map((d) => d.card);
    await pass(DAY);
    await pass(8 * DAY);
    const later = h.fakes.payments.detachedCards.slice(mark).map((d) => d.card);
    const invoice = await sentInvoice('Garden design visit', 75, stayer.id);
    const charged = await owner().call('payments.invoices.pay', { id: invoice.id, paymentMethodId: kept.id });
    expect(
      JSON.stringify({ atOnce, soon: soon.length, hers: [a, b].every((t) => typeof t === 'string' && soon.includes(t)), later: later.length, waiting: (await cardsOf(leaver.id)).map((c) => c.waiting), stayerWaiting: (await cardsOf(stayer.id)).map((c) => c.waiting), charged: code(charged) }),
      `${JSON.stringify({ a, b, later })} | ${said(charged)}`.slice(0, 900),
    ).toBe(JSON.stringify({ atOnce: { cards: 2, waitingOrRemoved: true }, soon: 2, hers: true, later: 2, waiting: [false, false], stayerWaiting: [false], charged: 'ok' }));
  });

  it('regression: are asked for again when the provider gives no answer, and removed once when it answers: nothing is counted removed while it is silent, and one removal is recorded after', async () => {
    const leaver = await person(h, 'Lavinia', 'Postlethwaite');
    await saveCard(h, leaver.id);
    const recorded = h.fakes.payments.detachedCards as unknown as { push: (...items: unknown[]) => number };
    const push = recorded.push.bind(recorded);
    const mark = h.fakes.payments.detachedCards.length;
    let asked = 0;
    recorded.push = () => {
      asked++;
      throw new Error('The payment provider did not answer in time.');
    };
    let silent: { asked: boolean; removed: number; waiting: boolean[]; tried: boolean };
    try {
      ok(await owner().call('contacts.erase', { id: leaver.id }), 'erasing the Contact');
      await pass(10 * 60_000);
      await pass(2 * HOUR);
      const rows = await cardsOf(leaver.id);
      silent = { asked: asked >= 1, removed: h.fakes.payments.detachedCards.length - mark, waiting: rows.map((c) => c.waiting), tried: rows.every((c) => c.tries >= 1) };
    } finally {
      recorded.push = push;
    }
    await pass(DAY);
    await pass(DAY);
    const answered = { removed: h.fakes.payments.detachedCards.length - mark, waiting: (await cardsOf(leaver.id)).map((c) => c.waiting) };
    await pass(8 * DAY);
    expect(JSON.stringify({ silent, answered, later: h.fakes.payments.detachedCards.length - mark })).toBe(
      JSON.stringify({ silent: { asked: true, removed: 0, waiting: [true], tried: true }, answered: { removed: 1, waiting: [false] }, later: 1 }),
    );
  });
});

describe('a refund whose answer was lost', () => {
  it('regression: is kept apart from what was refunded until the provider confirms it: 30.00 of 100.00 reads refunding with the invoice still paid, no more than the 70.00 left can be refunded, a 20.00 refund answered at once reads refunded beside it and alone comes off Received, and once the provider is asked again the 30.00 reads refunded too', async () => {
    const payer = await person(h, 'Marcellus', 'Thorne');
    const invoice = await sentInvoice('Loft conversion drawings', 100, payer.id);
    const paid = ok<{ payment: Payment }>(await visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD }), 'paying');
    const txn = async () => ok<{ transactions: Txn[] }>(await owner().call('payments.transactions.list', { invoiceId: invoice.id, kind: 'payment', limit: 200 }), 'listing its payment').transactions[0];
    const state = async () => {
      const i = await readInvoice(invoice.id);
      const t = await txn();
      const figures = ok<{ figures: { received: { totals: Money[] } } }>(await owner().call('payments.invoices.list', { contactId: payer.id, limit: 200 }), "reading the Contact's figures").figures;
      return { invoice: [cents(i.amountRefunded), cents(i.amountRefunding), i.status], payment: [cents(t?.refunded), cents(t?.refunding), cents(t?.refundable)], received: cents(figures.received.totals[0]) };
    };
    const mark = h.fakes.payments.refunds.length;
    const fake = h.fakes.payments;
    const refund = fake.refund.bind(fake);
    let silent = true;
    fake.refund = async (...asked) => {
      const made = await refund(...asked);
      if (silent) throw new Error('The payment provider did not answer in time.');
      return made;
    };
    let held: Outcome;
    let whileOut: Awaited<ReturnType<typeof state>>;
    let tooMuch: Outcome;
    let answered: Outcome;
    let withBoth: Awaited<ReturnType<typeof state>>;
    try {
      held = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(30) });
      silent = false;
      whileOut = await state();
      tooMuch = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(70.01) });
      answered = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(20) });
      withBoth = await state();
    } finally {
      fake.refund = refund;
    }
    await pass(HOUR);
    await pass(DAY);
    const confirmed = await state();
    expect(
      JSON.stringify({ held: held.ok ? (held.data as { refund: { status: string } }).refund.status : code(held), whileOut, tooMuch: code(tooMuch), answered: code(answered), withBoth, confirmed, back: h.fakes.payments.refunds.slice(mark).map((r) => r.amountMicros / 10_000) }),
      [held, tooMuch, answered].map(said).join(' | ').slice(0, 1200),
    ).toBe(
      JSON.stringify({
        held: 'pending',
        whileOut: { invoice: [0, 3000, 'paid'], payment: [0, 3000, 7000], received: 10000 },
        tooMuch: 'invalid_input',
        answered: 'ok',
        withBoth: { invoice: [2000, 3000, 'partly-refunded'], payment: [2000, 3000, 5000], received: 8000 },
        confirmed: { invoice: [5000, 0, 'partly-refunded'], payment: [5000, 0, 5000], received: 5000 },
        back: [3000, 2000],
      }),
    );
  });
});

describe("payments.subscriptions.get and a change of price's invoice", () => {
  const getSub = async (id: string, by = owner()) => ok<SubRead>(await by.call('payments.subscriptions.get', { id }), 'reading the subscription');
  const paidBy = (contactId: string, since = 0) => chargesOf(h, contactId).slice(since).map((c) => c.amountMicros / 10_000);

  it("regression: lists the invoice and its payment as the subscription's own once a dearer price is charged at once; the invoices and transactions lists find them by subscriptionId and not under another subscription; and the next renewal takes the new price once", async () => {
    const member = await person(h, 'Araminta', 'Colefax');
    const a = await subscribe(h, member, 30);
    const other = await subscribe(h, member, 15);
    const dearer = await plan(h, [everyMonth(usd(90))], 'Acme', 'Allotment share, double');
    await pass(10 * DAY);
    const changed = ok<{ proration: Inv | null }>(await owner().call('payments.subscriptions.update', { id: a.subscription.id, priceId: monthly(dearer).id }), 'moving to the dearer price now');
    const read = await getSub(a.subscription.id, mcp());
    const owed = changed.proration?.total.amountMicros ?? 0;
    const prorationPayment = read.payments.find((p) => p.invoiceId === changed.proration?.id);
    const byInvoices = (id: string) => owner().call('payments.invoices.list', { subscriptionId: id, limit: 200 });
    const byMoney = (id: string) => owner().call('payments.transactions.list', { subscriptionId: id, limit: 200 });
    const listed = ok<{ invoices: Inv[] }>(await byInvoices(a.subscription.id), 'invoices by subscription').invoices.map((i) => i.id);
    const money = ok<{ transactions: Txn[] }>(await byMoney(a.subscription.id), 'transactions by subscription').transactions;
    const others = [ok<{ invoices: Inv[] }>(await byInvoices(other.subscription.id), "the other's invoices").invoices.length, ok<{ transactions: Txn[] }>(await byMoney(other.subscription.id), "the other's transactions").transactions.filter((t) => t.invoiceId === changed.proration?.id).length];
    const foreign = await owner('Birch').call('payments.invoices.list', { subscriptionId: a.subscription.id, limit: 200 });
    const mark = chargesOf(h, member.id).length;
    await passPeriodEnd(h, a.subscription.id);
    await settle();
    const after = await getSub(a.subscription.id);
    expect(
      JSON.stringify({
        owed: owed > 0 && owed < 60_000_000,
        invoice: [read.invoices.map((i) => i.id).join() === changed.proration?.id, read.invoices[0]?.subscriptionId === a.subscription.id, read.invoices[0]?.status],
        payment: [prorationPayment?.amount.amountMicros === owed, prorationPayment?.subscriptionId === a.subscription.id, read.payments.length],
        listed: listed.join() === changed.proration?.id,
        money: [money.length, money.some((t) => t.invoiceId === changed.proration?.id)],
        others,
        foreign: foreign.ok ? (foreign.data as { invoices: unknown[] }).invoices.length : code(foreign),
        renewal: paidBy(member.id, mark).filter((c) => c === 9000),
        afterInvoices: after.invoices.length,
        status: after.status,
      }),
      JSON.stringify({ owed, payments: read.payments.map((p) => [cents(p.amount), p.invoiceId]), charged: paidBy(member.id, mark) }),
    ).toBe(JSON.stringify({ owed: true, invoice: [true, true, 'paid'], payment: [true, true, 2], listed: true, money: [2, true], others: [0, 0], foreign: 0, renewal: [9000], afterInvoices: 1, status: 'active' }));
  });

  it("regression: lists the invoice still owed when the card is declined for the difference, and its payment once it is paid on its page; that payment is no renewal: the period's end stays where it was", async () => {
    const member = await person(h, 'Peregrine', 'Whitlow');
    const a = await subscribe(h, member, 30);
    const dearer = await plan(h, [everyMonth(usd(90))], 'Acme', 'Allotment share, triple');
    await pass(10 * DAY);
    const stop = declineFor(h, member.id, 1);
    let changed: Outcome;
    try {
      changed = await owner().call('payments.subscriptions.update', { id: a.subscription.id, priceId: monthly(dearer).id });
    } finally {
      stop();
    }
    const proration = changed.ok ? (changed.data as { proration: Inv | null }).proration : null;
    const owing = await getSub(a.subscription.id);
    const paid = proration ? await visitor(h).call('payments.invoices.pay', { token: tokenOf(proration.payUrl), card: CARD }) : null;
    await settle();
    const after = await getSub(a.subscription.id, cli());
    expect(
      JSON.stringify({
        changed: code(changed),
        owing: [owing.invoices.length, owing.invoices[0]?.id === proration?.id, (owing.invoices[0]?.amountDue.amountMicros ?? 0) > 0, owing.payments.filter((p) => p.invoiceId === proration?.id && p.status === 'succeeded').length],
        paid: paid ? code(paid) : 'no invoice',
        after: [after.invoices[0]?.status, after.payments.filter((p) => p.invoiceId === proration?.id && p.status === 'succeeded').length, after.currentPeriodEnd === owing.currentPeriodEnd, after.status],
      }),
      [changed, ...(paid ? [paid] : [])].map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ changed: 'ok', owing: [1, true, true, 0], paid: 'ok', after: ['paid', 1, true, 'active'] }));
  });
});
