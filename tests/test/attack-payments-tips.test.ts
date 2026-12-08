// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, accounts, code, deliver, ok, rest, said, tokenOf, usd, visitor, type Money, type Payment } from './attack-payments.ts';
import { bootLifecycle, declineFor, person, type Person } from './attack-payments-lifecycle.ts';

interface Inv {
  id: string;
  number: string;
  status: string;
  total: Money;
  amountPaid: Money;
  amountRefunded: Money;
  amountDue: Money;
  payUrl: string;
  tips: { percentBps: number[] | null; amounts: Money[] | null } | null;
}
type Paid = Payment & { tip: Money };
interface RefundOut {
  refund: { id: string; status: string; amount: Money };
}

let h: Harness;
let who: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Cordelia', 'Ashworth');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER, 'Acme');
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const eur = (units: number): Money => ({ amountMicros: Math.round(units * 1_000_000), currency: 'EUR' });
const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });
const draft = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, by = owner(), contactId = who.id): Promise<Outcome> => by.call('payments.invoices.create', { contactId, lines, ...extra });
const read = async (id: string) => ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id) as Inv;
async function sent(lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, contactId = who.id): Promise<Inv> {
  const made = ok<Inv>(await draft(lines, extra, owner(), contactId), 'drafting');
  const out = ok<{ invoices: { invoice: Inv }[] }>(await owner().call('payments.invoices.send', { ids: [made.id], channels: ['email'] }), 'sending');
  return out.invoices[0]?.invoice as Inv;
}
const pay = (invoice: Inv, extra: Record<string, unknown> = {}): Promise<Outcome> => visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, ...extra });
const paymentNow = async (id: string) => ok<{ amount: Money; refunded: Money; status: string }>(await owner().call('payments.payments.get', { id }), 'reading the payment');
const chargedSince = (mark: number) => h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros / 10_000);
const backSince = (mark: number) => h.fakes.payments.refunds.slice(mark).map((r) => r.amountMicros / 10_000);
async function failRefund(payment: Payment, refundId: string, amountMicros: number): Promise<void> {
  const key = (await h.pools.admin.query<{ provider_key: string }>('SELECT provider_key FROM payments.refunds WHERE id = $1', [refundId])).rows[0]?.provider_key;
  const took = (await accounts(h)).find((a) => a.id === payment.paymentAccountId);
  ok(await deliver(h, took?.id ?? '', { type: 'refund.failed', data: { paymentId: payment.providerPaymentId, idempotencyKey: key, amountMicros, reason: 'The card issuer returned the refund.' } }, took?.provider), 'the refund.failed event');
}

describe('a tip on a part payment', () => {
  it('regression: as a share is worked out on what is paid now: 15% on 40.00 of 100.00 charges 46.00 and counts 40.00 paid, then 20% on the 60.00 left charges 72.00, and the invoice is paid with 100.00', async () => {
    const invoice = await sent([line('Wedding flowers', 100)], { allowPartial: true, tips: { percentBps: [1000, 1500, 2000] } });
    const mark = h.fakes.payments.sent.length;
    const first = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { amount: usd(40), tip: 1 }), 'paying 40 USD with the 15% tip');
    const second = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { amount: usd(60), tip: 2 }), 'paying the 60 USD left with the 20% tip');
    expect(
      JSON.stringify({ charged: chargedSince(mark), tips: [cents(first.payment.tip), cents(second.payment.tip)], afterFirst: [cents(first.invoice.amountPaid), cents(first.invoice.amountDue), first.invoice.status], afterSecond: [cents(second.invoice.amountPaid), cents(second.invoice.amountDue), second.invoice.status] }),
    ).toBe(JSON.stringify({ charged: [4600, 7200], tips: [600, 1200], afterFirst: [4000, 6000, 'partly-paid'], afterSecond: [10000, 0, 'paid'] }));
  });

  it('regression: as a fixed amount is charged whole with each payment: 3.00 on 30.00 and 3.00 again on the 70.00 left, and a share of an odd amount is a whole cent', async () => {
    const fixed = await sent([line('Table centrepieces', 100)], { allowPartial: true, tips: { amounts: [usd(3), usd(8)] } });
    const odd = await sent([line('Buttonholes', 33.33)], { allowPartial: true, tips: { percentBps: [1250] } });
    const mark = h.fakes.payments.sent.length;
    const first = ok<{ payment: Paid }>(await pay(fixed, { amount: usd(30), tip: 0 }), 'paying 30 USD with the 3 USD tip');
    const second = ok<{ invoice: Inv; payment: Paid }>(await pay(fixed, { amount: usd(70), tip: 0 }), 'paying the 70 USD left with the 3 USD tip');
    const cent = ok<{ invoice: Inv; payment: Paid }>(await pay(odd, { amount: usd(11.11), tip: 0 }), 'paying 11.11 USD with the 12.5% tip');
    expect(JSON.stringify({ charged: chargedSince(mark), tips: [cents(first.payment.tip), cents(second.payment.tip), cents(cent.payment.tip)], paid: [cents(second.invoice.amountPaid), cents(cent.invoice.amountPaid)], status: second.invoice.status })).toBe(
      JSON.stringify({ charged: [3300, 7300, 1250], tips: [300, 300, 139], paid: [10000, 1111], status: 'paid' }),
    );
  });

  it('regression: a part payment of less than is allowed, or of more than is due, is refused with its tip and charges nothing', async () => {
    const whole = await sent([line('Church arrangements', 100)], { tips: { percentBps: [1000] } });
    const mark = h.fakes.payments.sent.length;
    const outcomes = [await pay(whole, { amount: usd(40), tip: 0 }), await pay(whole, { amount: usd(100.01), tip: 0 }), await pay(whole, { tip: 1 }), await pay(whole, { tip: -1 })];
    expect(JSON.stringify({ refused: outcomes.map(code), charged: chargedSince(mark), paid: cents((await read(whole.id)).amountPaid) }), outcomes.map(said).join(' | ').slice(0, 900)).toBe(
      JSON.stringify({ refused: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], charged: [], paid: 0 }),
    );
  });
});

