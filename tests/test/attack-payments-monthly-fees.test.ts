// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, accounts, code, deliver, ok, rest, said, tokenOf, usd, visitor, type Money, type Payment } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, chargesOf, person, saveCard, type Person } from './attack-payments-lifecycle.ts';

interface Line {
  kind: string;
  total: Money;
}
interface Part {
  dueOn: string;
  amount: Money;
  fee: Money;
  paid: Money;
  status: string;
}
interface Inv {
  id: string;
  number: string;
  status: string;
  lines: Line[];
  total: Money;
  amountPaid: Money;
  amountRefunded: Money;
  amountDue: Money;
  payUrl: string;
  paymentSchedule: Part[] | null;
  lateFee: { kind: string; every: { count: number; unit: string } | null } | null;
}
type Paid = Payment & { tip: Money };
interface RefundOut {
  refund: { id: string; status: string; amount: Money };
}

let h: Harness;
let who: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Genevieve', 'Marchetti');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER, 'Acme');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const iso = (at: number) => new Date(at).toISOString().slice(0, 10);
const day = (offset: number) => iso(h.clock.now() + offset * DAY);
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });
const draft = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, by = owner(), contactId = who.id): Promise<Outcome> => by.call('payments.invoices.create', { contactId, lines, ...extra });
const read = async (id: string) => ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id) as Inv;
async function send(made: Inv): Promise<Inv> {
  const out = ok<{ invoices: { invoice: Inv }[] }>(await owner().call('payments.invoices.send', { ids: [made.id], channels: ['email'] }), 'sending');
  return out.invoices[0]?.invoice as Inv;
}
const sent = async (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, by = owner(), contactId = who.id) => send(ok<Inv>(await draft(lines, extra, by, contactId), 'drafting'));
const pay = (invoice: Inv, extra: Record<string, unknown> = {}): Promise<Outcome> => visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, ...extra });
const feesOf = async (id: string) => (await read(id)).lines.filter((l) => l.kind === 'late-fee').map((l) => cents(l.total));
const partsOf = async (id: string) => ((await read(id)).paymentSchedule ?? []).map((p) => `${cents(p.amount)} fee ${cents(p.fee)} paid ${cents(p.paid)}`);
const to = async (at: number) => {
  await h.clock.advance(Math.max(at - h.clock.now(), 0));
};
const paymentNow = async (id: string) => ok<{ amount: Money; refunded: Money; status: string }>(await owner().call('payments.payments.get', { id }), 'reading the payment');
const chargedSince = (mark: number) => h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros / 10_000);
const backSince = (mark: number) => h.fakes.payments.refunds.slice(mark).map((r) => r.amountMicros / 10_000);

function beforeA31st(): { dueOn: string; first: number; second: number; third: number } {
  const now = new Date(h.clock.now());
  for (let m = 0; m < 14; m++) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + m;
    const first = new Date(Date.UTC(year, month, 31));
    const second = new Date(Date.UTC(year, month + 2, 0));
    const third = new Date(Date.UTC(year, month + 2, 31));
    const due = Date.UTC(year, month, 30);
    if (first.getUTCDate() !== 31 || second.getUTCDate() === 31 || third.getUTCDate() !== 31 || due < h.clock.now() + 2 * DAY) continue;
    return { dueOn: iso(due), first: first.getTime(), second: second.getTime(), third: third.getTime() };
  }
  throw new Error('no month of 31 days before a shorter one in the next 14');
}

describe('a late fee charged by the month', () => {
  it("regression: every month from a 31st, drafted over the CLI, comes on the 31st, then on the next month's last day, then on the 31st again, never a day early; every two months from that 31st comes on the 31st two months on", async () => {
    const at = beforeA31st();
    const fee = (count: number, dollars: number) => ({ kind: 'amount', amount: usd(dollars), graceDays: 0, every: { count, unit: 'month' } });
    const monthly = await sent([line('Marquee hire', 400)], { dueOn: at.dueOn, lateFee: fee(1, 5) }, cli());
    const twoMonthly = await sent([line('Dance floor hire', 300)], { dueOn: at.dueOn, lateFee: fee(2, 7) });
    const seen: Record<string, unknown> = { kept: [monthly.lateFee?.every, twoMonthly.lateFee?.every] };
    const both = async () => [await feesOf(monthly.id), await feesOf(twoMonthly.id)];
    await to(at.first - HOUR);
    seen['beforeThe31st'] = await both();
    await to(at.first + HOUR);
    seen['onThe31st'] = await both();
    await to(at.second - HOUR);
    seen['beforeTheLastDay'] = await both();
    await to(at.second + HOUR);
    seen['onTheLastDay'] = await both();
    await to(at.third - HOUR);
    seen['beforeThe31stAgain'] = await both();
    await to(at.third + HOUR);
    seen['onThe31stAgain'] = await both();
    expect(JSON.stringify(seen), `due ${at.dueOn}`).toBe(
      JSON.stringify({
        kept: [{ count: 1, unit: 'month' }, { count: 2, unit: 'month' }],
        beforeThe31st: [[], []],
        onThe31st: [[500], [700]],
        beforeTheLastDay: [[500], [700]],
        onTheLastDay: [[500, 500], [700]],
        beforeThe31stAgain: [[500, 500], [700]],
        onThe31stAgain: [[500, 500, 500], [700, 700]],
      }),
    );
  });
});

