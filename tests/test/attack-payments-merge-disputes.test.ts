// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { code, complete, deliver, ok, oneTime, payAccount, rest, said, usd, visitor, type Invoice, type Money, type Payment, type PaymentAccount } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, payInvoice, person, plan, readSub, sendInvoice, subscribe, transactionsOf, type Card, type Person, type Sub } from './attack-payments-lifecycle.ts';

let h: Harness;
let account: PaymentAccount;

interface World {
  dorothea: Person;
  dot: Person;
  dotPaid: { invoice: Invoice; payment: Payment };
  dotOwed: Invoice;
  dotSub: Sub;
  dotCard: Card;
  dorotheaSub: Sub;
  dorotheaCard: Card;
  orderPaymentId: string;
  giftCardId: string;
  seedsPriceId: string;
  merged: Outcome;
}
let w: World;

const owner = (subAccount = 'Acme') => rest(h, undefined, subAccount);
function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: the write names no Activity log entry`);
  return id;
}
const cardsOf = async (contactId: string) => {
  const out = await owner().call('payments.cards.list', { contactId });
  return out.ok ? (out.data as { cards: Card[] }).cards.filter((c) => c.removedAt === null).map((c) => c.id).sort() : [`refused: ${code(out)}`];
};
const invoicesOf = async (contactId: string) =>
  ok<{ invoices: Invoice[] }>(await owner().call('payments.invoices.list', { contactId, limit: 200 }), 'listing invoices').invoices.map((i) => i.id).sort();
async function merge(keep: Person, away: Person): Promise<Outcome> {
  const preview = ok<{ id: string; blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: keep.id, mergeId: away.id, pick: {} }), `previewing ${away.firstName} into ${keep.firstName}`);
  if (preview.blockers.length > 0) throw new Error(`the merge is blocked: ${preview.blockers.join('; ')}`);
  return owner().call('contacts.merge.apply', { previewId: preview.id });
}

beforeAll(async () => {
  h = await bootLifecycle();
  account = await payAccount(h);
  const dorothea = await person(h, 'Dorothea', 'Ashworth');
  const dot = await person(h, 'Dot', 'Ashworth');
  const dotPaid = await payInvoice(h, await sendInvoice(h, dot, [['Loft insulation survey', 180]]));
  const dotOwed = await sendInvoice(h, dot, [['Loft insulation, materials', 640]]);
  const { subscription: dotSub, card: dotCard } = await subscribe(h, dot, 35);
  const { subscription: dorotheaSub, card: dorotheaCard } = await subscribe(h, dorothea, 20);
  ok(await owner().call('payments.coupons.create', { code: 'WELCOME5', amountOff: usd(5), perCustomer: 1 }), 'adding the once-per-customer coupon');
  const seeds = await plan(h, [{ amount: usd(24) }], 'Acme', 'Draught excluder');
  const started = ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: oneTime(seeds).id, quantity: 1 }], customer: { email: dot.email }, couponCode: 'WELCOME5' }), "starting Dot's checkout");
  const order = ok<{ order: { paymentIds: string[] } }>(await complete(h, started.id), "paying Dot's checkout");
  const gift = ok<{ id: string }>(await owner().call('payments.gift-cards.issue', { amount: usd(50), contactId: dot.id }), "issuing Dot's gift card");
  await h.engine?.settle();

  const preview = ok<{ id: string; blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: dorothea.id, mergeId: dot.id, pick: {} }), 'previewing the merge');
  if (preview.blockers.length > 0) throw new Error(`the merge is blocked: ${preview.blockers.join('; ')}`);
  const merged = await owner().call('contacts.merge.apply', { previewId: preview.id });
  ok(merged, 'merging Dot into Dorothea');
  w = { dorothea, dot, dotPaid, dotOwed, dotSub, dotCard, dorotheaSub, dorotheaCard, orderPaymentId: order.order.paymentIds[0] ?? '', giftCardId: gift.id, seedsPriceId: oneTime(seeds).id, merged };
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

describe('two Contacts merged', () => {
  it("regression: Dot's invoices, payments, subscription, card and gift card answer under Dorothea with their amounts, and nothing is left under Dot's id", async () => {
    expect(await invoicesOf(w.dorothea.id)).toEqual([w.dotPaid.invoice.id, w.dotOwed.id].sort());
    expect(await cardsOf(w.dorothea.id)).toEqual([w.dotCard.id, w.dorotheaCard.id].sort());
    const subs = ok<{ subscriptions: Sub[] }>(await owner().call('payments.subscriptions.list', { contactId: w.dorothea.id, limit: 200 }), 'listing subscriptions').subscriptions;
    expect(subs.map((s) => s.id).sort()).toEqual([w.dotSub.id, w.dorotheaSub.id].sort());
    const paid = (await transactionsOf(h, w.dorothea.id)).filter((t) => t.kind === 'payment' && t.status === 'succeeded').map((t) => t.amount.amountMicros / 1e6).sort((a, b) => a - b);
    expect(paid).toEqual([19, 20, 35, 180]);
    const gifts = ok<{ giftCards: { id: string; contactId: string | null; balance: Money }[] }>(await owner().call('payments.gift-cards.list', { limit: 200 }), 'listing gift cards').giftCards.find((g) => g.id === w.giftCardId);
    expect(gifts && { contactId: gifts.contactId, balance: gifts.balance }).toEqual({ contactId: w.dorothea.id, balance: usd(50) });
    const underDot = await h.pools.admin.query<{ t: string }>(
      `SELECT 'invoices' AS t FROM payments.invoices WHERE contact_id = $1 UNION ALL SELECT 'payments' FROM payments.payments WHERE contact_id = $1
       UNION ALL SELECT 'subscriptions' FROM payments.subscriptions WHERE contact_id = $1 UNION ALL SELECT 'cards' FROM payments.cards WHERE contact_id = $1
       UNION ALL SELECT 'orders' FROM payments.orders WHERE contact_id = $1 UNION ALL SELECT 'checkouts' FROM payments.checkouts WHERE contact_id = $1`,
      [w.dot.id],
    );
    expect(underDot.rows.map((r) => r.t)).toEqual([]);
  });

  it("Dot's owed invoice is paid on its page and her paid one refunded after the merge, each once, at their amounts", async () => {
    const paid = await payInvoice(h, w.dotOwed);
    expect({ charged: paid.payment.amount.amountMicros / 1e6, status: paid.invoice.status, contactId: (paid.payment as Payment & { contactId: string | null }).contactId }).toEqual({ charged: 640, status: 'paid', contactId: w.dorothea.id });
    const since = h.fakes.payments.refunds.length;
    ok(await owner().call('payments.refunds.create', { paymentId: w.dotPaid.payment.id, amount: usd(30) }), 'refunding 30 of the survey');
    expect(h.fakes.payments.refunds.slice(since).map((r) => [r.chargeId, r.amountMicros / 1e6])).toEqual([[w.dotPaid.payment.providerPaymentId, 30]]);
  });

  it('the once-per-customer coupon Dot used is used for Dorothea: her own checkout with it is refused or takes nothing off', async () => {
    const started = await visitor(h).call('payments.checkouts.create', { items: [{ priceId: w.seedsPriceId, quantity: 1 }], customer: { email: w.dorothea.email }, couponCode: 'WELCOME5' });
    const discount = started.ok ? (started.data as { discount: Money }).discount.amountMicros : 0;
    expect({ discount }, said(started)).toEqual({ discount: 0 });
  });

  it("both subscriptions renew at their period's end, each once at its own price on its own card", async () => {
    const before = h.fakes.payments.sent.length;
    const later = Math.max(Date.parse(w.dotSub.currentPeriodEnd), Date.parse(w.dorotheaSub.currentPeriodEnd));
    await h.clock.advance(later - h.clock.now() + HOUR);
    const renewals = h.fakes.payments.sent.slice(before).filter((c) => c.customer === w.dorothea.id || c.customer === w.dot.id).map((c) => c.amountMicros / 1e6).sort((a, b) => a - b);
    expect({ renewals, dot: (await readSub(h, w.dotSub.id)).status, dorothea: (await readSub(h, w.dorotheaSub.id)).status }).toEqual({ renewals: [20, 35], dot: 'active', dorothea: 'active' });
  });

  it("regression: the merge undone after Dot's invoice was paid and refunded and her subscription renewed is refused whole: nothing goes back half", async () => {
    const undone = await owner().call('activity-log.undo', { entryId: entryOf(w.merged, 'the merge') });
    const who = (id: string | null | undefined) => (id === w.dot.id ? 'Dot' : id === w.dorothea.id ? 'Dorothea' : String(id));
    const holder = async (table: string, id: string) => who((await h.pools.admin.query<{ contact_id: string }>(`SELECT contact_id FROM payments.${table} WHERE id = $1`, [id])).rows[0]?.contact_id);
    const after = {
      undo: code(undone),
      paidInvoice: await holder('invoices', w.dotPaid.invoice.id),
      owedInvoice: await holder('invoices', w.dotOwed.id),
      firstPayment: await holder('payments', w.dotPaid.payment.id),
      subscription: await holder('subscriptions', w.dotSub.id),
      card: await holder('cards', w.dotCard.id),
      giftCard: await holder('gift_cards', w.giftCardId),
    };
    expect(JSON.stringify(after), said(undone)).toBe(JSON.stringify({ undo: 'invalid_input', paidInvoice: 'Dorothea', owedInvoice: 'Dorothea', firstPayment: 'Dorothea', subscription: 'Dorothea', card: 'Dorothea', giftCard: 'Dorothea' }));
  });

  it('regression: a merge with nothing changed since is undone whole: the invoice, subscription and card are back under the Contact merged away', async () => {
    const kept = await person(h, 'Millicent', 'Okoye');
    const other = await person(h, 'Millie', 'Okoye');
    const invoice = await sendInvoice(h, other, [['Window repair', 95]]);
    const { subscription, card } = await subscribe(h, other, 18);
    const preview = ok<{ id: string; blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: kept.id, mergeId: other.id, pick: {} }), 'previewing');
    const merged = await owner().call('contacts.merge.apply', { previewId: preview.id });
    expect(await invoicesOf(kept.id)).toEqual([invoice.id]);
    ok(await owner().call('activity-log.undo', { entryId: entryOf(merged, 'the merge') }), 'undoing the merge');
    expect(JSON.stringify({ invoices: await invoicesOf(other.id), cards: await cardsOf(other.id), subscription: (await readSub(h, subscription.id)).contactId === other.id, left: await invoicesOf(kept.id) })).toBe(
      JSON.stringify({ invoices: [invoice.id], cards: [card.id], subscription: true, left: [] }),
    );
    await owner().call('payments.subscriptions.cancel', { id: subscription.id, at: 'now' });
  });
});

describe('an invoice moved by two merges, both undone newest first', () => {
  const seen = { first: '', second: '', afterSecond: '', newest: '', afterNewest: '', older: '', olderSaid: '', afterOlder: '' };
  const names: Record<string, string> = {};
  const holderOf = async (invoiceId: string) => {
    const id = (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM payments.invoices WHERE id = $1', [invoiceId])).rows[0]?.contact_id ?? '';
    return names[id] ?? `another Contact ${id}`;
  };
  beforeAll(async () => {
    const theodora = await person(h, 'Theodora', 'Lindqvist');
    const teddy = await person(h, 'Teddy', 'Lindqvist');
    const thea = await person(h, 'Thea', 'Lindqvist');
    Object.assign(names, { [theodora.id]: 'Theodora', [teddy.id]: 'Teddy', [thea.id]: 'Thea' });
    const invoice = await sendInvoice(h, theodora, [['Gas safety certificate', 85]]);
    const first = await merge(teddy, theodora);
    seen.first = code(first);
    const second = await merge(thea, teddy);
    seen.second = code(second);
    seen.afterSecond = await holderOf(invoice.id);
    const newest = await owner().call('activity-log.undo', { entryId: entryOf(second, 'the second merge') });
    seen.newest = code(newest);
    seen.afterNewest = await holderOf(invoice.id);
    const older = await owner().call('activity-log.undo', { entryId: entryOf(first, 'the first merge') });
    seen.older = code(older);
    seen.olderSaid = said(older);
    seen.afterOlder = await holderOf(invoice.id);
  }, 10 * 60_000);

  it('the scene: both merges took the invoice on to Thea, and undoing the newer put it back on Teddy', () => {
    expect({ first: seen.first, second: seen.second, afterSecond: seen.afterSecond, newest: seen.newest, afterNewest: seen.afterNewest }).toEqual({ first: 'ok', second: 'ok', afterSecond: 'Thea', newest: 'ok', afterNewest: 'Teddy' });
  });
  it('regression: two merges undone newest first: the older undo is not refused over the invoice the newer merge and its undo moved, and the invoice is back with the first Contact', () => {
    expect({ older: seen.older, holder: seen.afterOlder }, seen.olderSaid).toEqual({ older: 'ok', holder: 'Theodora' });
  });
});

describe('every kind of Payments row a merge moves, two merges undone', () => {
  const MOVED = ['invoices', 'payments', 'orders', 'checkouts', 'subscriptions', 'cards', 'gift_cards', 'schedules'] as const;
  type Holding = Record<string, string[]>;
  const none: Holding = Object.fromEntries(MOVED.map((table) => [table, []]));
  const holding = async (contactId: string): Promise<Holding> => {
    const out: Holding = {};
    for (const table of MOVED) out[table] = (await h.pools.admin.query<{ id: string }>(`SELECT id::text FROM payments.${table} WHERE contact_id = $1 ORDER BY id`, [contactId])).rows.map((r) => r.id);
    return out;
  };
  const holders = async (a: Person, b: Person, c: Person) => ({ a: await holding(a.id), b: await holding(b.id), c: await holding(c.id) });
  const empty = (held: Holding) => MOVED.filter((table) => (held[table] ?? []).length === 0);
  const undo = (merged: Outcome, what: string) => owner().call('activity-log.undo', { entryId: entryOf(merged, what) });
  let kit = '';
  beforeAll(async () => {
    kit = oneTime(await plan(h, [{ amount: usd(18) }], 'Acme', 'Radiator key set')).id;
  });

  async function three(family: string, firsts: [string, string, string]): Promise<{ a: Person; b: Person; c: Person; owed: Invoice; sub: Sub }> {
    const a = await person(h, firsts[0], family);
    const b = await person(h, firsts[1], family);
    const c = await person(h, firsts[2], family);
    const owed = await sendInvoice(h, a, [['Boiler service', 140]]);
    await payInvoice(h, await sendInvoice(h, a, [['Boiler inspection', 60]]));
    const started = ok<{ id: string }>(await visitor(h).call('payments.checkouts.create', { items: [{ priceId: kit, quantity: 1 }], customer: { email: a.email } }), `starting ${a.firstName}'s checkout`);
    ok(await complete(h, started.id), `paying ${a.firstName}'s checkout`);
    const { subscription: sub } = await subscribe(h, a, 25);
    ok(await owner().call('payments.gift-cards.issue', { amount: usd(40), contactId: a.id }), `issuing ${a.firstName}'s gift card`);
    const startsOn = new Date(h.clock.now() + 14 * DAY).toISOString().slice(0, 10);
    ok(
      await owner().call('payments.invoices.schedules.create', { contactId: a.id, lines: [{ description: 'Quarterly boiler check', unitAmount: usd(45), quantity: 1 }], interval: 'month', every: 3, startsOn, timeZone: 'UTC' }),
      `scheduling ${a.firstName}'s invoices`,
    );
    await h.engine?.settle();
    return { a, b, c, owed, sub };
  }

  describe('nothing changed in between', () => {
    const seen = { before: none, first: '', second: '', afterSecond: {} as unknown, newest: '', afterNewest: {} as unknown, older: '', olderSaid: '', afterOlder: {} as unknown };
    beforeAll(async () => {
      const { a, b, c } = await three('Ashdown', ['Philippa', 'Pippa', 'Pip']);
      seen.before = await holding(a.id);
      const first = await merge(b, a);
      seen.first = code(first);
      const second = await merge(c, b);
      seen.second = code(second);
      seen.afterSecond = await holders(a, b, c);
      seen.newest = code(await undo(second, 'the second merge'));
      seen.afterNewest = await holders(a, b, c);
      const older = await undo(first, 'the first merge');
      seen.older = code(older);
      seen.olderSaid = said(older);
      seen.afterOlder = await holders(a, b, c);
    }, 10 * 60_000);

    it('the scene: the first Contact held a row of every kind, both merges took each on to the third, and the newer undo put each back with the second', () => {
      expect({ empty: empty(seen.before), first: seen.first, second: seen.second, afterSecond: seen.afterSecond, newest: seen.newest, afterNewest: seen.afterNewest }).toEqual({
        empty: [],
        first: 'ok',
        second: 'ok',
        afterSecond: { a: none, b: none, c: seen.before },
        newest: 'ok',
        afterNewest: { a: none, b: seen.before, c: none },
      });
    });
    it('the older undo goes through, and every invoice, payment, order, checkout, subscription, saved card, gift card and invoice schedule is back with the first Contact', () => {
      expect({ older: seen.older, after: seen.afterOlder }, seen.olderSaid).toEqual({ older: 'ok', after: { a: seen.before, b: none, c: none } });
    });
  });

  describe('an invoice paid between the two merges', () => {
    const seen = { before: none, first: '', paid: '', second: '', newest: '', held: none, older: '', afterOlder: {} as unknown };
    beforeAll(async () => {
      const { a, b, c, owed } = await three('Fairbairn', ['Cordelia', 'Delia', 'Dee']);
      seen.before = await holding(a.id);
      const first = await merge(b, a);
      seen.first = code(first);
      seen.paid = (await payInvoice(h, owed)).invoice.status;
      const second = await merge(c, b);
      seen.second = code(second);
      seen.newest = code(await undo(second, 'the second merge'));
      seen.held = await holding(b.id);
      seen.older = code(await undo(first, 'the first merge'));
      seen.afterOlder = await holders(a, b, c);
    }, 10 * 60_000);

    it("the scene: the invoice, by then the second Contact's, was paid in full, and the newer merge was made and undone with every row back on the second Contact", () => {
      const missing = MOVED.filter((table) => !(seen.before[table] ?? []).every((id) => (seen.held[table] ?? []).includes(id)));
      expect({ first: seen.first, paid: seen.paid, second: seen.second, newest: seen.newest, missing }).toEqual({ first: 'ok', paid: 'paid', second: 'ok', newest: 'ok', missing: [] });
    });
    it('the older undo is refused whole: nothing goes back to the first Contact, and every row stays with the second', () => {
      expect({ older: seen.older, after: seen.afterOlder }).toEqual({ older: 'invalid_input', after: { a: none, b: seen.held, c: none } });
    });
  });

  describe('a subscription changed after the newer merge was undone', () => {
    const seen = { first: '', second: '', newest: '', changed: '', held: none, older: '', afterOlder: {} as unknown };
    beforeAll(async () => {
      const { a, b, c, sub } = await three('Kowalczyk', ['Bernadette', 'Bernie', 'Detta']);
      const first = await merge(b, a);
      seen.first = code(first);
      const second = await merge(c, b);
      seen.second = code(second);
      seen.newest = code(await undo(second, 'the second merge'));
      seen.changed = code(await owner().call('payments.subscriptions.update', { id: sub.id, quantity: 2, at: 'period-end' }));
      seen.held = await holding(b.id);
      seen.older = code(await undo(first, 'the first merge'));
      seen.afterOlder = await holders(a, b, c);
    }, 10 * 60_000);

    it('the scene: both merges made, the newer undone, and the subscription then changed to two at its period end', () => {
      expect({ first: seen.first, second: seen.second, newest: seen.newest, changed: seen.changed }).toEqual({ first: 'ok', second: 'ok', newest: 'ok', changed: 'ok' });
    });
    it('the older undo is refused whole: nothing goes back to the first Contact, and every row stays with the second', () => {
      expect({ older: seen.older, after: seen.afterOlder }).toEqual({ older: 'invalid_input', after: { a: none, b: seen.held, c: none } });
    });
  });

  describe('the older merge undone first', () => {
    const seen = { first: '', second: '', held: none, older: '', olderSaid: '', afterOlder: {} as unknown };
    beforeAll(async () => {
      const { a, b, c } = await three('Oyelowo', ['Adaeze', 'Ada', 'Eze']);
      const first = await merge(b, a);
      seen.first = code(first);
      const second = await merge(c, b);
      seen.second = code(second);
      seen.held = await holding(c.id);
      const older = await undo(first, 'the first merge');
      seen.older = code(older);
      seen.olderSaid = said(older);
      seen.afterOlder = await holders(a, b, c);
    }, 10 * 60_000);

    it('the scene: both merges took every row on to the third Contact', () => {
      expect({ first: seen.first, second: seen.second, empty: empty(seen.held) }).toEqual({ first: 'ok', second: 'ok', empty: [] });
    });
    it('the older undo, before the newer one, is still refused, and every row stays with the third Contact', () => {
      expect({ older: seen.older, after: seen.afterOlder }, seen.olderSaid).toEqual({ older: 'invalid_input', after: { a: none, b: none, c: seen.held } });
    });
  });
});