describe('a refund of a payment with a tip that the provider then fails', () => {
  it('regression: gives its amount back to the payment and to the invoice: 110.00 back of 115.00 reads the invoice refunded 100.00, and once it fails the invoice reads paid with nothing refunded', async () => {
    const invoice = await sent([line('Anniversary dinner', 100)], { tips: { percentBps: [1500] } });
    const paid = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { tip: 0 }), 'paying with the 15% tip');
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    const held = ok<RefundOut>(await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(110) }), 'the refund whose answer is lost');
    const while_ = await read(invoice.id);
    await failRefund(paid.payment, held.refund.id, 110_000_000);
    const after = await read(invoice.id);
    const over = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(115.01) });
    expect(
      JSON.stringify({ held: held.refund.status, whileOut: [cents(while_.amountRefunded), while_.status], after: [cents(after.amountRefunded), cents(after.amountPaid), after.status], payment: cents((await paymentNow(paid.payment.id)).refunded), over: code(over) }),
      said(over),
    ).toBe(JSON.stringify({ held: 'pending', whileOut: [10000, 'refunded'], after: [0, 10000, 'paid'], payment: 0, over: 'invalid_input' }));
  });

  it("regression: mirrors only its own part: with 10.00 held and 105.00 more refunded, the failed 10.00 goes back to the payment (the tip's part) while the invoice still reads 100.00 refunded, and no more than that 10.00 can be refunded again", async () => {
    const invoice = await sent([line('Tasting menu', 100)], { tips: { percentBps: [1500] } });
    const paid = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { tip: 0 }), 'paying with the 15% tip');
    const mark = h.fakes.payments.refunds.length;
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    const held = ok<RefundOut>(await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(10) }), 'the 10 USD refund whose answer is lost');
    const afterHeld = await read(invoice.id);
    ok(await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(105) }), 'refunding the 105 USD left');
    const afterBoth = await read(invoice.id);
    await failRefund(paid.payment, held.refund.id, 10_000_000);
    const afterFailed = await read(invoice.id);
    const paymentAfterFailed = cents((await paymentNow(paid.payment.id)).refunded);
    const tooMuch = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(10.01) });
    expect(
      JSON.stringify({
        afterHeld: cents(afterHeld.amountRefunded),
        afterBoth: cents(afterBoth.amountRefunded),
        afterFailed: [cents(afterFailed.amountRefunded), afterFailed.status],
        paymentAfterFailed,
        tooMuch: code(tooMuch),
        back: backSince(mark),
      }),
      said(tooMuch),
    ).toBe(JSON.stringify({ afterHeld: 1000, afterBoth: 10000, afterFailed: [10000, 'refunded'], paymentAfterFailed: 10500, tooMuch: 'invalid_input', back: [1000, 10500] }));
  });
});

