// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { code, ok, rest, said, tokenOf, usd, visitor, type Invoice, type Money } from './attack-payments.ts';
import { DAY, bootLifecycle, payInvoice, person, sendInvoice, type Person } from './attack-payments-lifecycle.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

let h: Harness;
let who: Person;
const made: Invoice[] = [];

const owner = () => rest(h);
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
interface Page { invoices: Invoice[]; cursor: string | null }
const list = (input: Record<string, unknown>) => owner().call('payments.invoices.list', { contactId: who.id, ...input });

beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Theodosia', 'Varga');
  for (const [what, dollars] of [['Gutter repair', 90], ['Roof moss removal', 240], ['Chimney repointing', 610], ['Fascia painting', 130], ['Skylight seal', 75]] as const) {
    made.push(await sendInvoice(h, who, [[what, dollars]]));
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("a list's pages", () => {
  const sort = [{ field: 'total', direction: 'asc' }];
  const walk = async (first: Page, without?: string) => {
    const seen = [...first.invoices];
    let cursor = first.cursor;
    for (let i = 0; i < 6 && cursor !== null; i++) {
      const next = ok<Page>(await list({ limit: 2, sort, cursor }), 'the next page');
      seen.push(...next.invoices);
      cursor = next.cursor;
    }
    return { totals: seen.filter((i) => i.id !== without).map((i) => i.total.amountMicros / 1e6), repeats: seen.length - new Set(seen.map((i) => i.id)).size };
  };

  it('regression: pages of two, sorted by total, neither repeat nor miss an invoice', async () => {
    const first = ok<Page>(await list({ limit: 2, sort }), 'the first page');
    expect(JSON.stringify(await walk(first))).toBe(JSON.stringify({ totals: [75, 90, 130, 240, 610], repeats: 0 }));
  });

  it('regression: an invoice made between two pages moves none of them: no invoice is answered twice', async () => {
    const first = ok<Page>(await list({ limit: 2, sort }), 'the first page');
    const late = await sendInvoice(h, who, [['Downpipe bracket', 20]]);
    try {
      expect(JSON.stringify(await walk(first, late.id))).toBe(JSON.stringify({ totals: [75, 90, 130, 240, 610], repeats: 0 }));
    } finally {
      await owner().call('payments.invoices.void', { id: late.id });
    }
  });

  it("regression: a page's cursor is refused with another status, sort, range of days or words than it was made with", async () => {
    const first = ok<Page>(await list({ limit: 2, sort }), 'the first page');
    const cursor = first.cursor;
    const outcomes = [
      await list({ limit: 2, sort, cursor, status: 'paid' }),
      await list({ limit: 2, cursor, sort: [{ field: 'total', direction: 'desc' }] }),
      await list({ limit: 2, sort, cursor, from: day(-1) }),
      await list({ limit: 2, sort, cursor, query: 'INV' }),
      await owner().call('payments.invoices.list', { limit: 2, sort, cursor }),
    ];
    expect(outcomes.map(code), outcomes.map(said).join(' | ').slice(0, 900)).toEqual(['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input']);
  });

  it('regression: a sort by a field the list does not have is refused naming its fields, and a range of days takes both its ends', async () => {
    const bad = await list({ sort: [{ field: 'contactEmail', direction: 'asc' }] });
    const today = ok<Page>(await list({ from: day(0), to: day(0), limit: 200 }), 'today only');
    const yesterday = ok<Page>(await list({ to: day(-1), limit: 200 }), 'up to yesterday');
    const tomorrow = ok<Page>(await list({ from: day(1), limit: 200 }), 'from tomorrow');
    const seen = JSON.stringify({ bad: code(bad), namesFields: said(bad).includes('issuedOn'), today: today.invoices.length >= 5, yesterday: yesterday.invoices.length, tomorrow: tomorrow.invoices.length });
    expect(seen, `${seen} | ${said(bad)}`).toBe(
      JSON.stringify({ bad: 'invalid_input', namesFields: true, today: true, yesterday: 0, tomorrow: 0 }),
    );
  });
});

describe('what a transaction says can still be refunded', () => {
  interface Txn { id: string; kind: string; refundable: Money | null }
  const refundableOf = async (paymentId: string) =>
    ok<{ transactions: Txn[] }>(await owner().call('payments.transactions.list', { contactId: who.id, limit: 200 }), 'listing transactions').transactions.find((t) => t.id === paymentId)?.refundable?.amountMicros;

  it('regression: is what payments.refunds.create takes, to the cent, while a refund of 70 USD is pending and once all is refunded', async () => {
    const { payment } = await payInvoice(h, made[2] as Invoice);
    const whole = await refundableOf(payment.id);
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    ok(await owner().call('payments.refunds.create', { paymentId: payment.id, amount: usd(70) }), 'a refund whose answer is lost');
    const held = await refundableOf(payment.id);
    const over = await owner().call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: (held ?? 0) + 10_000, currency: 'USD' } });
    ok(await owner().call('payments.refunds.create', { paymentId: payment.id, amount: { amountMicros: held ?? 0, currency: 'USD' } }), 'refunding exactly what it says is left');
    expect(JSON.stringify({ whole, held, over: code(over), left: await refundableOf(payment.id) }), said(over)).toBe(JSON.stringify({ whole: 610_000_000, held: 540_000_000, over: 'invalid_input', left: 0 }));
  });
});

