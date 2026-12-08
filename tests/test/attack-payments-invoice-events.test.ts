// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { code, ok, readInvoice, rest, usd, type Invoice } from './attack-payments.ts';
import { DAY, bootLifecycle, payInvoice, person, sendInvoice, type Person } from './attack-payments-lifecycle.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 5 * 60_000;
const owner = () => rest(h);
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};
type Event = { type: string; data: Record<string, unknown> };
async function eventsOf(invoiceId: string): Promise<Event[]> {
  const { rows } = await h.pools.admin.query<{ type: string; data: Record<string, unknown> }>(
    "SELECT event_type AS type, data FROM outbox_events WHERE kind = 'business' AND event_type LIKE 'payments.invoice.%' AND data::text LIKE '%' || $1 || '%' ORDER BY seq",
    [invoiceId],
  );
  return rows;
}
const kinds = (events: Event[]) => events.map((e) => e.type.replace('payments.invoice.', ''));
const ALLOWED = new Set(['invoiceId', 'contactId', 'amount', 'amountDue', 'currency', 'productIds', 'amountPaid', 'partId', 'dueOn', 'amountOverdue', 'productId']);

async function draft(who: Person, dollars: number, extra: Record<string, unknown> = {}): Promise<Invoice> {
  return ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Kitchen fitting', unitAmount: usd(dollars), quantity: 1 }], ...extra }), 'drafting');
}

describe('an invoice sent, paid in two goes', () => {
  const seen = { events: [] as Event[], again: '', totals: [] as number[], keys: [] as string[], words: false };
  let who: Person;
  beforeAll(async () => {
    who = await person(h, 'Margaret', 'Oyelaran');
    const invoice = await sendInvoice(h, who, [['Bathroom tiling', 300]], { allowPartial: true, dueOn: day(30) });
    seen.again = code(await owner().call('payments.invoices.send', { ids: [invoice.id], channels: ['email'] }));
    seen.totals.push((await readInvoice(h, invoice.id)).total.amountMicros);
    await payInvoice(h, invoice, usd(100));
    await settle();
    seen.totals.push((await readInvoice(h, invoice.id)).total.amountMicros);
    await payInvoice(h, invoice, usd(200));
    await settle();
    seen.totals.push((await readInvoice(h, invoice.id)).total.amountMicros);
    seen.events = await eventsOf(invoice.id);
    seen.keys = [...new Set(seen.events.flatMap((e) => Object.keys(e.data)))].filter((k) => !ALLOWED.has(k));
    seen.words = seen.events.some((e) => /Margaret|Oyelaran|Bathroom tiling|@example\.com/.test(JSON.stringify(e.data)));
  }, LONG);

  it('regression: sent once (a second send raises nothing), partly paid once for the first payment, then paid; no total changes', () => {
    expect({ again: seen.again, kinds: kinds(seen.events), totals: seen.totals }).toEqual({ again: 'ok', kinds: ['sent', 'partly-paid', 'paid'], totals: [300_000_000, 300_000_000, 300_000_000] });
  });
  it("regression: partly paid names what was paid and what is left, in millionths, with the Contact's id", () => {
    const part = seen.events.find((e) => e.type === 'payments.invoice.partly-paid')?.data ?? {};
    expect({ contactId: part['contactId'], amount: part['amount'], amountPaid: part['amountPaid'], amountDue: part['amountDue'], currency: part['currency'] }).toEqual({ contactId: who.id, amount: 300_000_000, amountPaid: 100_000_000, amountDue: 200_000_000, currency: 'USD' });
  });
  it("regression: no event's data holds a name, an address or a line's words, nor a field beyond ids, amounts and the currency", () => {
    expect({ keys: seen.keys, words: seen.words }).toEqual({ keys: [], words: false });
  });
});

