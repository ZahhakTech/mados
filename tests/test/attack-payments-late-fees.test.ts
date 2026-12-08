// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, code, ok, rest, said, tokenOf, usd, visitor, type Money } from './attack-payments.ts';
import { DAY, bootLifecycle, person, type Person } from './attack-payments-lifecycle.ts';

interface Line {
  kind: string;
  total: Money;
}
interface Part {
  id: string;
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
  amountDue: Money;
  payUrl: string;
  paymentSchedule: Part[] | null;
  lateFee: { kind: string; bps: number | null; amount: Money | null } | null;
}

let h: Harness;
let who: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Rosalind', 'Fairweather');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER, 'Acme');
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const cents = (m: Money | null | undefined) => (m ? m.amountMicros / 10_000 : null);
const eur = (units: number): Money => ({ amountMicros: Math.round(units * 1_000_000), currency: 'EUR' });
const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });
const draft = (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, by = owner()): Promise<Outcome> => by.call('payments.invoices.create', { contactId: who.id, lines, ...extra });
const read = async (id: string) => ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id) as Inv;
async function send(made: Inv): Promise<Inv> {
  const out = ok<{ invoices: { invoice: Inv }[] }>(await owner().call('payments.invoices.send', { ids: [made.id], channels: ['email'] }), 'sending');
  return out.invoices[0]?.invoice as Inv;
}
const sent = async (lines: Record<string, unknown>[], extra: Record<string, unknown> = {}, by = owner()) => send(ok<Inv>(await draft(lines, extra, by), 'drafting'));
const pay = (invoice: Inv, extra: Record<string, unknown> = {}): Promise<Outcome> => visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, ...extra });
const feesOf = async (id: string) => {
  const now = await read(id);
  return { fees: now.lines.filter((l) => l.kind === 'late-fee').map((l) => cents(l.total)), total: cents(now.total), due: cents(now.amountDue) };
};
const partsOf = async (id: string) => ((await read(id)).paymentSchedule ?? []).map((p) => `${cents(p.amount)} fee ${cents(p.fee)} ${p.status}`);

describe('a late fee that is a share of what is still due', () => {
  it('regression: of 10% once, 2 days of grace, drafted over MCP: after 80.00 of 200.00 is paid it is 12.00 (a tenth of the 120.00 left), charged once and never again', async () => {
    const invoice = await sent([line('Roof survey', 200)], { dueOn: day(3), allowPartial: true, lateFee: { kind: 'percent', bps: 1000, graceDays: 2 } }, mcp());
    ok(await pay(invoice, { amount: usd(80) }), 'paying 80 USD');
    await h.clock.advance(5 * DAY);
    const inGrace = await feesOf(invoice.id);
    await h.clock.advance(5 * DAY);
    const after = await feesOf(invoice.id);
    await h.clock.advance(30 * DAY);
    const later = await feesOf(invoice.id);
    expect(JSON.stringify({ kept: invoice.lateFee?.bps, inGrace, after, later })).toBe(
      JSON.stringify({ kept: 1000, inGrace: { fees: [], total: 20000, due: 12000 }, after: { fees: [1200], total: 21200, due: 13200 }, later: { fees: [1200], total: 21200, due: 13200 } }),
    );
  });

  it('regression: of 10% every 7 days, 15.00 at most, on 100.00: the first is 10.00, the second is trimmed to the 5.00 the cap leaves, and none follows', async () => {
    const invoice = await sent([line('Chimney sweep', 100)], { dueOn: day(3), lateFee: { kind: 'percent', bps: 1000, graceDays: 0, every: { count: 7, unit: 'day' }, max: usd(15) } });
    await h.clock.advance(5 * DAY);
    const first = await feesOf(invoice.id);
    await h.clock.advance(7 * DAY);
    const second = await feesOf(invoice.id);
    await h.clock.advance(21 * DAY);
    const later = await feesOf(invoice.id);
    expect(JSON.stringify({ first, second, later })).toBe(
      JSON.stringify({ first: { fees: [1000], total: 11000, due: 11000 }, second: { fees: [1000, 500], total: 11500, due: 11500 }, later: { fees: [1000, 500], total: 11500, due: 11500 } }),
    );
  });

  it('regression: is never charged on an invoice paid in its grace days, nor on a void one', async () => {
    const paid = await sent([line('Loft insulation check', 90)], { dueOn: day(2), lateFee: { kind: 'percent', bps: 2000, graceDays: 3 } });
    const voided = await sent([line('Damp survey', 70)], { dueOn: day(2), lateFee: { kind: 'percent', bps: 2000, graceDays: 0 } });
    await h.clock.advance(4 * DAY);
    ok(await pay(paid), 'paying inside the grace days');
    const beforeVoid = await feesOf(voided.id);
    ok(await owner().call('payments.invoices.void', { id: voided.id }), 'voiding the other');
    await h.clock.advance(20 * DAY);
    expect(JSON.stringify({ paid: await feesOf(paid.id), beforeVoid: beforeVoid.fees, voided: (await feesOf(voided.id)).fees, status: (await read(paid.id)).status })).toBe(
      JSON.stringify({ paid: { fees: [], total: 9000, due: 0 }, beforeVoid: [1400], voided: [1400], status: 'paid' }),
    );
  });
});