describe('fixed tips in another currency', () => {
  it('regression: are refused on a USD invoice, alone or beside a USD one, over REST and MCP, as are a tip of nothing, four values and both kinds at once; a draft keeps its own', async () => {
    const lines = [line('Cake delivery', 60)];
    const kept = ok<Inv>(await draft(lines, { tips: { amounts: [usd(2), usd(4)] } }), 'a draft with 2 and 4 USD tips');
    const outcomes = [
      await draft(lines, { tips: { amounts: [eur(2)] } }),
      await draft(lines, { tips: { amounts: [usd(2), eur(4)] } }),
      await draft(lines, { tips: { amounts: [usd(0)] } }),
      await draft(lines, { tips: { amounts: [usd(1), usd(2), usd(3), usd(4)] } }),
      await draft(lines, { tips: { percentBps: [1000], amounts: [usd(2)] } }),
      await draft(lines, { tips: { amounts: [{ amountMicros: 2_005_000, currency: 'USD' }] } }),
      await draft(lines, { tips: { amounts: [eur(2)] } }, mcp()),
      await owner().call('payments.invoices.update', { id: kept.id, tips: { amounts: [eur(3)] } }),
    ];
    const after = await read(kept.id);
    expect(JSON.stringify({ refused: outcomes.map(code), tips: after.tips?.amounts?.map((a) => `${cents(a)} ${a.currency}`) }), outcomes.map(said).join(' | ').slice(0, 1400)).toBe(
      JSON.stringify({ refused: outcomes.map(() => 'invalid_input'), tips: ['200 USD', '400 USD'] }),
    );
  });
});

describe('a full refund of a payment with a tip', () => {
  it('regression: over the CLI returns the fixed tip too: 83.00 goes back for 80.00 and its 3.00 tip, the invoice reads 80.00 refunded, and nothing more can be refunded', async () => {
    const invoice = await sent([line('Picnic hamper', 80)], { tips: { amounts: [usd(3)] } });
    const paid = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { tip: 0 }), 'paying with the 3 USD tip');
    const mark = h.fakes.payments.refunds.length;
    const cli = h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
    const refunded = await cli.call('payments.refunds.create', { paymentId: paid.payment.id });
    const after = await read(invoice.id);
    const more = await owner().call('payments.refunds.create', { paymentId: paid.payment.id, amount: usd(0.01) });
    expect(JSON.stringify({ refunded: code(refunded), back: backSince(mark), invoice: [cents(after.amountRefunded), after.status], payment: cents((await paymentNow(paid.payment.id)).refunded), more: code(more) }), [refunded, more].map(said).join(' | ')).toBe(
      JSON.stringify({ refunded: 'ok', back: [8300], invoice: [8000, 'refunded'], payment: 8300, more: 'invalid_input' }),
    );
  });

  it('regression: of one part payment with its tip leaves the other part paid: 46.00 back of the 40.00 part, and the invoice reads 100.00 paid, 40.00 refunded', async () => {
    const invoice = await sent([line('Garden party catering', 100)], { allowPartial: true, tips: { percentBps: [1500] } });
    const first = ok<{ payment: Paid }>(await pay(invoice, { amount: usd(40), tip: 0 }), 'paying 40 USD with the tip');
    ok(await pay(invoice, { amount: usd(60) }), 'paying the 60 USD left with no tip');
    const mark = h.fakes.payments.refunds.length;
    ok(await owner().call('payments.refunds.create', { paymentId: first.payment.id }), 'refunding the first part');
    const after = await read(invoice.id);
    expect(JSON.stringify({ back: backSince(mark), paid: cents(after.amountPaid), refunded: cents(after.amountRefunded), status: after.status })).toBe(JSON.stringify({ back: [4600], paid: 10000, refunded: 4000, status: 'partly-refunded' }));
  });
});

describe('a tip on a card that is declined', () => {
  it('regression: records nothing: no payment, no tip, the invoice still due in full; the next try charges the amount and its tip once', async () => {
    const guest = await person(h, 'Evander', 'Lockwood');
    const invoice = await sent([line('Private chef evening', 200)], { tips: { percentBps: [1000] } }, guest.id);
    const mark = h.fakes.payments.sent.length;
    const stop = declineFor(h, guest.id, 1);
    let declined: Outcome;
    try {
      declined = await pay(invoice, { tip: 0 });
    } finally {
      stop();
    }
    const between = await read(invoice.id);
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM payments.payments WHERE invoice_id = $1 AND status = 'succeeded'", [invoice.id]);
    const paid = ok<{ invoice: Inv; payment: Paid }>(await pay(invoice, { tip: 0 }), 'paying again');
    expect(JSON.stringify({ declined: declined.ok, between: [cents(between.amountPaid), cents(between.amountDue)], recorded: rows[0]?.n, charged: chargedSince(mark), tip: cents(paid.payment.tip), status: paid.invoice.status }), said(declined)).toBe(
      JSON.stringify({ declined: false, between: [0, 20000], recorded: 0, charged: [22000], tip: 2000, status: 'paid' }),
    );
  });
});