describe('overdue', () => {
  const seen = { one: [] as Event[], parts: [] as Event[], partIds: [] as string[], late: [] as Event[], paidLate: [] as Event[], fee: [] as Event[], feeDue: 0 };
  beforeAll(async () => {
    const one = await sendInvoice(h, await person(h, 'Desmond', 'Achterberg'), [['Boiler service', 120]], { dueOn: day(3), lateFee: { kind: 'none' } });
    const two = await sendInvoice(h, await person(h, 'Ingrid', 'Solvang'), [['Loft conversion', 300]], { paymentSchedule: [{ dueOn: day(3), amount: usd(100) }, { dueOn: day(10), amount: usd(200) }], lateFee: { kind: 'none' } });
    const listed = ok<{ invoices: { id: string; paymentSchedule: { id: string }[] | null }[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === two.id);
    seen.partIds = (listed?.paymentSchedule ?? []).map((p) => p.id);
    await payInvoice(h, two, usd(100));
    const late = await sendInvoice(h, await person(h, 'Tobias', 'Wexford'), [['Gutter repair', 80]], { issuedOn: day(-10), dueOn: day(-2), lateFee: { kind: 'none' } });
    const paidLate = await sendInvoice(h, await person(h, 'Priya', 'Castellanos'), [['Fence panels', 150]], { allowPartial: true, dueOn: day(3), lateFee: { kind: 'none' } });
    await payInvoice(h, paidLate, usd(50));
    const feeOne = await sendInvoice(h, await person(h, 'Noor', 'Haddad'), [['Patio laying', 200]], { dueOn: day(3), lateFee: { kind: 'percent', bps: 1000, graceDays: 0 } });
    await settle();
    for (let i = 0; i < 20; i++) {
      await h.clock.advance(DAY);
      await settle();
    }
    seen.one = (await eventsOf(one.id)).filter((e) => e.type === 'payments.invoice.overdue');
    seen.parts = (await eventsOf(two.id)).filter((e) => e.type === 'payments.invoice.overdue');
    seen.late = (await eventsOf(late.id)).filter((e) => e.type === 'payments.invoice.overdue');
    seen.paidLate = (await eventsOf(paidLate.id)).filter((e) => e.type === 'payments.invoice.overdue');
    seen.fee = (await eventsOf(feeOne.id)).filter((e) => e.type === 'payments.invoice.overdue');
    seen.feeDue = (await readInvoice(h, feeOne.id)).amountDue.amountMicros;
  }, LONG);

  it('regression: an unpaid invoice is overdue once, twenty days on, with its date and what it owes', () => {
    expect(seen.one.map((e) => [e.data['partId'], e.data['amountOverdue']])).toEqual([[null, 120_000_000]]);
  });
  it('regression: a schedule whose first part was paid before its date is overdue once, for its second part only', () => {
    expect(seen.parts.map((e) => e.data['partId'])).toEqual([seen.partIds[1]]);
  });
  it('regression: one sent after its date is overdue once', () => {
    expect(seen.late.length).toBe(1);
  });
  it('regression: the scene: an invoice with a late fee was told overdue once', () => {
    expect(seen.fee.length).toBe(1);
  });
  it('regression: an overdue event names what is overdue with the late fee added in the same run, as its amount due does', () => {
    const e = seen.fee[0]?.data ?? {};
    expect({ amountDue: e['amountDue'], amountOverdue: e['amountOverdue'] }).toEqual({ amountDue: seen.feeDue, amountOverdue: seen.feeDue });
  });
  it('regression: one partly paid and then late is overdue once, for what is left', () => {
    expect(seen.paidLate.map((e) => e.data['amountOverdue'])).toEqual([100_000_000]);
  });
});

describe('voided, and changes refused', () => {
  const seen = { voided: [] as string[], again: '', paidVoid: '', paidEvents: [] as string[], voidSend: '', draftVoid: [] as string[] };
  beforeAll(async () => {
    const who = await person(h, 'Callum', 'Rennick');
    const sent = await sendInvoice(h, who, [['Window cleaning', 40]]);
    ok(await owner().call('payments.invoices.void', { id: sent.id }), 'voiding');
    seen.again = code(await owner().call('payments.invoices.void', { id: sent.id }));
    seen.voidSend = code(await owner().call('payments.invoices.send', { ids: [sent.id], channels: ['email'] }));
    await settle();
    seen.voided = kinds(await eventsOf(sent.id));
    const paid = await sendInvoice(h, who, [['Chimney sweep', 60]]);
    await payInvoice(h, paid);
    seen.paidVoid = code(await owner().call('payments.invoices.void', { id: paid.id }));
    await settle();
    seen.paidEvents = kinds(await eventsOf(paid.id));
    const never = await draft(who, 25);
    ok(await owner().call('payments.invoices.void', { id: never.id }), 'voiding a draft');
    await settle();
    seen.draftVoid = kinds(await eventsOf(never.id));
  }, LONG);

  it('regression: voided once (a second void is kept), and a void invoice sent again raises no sent', () => {
    expect({ voided: seen.voided, again: seen.again }).toEqual({ voided: ['sent', 'voided'], again: 'ok' });
  });
  it('regression: a refused void of a paid invoice raises nothing', () => {
    expect({ paidVoid: seen.paidVoid, events: seen.paidEvents }).toEqual({ paidVoid: 'invalid_input', events: ['sent', 'paid'] });
  });
  it('regression: a draft voided before it went raises voided alone', () => {
    expect(seen.draftVoid).toEqual(['voided']);
  });
});