describe('an estimate made into an invoice', () => {
  it('regression: converted twice, and then accepted by its recipient, has one invoice: each answers the first', async () => {
    const client = await person(h, 'Lucian', 'Abara');
    const estimate = ok<{ id: string; recipients: { url: string | null }[] }>(
      await owner().call('payments.estimates.create', { contactIds: [client.id], lines: [{ description: 'Loft conversion survey', unitAmount: usd(350), quantity: 1 }], expiresOn: day(20), convertToInvoice: true }),
      'drafting the estimate',
    );
    const sent = ok<{ recipients?: { url: string | null }[]; estimate?: { recipients: { url: string | null }[] } }>(await owner().call('payments.estimates.send', { id: estimate.id, channels: ['email'] }), 'sending it');
    const url = (sent.estimate?.recipients ?? sent.recipients ?? [])[0]?.url ?? ok<{ recipients: { url: string | null }[] }>(await owner().call('payments.estimates.get', { id: estimate.id }), 'reading it').recipients[0]?.url ?? '';
    const both = await Promise.all([owner().call('payments.estimates.convert', { id: estimate.id }), owner().call('payments.estimates.convert', { id: estimate.id })]);
    const ids = both.map((o) => (o.ok ? (o.data as { invoice: Invoice }).invoice.id : code(o)));
    const accepted = await visitor(h).call('payments.estimates.respond', { token: tokenOf(url), decision: 'accept' });
    const after = ok<{ invoiceId: string | null; status: string }>(await owner().call('payments.estimates.get', { id: estimate.id }), 'reading the estimate');
    const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.invoices WHERE contact_id = $1 AND deleted_at IS NULL', [client.id]);
    expect(JSON.stringify({ oneInvoice: rows.length, sameAnswer: ids[0] === ids[1], kept: after.invoiceId === ids[0], accepted: accepted.ok ? after.status : code(accepted) }), `${both.map(said).join(' | ').slice(0, 400)} | ${said(accepted)}`).toBe(
      JSON.stringify({ oneInvoice: 1, sameAnswer: true, kept: true, accepted: 'accepted' }),
    );
  });
});

describe("a recurring invoice's rhythm", () => {
  it('regression: changes while it has issued nothing, and is refused, naming the field, once it has issued', async () => {
    const client = await person(h, 'Ottoline', 'Brandvold');
    const schedule = ok<{ id: string }>(
      await owner().call('payments.invoices.schedules.create', { name: 'Window cleaning', contactId: client.id, lines: [{ description: 'Window cleaning', unitAmount: usd(35), quantity: 1 }], interval: 'week', startsOn: day(3), timeZone: 'UTC', count: 6 }),
      'scheduling',
    );
    const before = ok<{ interval: string; every: number; startsOn: string }>(await owner().call('payments.invoices.schedules.update', { id: schedule.id, interval: 'month', every: 2, startsOn: day(1) }), 'changing it before it issues');
    await h.clock.advance(2 * DAY);
    const issued = ok<{ issuedInvoiceIds: string[] }>(await owner().call('payments.invoices.schedules.update', { id: schedule.id }), 'reading it').issuedInvoiceIds.length;
    const after = [
      await owner().call('payments.invoices.schedules.update', { id: schedule.id, interval: 'week' }),
      await owner().call('payments.invoices.schedules.update', { id: schedule.id, every: 1 }),
      await owner().call('payments.invoices.schedules.update', { id: schedule.id, startsOn: day(9) }),
    ];
    const renamed = await owner().call('payments.invoices.schedules.update', { id: schedule.id, name: 'Window cleaning, front and back' });
    expect(JSON.stringify({ before: [before.interval, before.every, before.startsOn], issued, after: after.map(code), renamed: code(renamed) }), after.map(said).join(' | ').slice(0, 600)).toBe(
      JSON.stringify({ before: ['month', 2, day(-1)], issued: 1, after: ['invalid_input', 'invalid_input', 'invalid_input'], renamed: 'ok' }),
    );
  });
});