describe('a part of a payment schedule partly paid and then late', () => {
  it('regression: bears 10% of what is left of it alone: 6.00 on a 100.00 part of which 40.00 is paid; paying with no amount then takes the 66.00 that part still asks, and the second part, late in its turn, bears 20.00', async () => {
    const invoice = await sent([line('Orangery glazing', 300)], { allowPartial: true, paymentSchedule: [{ dueOn: day(3), amount: usd(100) }, { dueOn: day(40), amount: usd(200) }], lateFee: { kind: 'percent', bps: 1000, graceDays: 0 } });
    ok(await pay(invoice, { amount: usd(40) }), 'paying 40 USD of the first part');
    await h.clock.advance(10 * DAY);
    const late = { fees: await feesOf(invoice.id), parts: await partsOf(invoice.id), due: cents((await read(invoice.id)).amountDue) };
    const mark = h.fakes.payments.sent.length;
    const paid = ok<{ invoice: Inv }>(await pay(await read(invoice.id)), 'paying what is due now');
    const afterFirst = { charged: chargedSince(mark), parts: await partsOf(invoice.id), status: paid.invoice.status };
    await h.clock.advance(35 * DAY);
    const secondLate = { fees: await feesOf(invoice.id), parts: await partsOf(invoice.id), due: cents((await read(invoice.id)).amountDue) };
    expect(JSON.stringify({ late, afterFirst, secondLate })).toBe(
      JSON.stringify({
        late: { fees: [600], parts: ['10600 fee 600 paid 4000', '20000 fee 0 paid 0'], due: 26600 },
        afterFirst: { charged: [6600], parts: ['10600 fee 600 paid 10600', '20000 fee 0 paid 0'], status: 'partly-paid' },
        secondLate: { fees: [600, 2000], parts: ['10600 fee 600 paid 10600', '22000 fee 2000 paid 0'], due: 22000 },
      }),
    );
  });
});

describe("staff charging a Contact's saved card for an invoice with tips", () => {
  it("regression: charges the tip on top of each part: 15% on 40.00 takes 46.00, then, over the CLI with no amount, 20% on the 60.00 left takes 72.00, and the invoice is paid with 100.00; another Contact's card, a tip the invoice has no value for and a visitor naming the invoice and the card charge nothing", async () => {
    const guest = await person(h, 'Leopold', 'Vandermeer');
    const stranger = await person(h, 'Ottoline', 'Graves');
    const card = await saveCard(h, guest.id);
    const theirs = await saveCard(h, stranger.id);
    const invoice = await sent([line('Supper club evening', 100)], { allowPartial: true, tips: { percentBps: [1000, 1500, 2000] } }, owner(), guest.id);
    const mark = h.fakes.payments.sent.length;
    const refused = [
      await owner().call('payments.invoices.pay', { id: invoice.id, paymentMethodId: theirs.id, amount: usd(40), tip: 1 }),
      await owner().call('payments.invoices.pay', { id: invoice.id, paymentMethodId: card.id, amount: usd(40), tip: 3 }),
      await visitor(h).call('payments.invoices.pay', { id: invoice.id, paymentMethodId: card.id, tip: 0 }),
    ];
    const none = chargedSince(mark);
    const first = ok<{ invoice: Inv; payment: Paid }>(await owner().call('payments.invoices.pay', { id: invoice.id, paymentMethodId: card.id, amount: usd(40), tip: 1 }), 'charging 40 USD with the 15% tip');
    const second = ok<{ invoice: Inv; payment: Paid }>(await cli().call('payments.invoices.pay', { id: invoice.id, paymentMethodId: card.id, tip: 2 }), 'charging the rest with the 20% tip over the CLI');
    expect(
      JSON.stringify({
        refused: refused.map((o) => o.ok),
        none,
        charged: chargedSince(mark),
        hers: chargesOf(h, guest.id).length,
        strangers: chargesOf(h, stranger.id).length,
        tips: [cents(first.payment.tip), cents(second.payment.tip)],
        afterFirst: [cents(first.invoice.amountPaid), cents(first.invoice.amountDue), first.invoice.status],
        afterSecond: [cents(second.invoice.amountPaid), cents(second.invoice.amountDue), second.invoice.status],
      }),
      refused.map(said).join(' | ').slice(0, 1200),
    ).toBe(JSON.stringify({ refused: [false, false, false], none: [], charged: [4600, 7200], hers: 2, strangers: 0, tips: [600, 1200], afterFirst: [4000, 6000, 'partly-paid'], afterSecond: [10000, 0, 'paid'] }));
  });

  it('regression: an assistant whose Grant has 150.00 left to spend charges 100.00 unasked, is sent to a person for 200.00, and is sent to a person for 100.00 with a 500.00 tip too, which charges nothing', async () => {
    const guest = await person(h, 'Cassius', 'Holloway');
    const card = await saveCard(h, guest.id);
    const capped = () => h.assistant(OWNER, { subAccount: 'Acme', spendingLeftMicros: 150_000_000 }).driver('mcp');
    const plain = await sent([line('Private dining room', 100)], {}, owner(), guest.id);
    const dear = await sent([line('Wedding breakfast deposit', 200)], {}, owner(), guest.id);
    const tipped = await sent([line('Chef at home', 100)], { tips: { amounts: [usd(500)] } }, owner(), guest.id);
    const mark = h.fakes.payments.sent.length;
    const within = await capped().call('payments.invoices.pay', { id: plain.id, paymentMethodId: card.id, amount: usd(100) });
    const over = await capped().call('payments.invoices.pay', { id: dear.id, paymentMethodId: card.id, amount: usd(200) });
    const afterPlain = chargedSince(mark);
    const withTip = await capped().call('payments.invoices.pay', { id: tipped.id, paymentMethodId: card.id, amount: usd(100), tip: 0 });
    expect(JSON.stringify({ within: code(within), over: code(over), afterPlain, withTip: code(withTip), charged: chargedSince(mark) }), [within, over, withTip].map(said).join(' | ').slice(0, 1400)).toBe(
      JSON.stringify({ within: 'ok', over: 'approval_required', afterPlain: [10000], withTip: 'approval_required', charged: [10000] }),
    );
  });
});