describe('a late fee on an invoice paid in parts', () => {
  it("regression: of 10% once is a share of the late part alone, from that part's own due date: 10.00 on a 100.00 part, nothing on the 200.00 part until it is late too, then 20.00", async () => {
    const invoice = await sent([line('Kitchen fitting', 300)], { paymentSchedule: [{ dueOn: day(3), amount: usd(100) }, { dueOn: day(40), amount: usd(200) }], lateFee: { kind: 'percent', bps: 1000, graceDays: 0 } });
    await h.clock.advance(10 * DAY);
    const firstLate = { ...(await feesOf(invoice.id)), parts: await partsOf(invoice.id) };
    await h.clock.advance(35 * DAY);
    const bothLate = { ...(await feesOf(invoice.id)), parts: await partsOf(invoice.id) };
    await h.clock.advance(30 * DAY);
    const later = await feesOf(invoice.id);
    expect(JSON.stringify({ firstLate, bothLate, later: later.fees })).toBe(
      JSON.stringify({
        firstLate: { fees: [1000], total: 31000, due: 31000, parts: ['11000 fee 1000 overdue', '20000 fee 0 upcoming'] },
        bothLate: { fees: [1000, 2000], total: 33000, due: 33000, parts: ['11000 fee 1000 overdue', '22000 fee 2000 overdue'] },
        later: [1000, 2000],
      }),
    );
  });

  it('regression: of 5.00 a part, 8.00 at most, with two parts late in one run: the first part bears 5.00, the second the 3.00 the cap leaves, the parts still come to the total, and paying with no amount pays both with their fees', async () => {
    const invoice = await sent([line('Bathroom tiling', 240)], { paymentSchedule: [{ dueOn: day(3), amount: usd(90) }, { dueOn: day(5), amount: usd(150) }], lateFee: { kind: 'amount', amount: usd(5), graceDays: 0, max: usd(8) } });
    await h.clock.advance(10 * DAY);
    const late = await read(invoice.id);
    const parts = late.paymentSchedule ?? [];
    const charges = h.fakes.payments.sent.length;
    const paid = ok<{ invoice: Inv }>(await pay(late), 'paying with no amount');
    await h.clock.advance(20 * DAY);
    expect(
      JSON.stringify({
        fees: late.lines.filter((l) => l.kind === 'late-fee').map((l) => cents(l.total)),
        parts: parts.map((p) => `${cents(p.amount)} fee ${cents(p.fee)}`),
        sum: parts.reduce((a, p) => a + p.amount.amountMicros, 0) / 10_000,
        total: cents(late.total),
        charged: h.fakes.payments.sent.slice(charges).map((c) => c.amountMicros / 10_000),
        status: paid.invoice.status,
        after: (await feesOf(invoice.id)).fees,
      }),
    ).toBe(JSON.stringify({ fees: [500, 300], parts: ['9500 fee 500', '15300 fee 300'], sum: 24800, total: 24800, charged: [24800], status: 'paid', after: [500, 300] }));
  });

  it('regression: a part paid on time bears no fee while the next part, left unpaid, bears its own, every 7 days', async () => {
    const invoice = await sent([line('Conservatory blinds', 160)], { paymentSchedule: [{ dueOn: day(3), bps: 5000 }, { dueOn: day(10), bps: 5000 }], lateFee: { kind: 'amount', amount: usd(4), graceDays: 0, every: { count: 7, unit: 'day' } } });
    ok(await pay(invoice), 'paying the first part');
    await h.clock.advance(8 * DAY);
    const firstPaid = await feesOf(invoice.id);
    await h.clock.advance(4 * DAY);
    const secondLate = { ...(await feesOf(invoice.id)), parts: await partsOf(invoice.id) };
    await h.clock.advance(7 * DAY);
    const again = await feesOf(invoice.id);
    expect(JSON.stringify({ firstPaid: firstPaid.fees, secondLate, again: again.fees })).toBe(
      JSON.stringify({ firstPaid: [], secondLate: { fees: [400], total: 16400, due: 8400, parts: ['8000 fee 0 paid', '8400 fee 400 overdue'] }, again: [400, 400] }),
    );
  });
});