describe('a recurring invoice that has issued nothing, changed to a rhythm at the edge', () => {
  const fresh = async (name: string, lastName: string) => {
    const client = await person(h, name, lastName);
    return ok<{ id: string; interval: string; every: number; startsOn: string; channels: string[] }>(
      await owner().call('payments.invoices.schedules.create', { name: 'Hedge trimming', contactId: client.id, lines: [{ description: 'Hedge trimming', unitAmount: usd(55), quantity: 1 }], interval: 'month', startsOn: day(5), timeZone: 'UTC' }),
      'scheduling',
    );
  };
  const answered = (o: Awaited<ReturnType<ReturnType<typeof owner>['call']>>) => (o.ok ? 'ok' : o.error.code === 'invalid_input' && (o.error.fields ?? []).length > 0 ? `invalid_input ${(o.error.fields ?? []).map((f) => f.path.split('.')[0]).join(',')}` : `${o.status} ${o.error.code}`);
  const still = async (id: string) => {
    const read = await owner().call('payments.invoices.schedules.update', { id });
    return read.ok ? 'reads' : `${read.status} ${code(read)}`;
  };

  it('regression: every 378220 weeks is refused naming every, or kept; never an internal error', async () => {
    const schedule = await fresh('Barnaby', 'Okonjo');
    const out = await owner().call('payments.invoices.schedules.update', { id: schedule.id, interval: 'week', every: 378220 });
    expect(JSON.stringify({ answered: answered(out), after: await still(schedule.id) }), said(out)).toMatch(/^\{"answered":"(ok|invalid_input every)","after":"reads"\}$/);
  });

  it('regression: a start on 30 December 2099, weekly, is refused naming startsOn, or kept; never an internal error', async () => {
    const schedule = await fresh('Seraphina', 'Lindgren');
    const out = await owner().call('payments.invoices.schedules.update', { id: schedule.id, interval: 'week', startsOn: '2099-12-30' });
    expect(JSON.stringify({ answered: answered(out), after: await still(schedule.id) }), said(out)).toMatch(/^\{"answered":"(ok|invalid_input startsOn)","after":"reads"\}$/);
  });

  it('regression: a channel given twice is refused naming channels, or kept once; never an internal error', async () => {
    const schedule = await fresh('Thaddeus', 'Mwangi');
    const out = await owner().call('payments.invoices.schedules.update', { id: schedule.id, channels: ['email', 'email', 'sms'] });
    const kept = out.ok ? (out.data as { channels: string[] }).channels : null;
    expect(JSON.stringify({ answered: answered(out), twice: kept !== null && new Set(kept).size !== kept.length, after: await still(schedule.id) }), said(out)).toMatch(/^\{"answered":"(ok|invalid_input channels)","twice":false,"after":"reads"\}$/);
  });

  it("regression: every 378220 weeks from 30 December 2099, a channel twice, no count or end, is refused naming a field, or kept; never an internal error", async () => {
    const schedule = await fresh('Octavia', 'Brennan');
    const out = await owner().call('payments.invoices.schedules.update', { id: schedule.id, interval: 'week', every: 378220, startsOn: '2099-12-30', count: null, endsOn: null, channels: ['email', 'email', 'sms'], name: 'Hedge trimming, both sides' });
    expect(JSON.stringify({ answered: answered(out), after: await still(schedule.id) }), said(out)).toMatch(/^\{"answered":"(ok|invalid_input (every|startsOn|channels))","after":"reads"\}$/);
  });
});