describe('a refund asked again after one that did not go through', () => {
  async function failRefund(payment: Payment, refundId: string, amountMicros: number): Promise<void> {
    const key = (await h.pools.admin.query<{ provider_key: string }>('SELECT provider_key FROM payments.refunds WHERE id = $1', [refundId])).rows[0]?.provider_key;
    const took = (await accounts(h)).find((a) => a.id === payment.paymentAccountId);
    ok(await deliver(h, took?.id ?? '', { type: 'refund.failed', data: { paymentId: payment.providerPaymentId, idempotencyKey: key, amountMicros, reason: 'The card issuer returned the refund.' } }, took?.provider), 'the refund.failed event');
  }

  it('regression: a refund the provider refuses outright records nothing, and the same refund asked again goes back once: 20.00 of 50.00', async () => {
    const invoice = await sent([line('Cheese board', 50)]);
    const paid = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice), 'paying');
    const mark = h.fakes.payments.refunds.length;
    h.fakes.payments.failNextRefund({ code: 'insufficient_funds', message: 'The account has too little to refund from.' });
    const refusedOnce = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(20) });
    const between = [cents((await paymentNow(paid.payment.id)).refunded), cents((await read(invoice.id)).amountRefunded), backSince(mark).length];
    const again = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(20) });
    const after = await read(invoice.id);
    const rest_ = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(30.01) });
    expect(JSON.stringify({ refusedOnce: refusedOnce.ok, between, again: code(again), back: backSince(mark), payment: cents((await paymentNow(paid.payment.id)).refunded), invoice: [cents(after.amountRefunded), after.status], rest: code(rest_) }), [refusedOnce, again, rest_].map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ refusedOnce: false, between: [0, 0, 0], again: 'ok', back: [2000], payment: 2000, invoice: [2000, 'partly-refunded'], rest: 'invalid_input' }),
    );
  });

  it("regression: once a held refund of 10.00 has failed, the 105.00 asked next goes back whole: the payment reads 105.00 refunded of 115.00, the invoice its 100.00, and only the failed 10.00 is left to refund", async () => {
    const invoice = await sent([line('Harvest supper', 100)], { tips: { percentBps: [1500] } });
    const paid = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { tip: 0 }), 'paying with the 15% tip');
    const mark = h.fakes.payments.refunds.length;
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    const held = ok<RefundOut>(await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(10) }), 'the 10 USD refund whose answer is lost');
    await failRefund(paid.payment, held.refund.id, 10_000_000);
    const afterFailed = [cents((await paymentNow(paid.payment.id)).refunded), cents((await read(invoice.id)).amountRefunded), (await read(invoice.id)).status];
    const next = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(105) });
    const after = await read(invoice.id);
    const tooMuch = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(10.01) });
    expect(JSON.stringify({ held: held.refund.status, afterFailed, next: code(next), back: backSince(mark), payment: cents((await paymentNow(paid.payment.id)).refunded), invoice: [cents(after.amountRefunded), after.status], tooMuch: code(tooMuch) }), [next, tooMuch].map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ held: 'pending', afterFailed: [0, 0, 'paid'], next: 'ok', back: [1000, 10500], payment: 10500, invoice: [10000, 'refunded'], tooMuch: 'invalid_input' }),
    );
  });
});
