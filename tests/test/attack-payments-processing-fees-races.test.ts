// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, checkout, code, ok, oneTime, product, said, tokenOf, usd, visitor, type Money } from './attack-payments.ts';
import { bootLifecycle } from './attack-payments-lifecycle.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { FEE_UPDATE, type Invoice, accountIdOf, feeOff, invoiceOf, invoiceRead, micros, owner, pageOf, payOnPage, paymentsOfInvoice, setFee, usdMicros } from './attack-payments-processing-fees.ts';

let h: Harness;
let acme = '';
beforeAll(async () => {
  h = await bootLifecycle();
  acme = await accountIdOf(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 5 * 60_000;
const ROUNDS = 8;
const contactOf = async (invoice: Invoice): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM payments.invoices WHERE id = $1', [invoice.id])).rows[0]?.contact_id ?? '';
const chargesTo = (contactId: string, mark: number): number[] => h.fakes.payments.sent.slice(mark).filter((c) => c.customer === contactId).map((c) => c.amountMicros);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const STAGGER_MS = [0, 0, 10, 10, 25, 25, 60, 60];
async function together(round: number, pay: () => Promise<Outcome>, change: () => Promise<Outcome>): Promise<[Outcome, Outcome]> {
  const wait = STAGGER_MS[round % STAGGER_MS.length] ?? 0;
  const later = async (call: () => Promise<Outcome>) => {
    await sleep(wait);
    return call();
  };
  if (round % 2 === 0) return Promise.all([pay(), later(change)]);
  const [c, p] = await Promise.all([change(), later(pay)]);
  return [p, c];
}
const confirmFeeNamed = (o: Outcome): boolean => !o.ok && o.error.code === 'invalid_input' && (o.error.fields ?? []).some((f) => f.path === 'confirmFee');

const SHARES = [290, 300];
const FEE_ON_100 = { 290: 3_200_000, 300: 3_300_000 } as Record<number, number>;
const FEE_ON_49 = { 290: 1_420_000, 300: 1_470_000 } as Record<number, number>;

function paidRight(amount: number, confirmed: number, after: number, charged: number[], feeKept?: number): boolean {
  const fees = after < confirmed ? [confirmed, after] : [confirmed];
  const fee = (charged[0] ?? -1) - amount;
  return charged.length === 1 && fees.includes(fee) && (feeKept === undefined || feeKept === fee);
}

describe("staff change a fee while its payers pay what their page showed", () => {
  const seen = {
    invoices: [] as { round: number; outcome: string; charged: number[]; payments: { status: string; amount: number; fee: number }[]; paid: number | null; due: number | null; confirmed: number; after: number }[],
    checkouts: [] as { round: number; outcome: string; charged: number[]; status: string; fee: number | null; confirmed: number; after: number }[],
    changes: [] as string[],
    deadlocks: -1,
  };
  beforeAll(async () => {
    const start = await deadlocksAtStart(h);
    await setFee(h, { basisPoints: SHARES[0] ?? 290, flat: usd(0.3) });
    for (let round = 0; round < ROUNDS; round++) {
      const invoice = await invoiceOf(h, usd(100));
      const contactId = await contactOf(invoice);
      const shown = (await pageOf(h, invoice)).processingFee?.onDueNow ?? usdMicros(0);
      const next = SHARES[(round + 1) % SHARES.length] ?? 300;
      const mark = h.fakes.payments.sent.length;
      const change = () => owner(h).call(FEE_UPDATE, { paymentAccountId: acme, basisPoints: next });
      const pay = () => payOnPage(h, invoice, shown, {}, 'Acme');
      const [a, b] = await together(round, pay, change);
      const after = await invoiceRead(h, invoice.id);
      seen.invoices.push({
        round,
        outcome: a.ok ? 'paid' : confirmFeeNamed(a) ? 'refused-confirmFee' : said(a).slice(0, 200),
        charged: chargesTo(contactId, mark),
        payments: await paymentsOfInvoice(h, invoice.id),
        paid: micros(after.amountPaid),
        due: micros(after.amountDue),
        confirmed: shown.amountMicros,
        after: FEE_ON_100[next] ?? -1,
      });
      seen.changes.push(code(b));
    }
    await setFee(h, { basisPoints: SHARES[0] ?? 290 });
    const kit = await product(h, { oneTime: usd(49) });
    for (let round = 0; round < ROUNDS; round++) {
      const co = await checkout(h, [{ priceId: oneTime(kit).id, quantity: 1 }]);
      const page = ok<{ processingFee: { onDueNow: Money } | null }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id }), 'opening the checkout page');
      const shown = page.processingFee?.onDueNow ?? usdMicros(0);
      const next = SHARES[(round + 1) % SHARES.length] ?? 300;
      const mark = h.fakes.payments.sent.length;
      const change = () => owner(h).call(FEE_UPDATE, { paymentAccountId: acme, basisPoints: next });
      const pay = () => visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD, confirmFee: shown }, { operationId: randomUUID() });
      const [a, b] = await together(round, pay, change);
      const status = ok<{ checkout: { status: string } }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id }), 'reading the checkout').checkout.status;
      seen.checkouts.push({
        round,
        outcome: a.ok ? 'paid' : confirmFeeNamed(a) ? 'refused-confirmFee' : said(a).slice(0, 200),
        charged: h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros),
        status,
        fee: a.ok ? micros((a.data as { payment: { fee: Money } | null }).payment?.fee) : null,
        confirmed: shown.amountMicros,
        after: FEE_ON_49[next] ?? -1,
      });
      seen.changes.push(code(b));
    }
    await feeOff(h);
    seen.deadlocks = (await settledDeadlocks(h)) - start;
  }, 2 * LONG);

  it('every invoice pay charges 100.00 plus the fee its payer confirmed or the lower fee the change made, recorded once with that fee and counted 100.00 on the invoice; only where the change raised the fee may it be refused naming confirmFee, with nothing charged, recorded or paid', () => {
    const wrong = seen.invoices.filter((r) => {
      if (r.outcome === 'paid') return !(paidRight(100_000_000, r.confirmed, r.after, r.charged, r.payments[0]?.fee) && r.payments.length === 1 && r.paid === 100_000_000 && r.due === 0);
      if (r.outcome === 'refused-confirmFee') return !(r.after > r.confirmed && r.charged.length === 0 && r.payments.length === 0 && r.paid === 0 && r.due === 100_000_000);
      return true;
    });
    const fees = seen.invoices.map((r) => [r.confirmed, r.after]);
    expect({ wrong, rounds: seen.invoices.length, fees }).toEqual({ wrong: [], rounds: ROUNDS, fees: seen.invoices.map((r) => (r.round % 2 === 0 ? [3_200_000, 3_300_000] : [3_300_000, 3_200_000])) });
  });
  it('every checkout pay charges 49.00 plus the fee its payer confirmed or the lower fee the change made, the payment keeping that fee; only where the change raised the fee may it be refused naming confirmFee, with nothing charged and the checkout still open', () => {
    const wrong = seen.checkouts.filter((r) => {
      if (r.outcome === 'paid') return !(paidRight(49_000_000, r.confirmed, r.after, r.charged, r.fee ?? -1) && r.status === 'paid');
      if (r.outcome === 'refused-confirmFee') return !(r.after > r.confirmed && r.charged.length === 0 && r.status === 'open');
      return true;
    });
    const fees = seen.checkouts.map((r) => [r.confirmed, r.after]);
    expect({ wrong, rounds: seen.checkouts.length, fees }).toEqual({ wrong: [], rounds: ROUNDS, fees: seen.checkouts.map((r) => (r.round % 2 === 0 ? [1_420_000, 1_470_000] : [1_470_000, 1_420_000])) });
  });
  it('every change of the fee went through', () => {
    expect(seen.changes).toEqual(seen.changes.map(() => 'ok'));
  });
  it('the database broke no deadlock', () => {
    expect(seen.deadlocks).toBe(0);
  });
});