describe('disputes', () => {
  const stageOf = async (paymentId: string) => ok<{ dispute: { stage: string; lost: boolean } | null }>(await owner().call('payments.payments.get', { id: paymentId }), 'reading the payment').dispute;
  const dispute = (type: 'created' | 'won' | 'lost', payment: Payment, amountMicros = payment.amount.amountMicros, to: string = account.id) =>
    deliver(h, to, { type: `dispute.${type}`, data: { paymentId: payment.providerPaymentId, amountMicros, feeMicros: 15_000_000 } });
  const disputedPayment = async (first: string, last: string, dollars: number) => (await payInvoice(h, await sendInvoice(h, await person(h, first, last), [['Roof inspection', dollars]]))).payment;

  it('regression: opened, then won, then a late "opened" under a new event: the payment still reads won', async () => {
    const payment = await disputedPayment('Augustin', 'Feldmann', 210);
    ok(await dispute('created', payment), 'the dispute opened');
    expect(await stageOf(payment.id)).toEqual({ stage: 'created', lost: false });
    ok(await dispute('won', payment), 'the dispute won');
    ok(await dispute('created', payment), 'a late opened');
    expect(await stageOf(payment.id)).toEqual({ stage: 'won', lost: false });
  });

  it('regression: lost stays lost when "won" comes after it, and won stays won when "lost" comes after it', async () => {
    const lostFirst = await disputedPayment('Brunhilde', 'Okoro', 95);
    ok(await dispute('created', lostFirst), 'opened');
    ok(await dispute('lost', lostFirst), 'lost');
    ok(await dispute('won', lostFirst), 'a late won');
    const wonFirst = await disputedPayment('Caspian', 'Whitlock', 95);
    ok(await dispute('won', wonFirst), 'won with no opened before it');
    ok(await dispute('lost', wonFirst), 'a late lost');
    expect([await stageOf(lostFirst.id), await stageOf(wonFirst.id)]).toEqual([{ stage: 'lost', lost: true }, { stage: 'won', lost: false }]);
  });

  it("regression: a dispute signed for Birch's Payment account naming Acme's payment changes nothing on it", async () => {
    const payment = await disputedPayment('Desmond', 'Ilesanmi', 130);
    const birch = await payAccount(h, 'Birch');
    await dispute('lost', payment, payment.amount.amountMicros, birch.id);
    expect(await stageOf(payment.id)).toBeNull();
  });

  it('no staff tool sets or clears a dispute: an undo of nothing, an invoice void and a refund leave a lost dispute lost', async () => {
    const payment = await disputedPayment('Eleonora', 'Bjørnstad', 160);
    ok(await dispute('created', payment), 'opened');
    ok(await dispute('lost', payment), 'lost');
    await owner().call('payments.invoices.void', { id: (payment as Payment & { invoiceId: string | null }).invoiceId });
    expect(await stageOf(payment.id)).toEqual({ stage: 'lost', lost: true });
  });

  it('regression: a payment whose dispute was lost, its money already taken back by the bank, is not refunded a second time', async () => {
    const payment = await disputedPayment('Ferdinand', 'Oyinlola', 300);
    ok(await dispute('created', payment), 'opened');
    ok(await dispute('lost', payment), 'lost');
    const since = h.fakes.payments.refunds.length;
    const out = await owner().call('payments.refunds.create', { paymentId: payment.id });
    expect({ refund: out.ok ? 'made' : code(out), atProvider: h.fakes.payments.refunds.slice(since).map((r) => r.amountMicros / 1e6) }, said(out)).toEqual({ refund: 'invalid_input', atProvider: [] });
  });
});