describe("words looked for in what the caller's Role hides", () => {
  it("regression: find no invoice or transaction by a Contact's email for a User whose Role hides email, and find them by name; the Owner finds them by both", async () => {
    const email = 'accounts.quillfeather@example.com';
    const { id } = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Philippa', lastName: 'Drummond', email }), 'adding Philippa Drummond');
    const philippa: Person = { id, email, firstName: 'Philippa', lastName: 'Drummond' };
    await payInvoice(h, await sendInvoice(h, philippa, [['Sash window repair', 260]]));
    const found = async (who: string, query: string) => {
      const d = rest(h, who);
      const invoices = await d.call('payments.invoices.list', { query, limit: 200 });
      const transactions = await d.call('payments.transactions.list', { query, limit: 200 });
      return {
        invoices: invoices.ok ? (invoices.data as Page).invoices.filter((i) => (i as Invoice & { contactId?: string }).contactId === id).length : code(invoices),
        transactions: transactions.ok ? (transactions.data as { transactions: { contactId: string | null }[] }).transactions.filter((t) => t.contactId === id).length : code(transactions),
      };
    };
    const ownerSees = { byEmail: await found('Owner of Harbor', 'quillfeather'), byName: await found('Owner of Harbor', 'drummond') };
    const hidden = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, payments: STAFF_ACTIONS }, hiddenFields: ['email'] }, async () => ({ byEmail: await found('Sam', 'quillfeather'), byName: await found('Sam', 'drummond') }));
    expect(JSON.stringify({ ownerSees, hidden })).toBe(
      JSON.stringify({
        ownerSees: { byEmail: { invoices: 1, transactions: 1 }, byName: { invoices: 1, transactions: 1 } },
        hidden: { byEmail: { invoices: 0, transactions: 0 }, byName: { invoices: 1, transactions: 1 } },
      }),
    );
  });
});

describe("another Sub-account's Opportunity", () => {
  it('regression: is not found when a draft invoice is changed or made to name it, and the invoice names none after', async () => {
    const birch = rest(h, undefined, 'Birch');
    const pipeline = ok<{ id: string; stages: { id: string }[] }>(await birch.call('pipelines.create', { name: 'Sauna installations', stages: [{ name: 'Quoted', probability: 30 }] }), "making Birch's pipeline");
    const theirContact = await person(h, 'Ragnhild', 'Eze', 'Birch');
    const theirs = ok<{ id: string }>(await birch.call('opportunities.create', { name: 'Lakeside sauna', pipelineId: pipeline.id, stageId: pipeline.stages[0]?.id, contactId: theirContact.id }), "adding Birch's Opportunity");
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Porch step repair', unitAmount: usd(85), quantity: 1 }] }), 'drafting an invoice in Acme');
    const changed = await owner().call('payments.invoices.update', { id: draft.id, opportunityId: theirs.id });
    const made = await owner().call('payments.invoices.create', { contactId: who.id, opportunityId: theirs.id, lines: [{ description: 'Porch rail repair', unitAmount: usd(40), quantity: 1 }] });
    const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM payments.invoices WHERE opportunity_id = $1', [theirs.id]);
    const ownPipeline = ok<{ id: string; stages: { id: string }[] }>(await owner().call('pipelines.create', { name: 'Porch repairs', stages: [{ name: 'Quoted', probability: 30 }] }), "making Acme's pipeline");
    const own = ok<{ id: string }>(await owner().call('opportunities.create', { name: 'Porch steps and rail', pipelineId: ownPipeline.id, stageId: ownPipeline.stages[0]?.id, contactId: who.id }), "adding Acme's Opportunity");
    const ownChange = await owner().call('payments.invoices.update', { id: draft.id, opportunityId: own.id });
    const named = (await h.pools.admin.query<{ opportunity_id: string | null }>('SELECT opportunity_id FROM payments.invoices WHERE id = $1', [draft.id])).rows[0]?.opportunity_id;
    expect(JSON.stringify({ changed: code(changed), made: code(made), namingIt: rows[0]?.n, ownChange: code(ownChange), namesOwn: named === own.id }), `${said(changed)} | ${said(made)} | ${said(ownChange)}`).toBe(
      JSON.stringify({ changed: 'not_found', made: 'not_found', namingIt: 0, ownChange: 'ok', namesOwn: true }),
    );
  });
});