describe('two pays of one invoice, and two completions of one checkout, at the same moment', () => {
  const seen = {
    whole: [] as { oks: number; charged: number[]; payments: { status: string; amount: number; fee: number }[]; paid: number | null; refusals: string[] }[],
    parts: [] as { oks: number; charged: number[]; paid: number | null; due: number | null }[],
    checkouts: [] as { oks: number; charged: number[]; status: string }[],
    deadlocks: -1,
  };
  beforeAll(async () => {
    const start = await deadlocksAtStart(h);
    await setFee(h, { basisPoints: 290, flat: usd(0.3) });
    for (let round = 0; round < ROUNDS / 2; round++) {
      const invoice = await invoiceOf(h, usd(100));
      const contactId = await contactOf(invoice);
      const mark = h.fakes.payments.sent.length;
      const both = await Promise.all([1, 2].map(() => visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, confirmFee: usdMicros(3_200_000) }, { operationId: randomUUID() })));
      seen.whole.push({ oks: both.filter((o) => o.ok).length, charged: chargesTo(contactId, mark), payments: await paymentsOfInvoice(h, invoice.id), paid: micros((await invoiceRead(h, invoice.id)).amountPaid), refusals: both.filter((o) => !o.ok).map(code) });
    }
    for (let round = 0; round < ROUNDS / 2; round++) {
      const invoice = await invoiceOf(h, usd(100), { allowPartial: true });
      const contactId = await contactOf(invoice);
      ok(await payOnPage(h, invoice, usdMicros(1_460_000), { amount: usd(40) }), 'paying 40.00 first');
      const mark = h.fakes.payments.sent.length;
      const both = await Promise.all([1, 2].map(() => payOnPage(h, invoice, usdMicros(2_040_000), { amount: usd(60) })));
      const after = await invoiceRead(h, invoice.id);
      seen.parts.push({ oks: both.filter((o) => o.ok).length, charged: chargesTo(contactId, mark), paid: micros(after.amountPaid), due: micros(after.amountDue) });
    }
    const kit = await product(h, { oneTime: usd(49) });
    for (let round = 0; round < ROUNDS / 2; round++) {
      const co = await checkout(h, [{ priceId: oneTime(kit).id, quantity: 1 }]);
      const mark = h.fakes.payments.sent.length;
      const both = await Promise.all([1, 2].map(() => visitor(h).call('payments.checkouts.complete', { id: co.id, card: CARD, confirmFee: usdMicros(1_720_000) }, { operationId: randomUUID() })));
      const status = ok<{ checkout: { status: string } }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id }), 'reading the checkout').checkout.status;
      seen.checkouts.push({ oks: both.filter((o) => o.ok).length, charged: h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros), status });
    }
    await feeOff(h);
    seen.deadlocks = (await settledDeadlocks(h)) - start;
  }, 2 * LONG);

  it('two pays of all of a 100.00 invoice: one charge of 103.20, one payment holding the 3.20 fee, the invoice counts 100.00', () => {
    expect(seen.whole.map((r) => ({ charged: r.charged, payments: r.payments, paid: r.paid }))).toEqual(
      seen.whole.map(() => ({ charged: [103_200_000], payments: [{ status: 'succeeded', amount: 103_200_000, fee: 3_200_000 }], paid: 100_000_000 })),
    );
    expect(seen.whole.length).toBe(ROUNDS / 2);
  });
  it('two pays of the 60.00 left: one charge of 62.04, the invoice paid 100.00 with nothing due', () => {
    expect(seen.parts).toEqual(seen.parts.map(() => ({ oks: 1, charged: [62_040_000], paid: 100_000_000, due: 0 })));
    expect(seen.parts.length).toBe(ROUNDS / 2);
  });
  it('two completions of one 49.00 checkout: one charge of 50.72, the checkout paid', () => {
    expect(seen.checkouts.map((r) => ({ charged: r.charged, status: r.status }))).toEqual(seen.checkouts.map(() => ({ charged: [50_720_000], status: 'paid' })));
    expect(seen.checkouts.length).toBe(ROUNDS / 2);
  });
  it('the database broke no deadlock', () => {
    expect(seen.deadlocks).toBe(0);
  });
});