describe('a late fee in another currency', () => {
  it('regression: a flat fee in EUR, a cap in EUR, a fee of nothing and a fee of a fraction of a cent are refused on a USD invoice, over REST and MCP, and on a draft changed to them', async () => {
    const lines = [line('Boiler service', 120)];
    const kept = ok<Inv>(await draft(lines, { lateFee: { kind: 'amount', amount: usd(6), graceDays: 1 } }), 'a draft with a 6 USD fee');
    const outcomes = [
      await draft(lines, { lateFee: { kind: 'amount', amount: eur(5), graceDays: 0 } }),
      await draft(lines, { lateFee: { kind: 'percent', bps: 500, graceDays: 0, max: eur(10) } }),
      await draft(lines, { lateFee: { kind: 'amount', amount: usd(5), graceDays: 0, max: eur(10) } }),
      await draft(lines, { lateFee: { kind: 'amount', amount: usd(0), graceDays: 0 } }),
      await draft(lines, { lateFee: { kind: 'amount', amount: { amountMicros: 5_005_000, currency: 'USD' }, graceDays: 0 } }),
      await draft(lines, { lateFee: { kind: 'amount', amount: eur(5), graceDays: 0 } }, mcp()),
      await owner().call('payments.invoices.update', { id: kept.id, lateFee: { kind: 'amount', amount: eur(6), graceDays: 1 } }),
    ];
    const after = await read(kept.id);
    expect(JSON.stringify({ refused: outcomes.map(code), fee: cents(after.lateFee?.amount), currency: after.lateFee?.amount?.currency }), outcomes.map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ refused: ['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input'], fee: 600, currency: 'USD' }),
    );
  });
});

describe('an invoice sent after its due date', () => {
  it('regression: 20 days late with 5.00 every 7 days is charged one fee as it is sent, for the latest period that came, never one for each missed, and the next one a period later', async () => {
    const made = ok<Inv>(await draft([line('Gutter repair', 150)], { issuedOn: day(-30), dueOn: day(-20), lateFee: { kind: 'amount', amount: usd(5), graceDays: 0, every: { count: 7, unit: 'day' } } }), 'drafting');
    const invoice = await send(made);
    await h.clock.advance(60_000);
    const atOnce = await feesOf(invoice.id);
    await h.clock.advance(3 * DAY);
    const nextPeriod = await feesOf(invoice.id);
    await h.clock.advance(2 * DAY);
    const sameWeek = await feesOf(invoice.id);
    expect(JSON.stringify({ atOnce, nextPeriod: nextPeriod.fees, sameWeek: sameWeek.fees })).toBe(JSON.stringify({ atOnce: { fees: [500], total: 15500, due: 15500 }, nextPeriod: [500, 500], sameWeek: [500, 500] }));
  });
});

describe("the payment settings' default late fee", () => {
  it('regression: of 5% is charged on an invoice with no fee of its own, never on one with its own or with none on purpose; a default of 5.00 EUR charges a USD invoice nothing', async () => {
    const set = await owner().call('payments.settings.update', { lateFee: { kind: 'percent', bps: 500, graceDays: 0 } });
    expect(code(set), said(set)).toBe('ok');
    try {
      const answered = ok<{ invoicing: { lateFee: { kind: string; bps: number | null } | null } }>(await owner().call('payments.settings.get', {}), 'reading the settings').invoicing.lateFee;
      const plain = await sent([line('Fence staining', 200)], { dueOn: day(3) });
      const own = await sent([line('Gate repair', 200)], { dueOn: day(3), lateFee: { kind: 'amount', amount: usd(3), graceDays: 0 } });
      const none = await sent([line('Shed felt', 200)], { dueOn: day(3), lateFee: { kind: 'none' } });
      await h.clock.advance(6 * DAY);
      const percent = { plain: (await feesOf(plain.id)).fees, own: (await feesOf(own.id)).fees, none: (await feesOf(none.id)).fees };
      const other = await owner().call('payments.settings.update', { lateFee: { kind: 'amount', amount: eur(5), graceDays: 0 } });
      const dollars = await sent([line('Trellis fitting', 80)], { dueOn: day(3) });
      await h.clock.advance(6 * DAY);
      expect(JSON.stringify({ answered: [answered?.kind, answered?.bps], percent, other: code(other), dollars: (await feesOf(dollars.id)).fees }), said(other)).toBe(
        JSON.stringify({ answered: ['percent', 500], percent: { plain: [1000], own: [300], none: [] }, other: 'ok', dollars: [] }),
      );
    } finally {
      await owner().call('payments.settings.update', { lateFee: null });
    }
  });
});
