// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Route } from '@playwright/test';
import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { BRAND, OWNER, code, ok, oneTime, product, readInvoice, rest, sentInvoice, tokenOf, usd, type Invoice } from './attack-payments.ts';
import { DAY, HOUR, bootLifecycle, payInvoice, person, sendInvoice, type Person } from './attack-payments-lifecycle.ts';
import { asRole } from './attack-records.ts';
import { key, live, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 5 * 60_000;
const VIEW = 'payments.invoice-pages.view';
const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await sleep(150);
  }
};

let addresses = 10;
const payer = (brand = BRAND, subAccount = 'Acme'): Driver => h.visitor({ address: `203.0.113.${addresses++}`, brand, subAccount }).driver;
const tokenIn = (invoice: { payUrl: string }) => tokenOf(invoice.payUrl);
const view = (invoice: { payUrl: string }, who: Driver = payer(), options: { operationId?: string; loseFirstReply?: boolean } = {}): Promise<Outcome> => who.call(VIEW, { token: tokenIn(invoice) }, options);
const counted = (outcome: Outcome): boolean | string => (outcome.ok ? (outcome.data as { counted: boolean }).counted : outcome.error.code);

type Event = { type: string; data: Record<string, unknown>; subAccountId: string | null; recordKind: string | null; recordId: string | null };
async function eventsOf(invoiceId: string): Promise<Event[]> {
  const { rows } = await h.pools.admin.query<Event>(
    `SELECT event_type AS type, data, sub_account_id AS "subAccountId", record_kind AS "recordKind", record_id AS "recordId" FROM outbox_events
      WHERE kind = 'business' AND event_type LIKE 'payments.invoice.%' AND data::text LIKE '%' || $1 || '%' ORDER BY seq`,
    [invoiceId],
  );
  return rows;
}
const kinds = (events: Event[]) => events.map((e) => e.type.replace('payments.invoice.', ''));
const kindsOf = async (invoiceId: string) => kinds(await eventsOf(invoiceId));
const viewedOf = (events: Event[]) => events.filter((e) => e.type === 'payments.invoice.viewed');
async function viewedInAll(): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM outbox_events WHERE event_type = 'payments.invoice.viewed'");
  return Number(rows[0]?.n ?? 0);
}
async function markOf(invoiceId: string): Promise<{ mark: string | null; version: number }> {
  const { rows } = await h.pools.admin.query<{ mark: Date | null; version: string }>('SELECT last_viewed_event_at AS mark, version FROM payments.invoices WHERE id = $1', [invoiceId]);
  return { mark: rows[0]?.mark?.toISOString() ?? null, version: Number(rows[0]?.version ?? -1) };
}
const ALLOWED = new Set(['invoiceId', 'contactId', 'amount', 'amountDue', 'currency', 'productIds']);
const entryOf = (outcome: Outcome): string => (outcome.ok ? (outcome.operation?.entryId ?? '') : '');
const file = (name: string, text: string) => ({ name, contentType: 'text/plain', contentBase64: Buffer.from(text, 'utf8').toString('base64') });

describe('who counts as a view', () => {
  const seen = { refusals: {} as Record<string, string>, events: [] as string[], mark: null as string | null, first: '' as boolean | string, after: [] as string[] };
  beforeAll(async () => {
    const who = await person(h, 'Helena', 'Marchetti');
    const invoice = await sendInvoice(h, who, [['Roof survey', 90]]);
    const callers: Record<string, () => Driver> = {
      'the Owner over REST': () => owner(),
      'the Owner over the CLI': () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli'),
      'Sam over REST': () => rest(h, 'Sam'),
      'a Connected assistant over MCP': () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp'),
      'the in-app assistant': () => h.inAppAssistant(OWNER, { subAccount: 'Acme' }).driver('internal'),
      'a Live AI agent holding the tool, talking to the payer': () => h.liveAgent('Acme', { tools: [VIEW], talkingTo: who.id }).driver('internal'),
      'an Import': () => h.importer('Acme').driver('internal'),
      'a routine': () => h.routine(OWNER, { subAccount: 'Acme' }).driver('internal'),
      'an Operator': () => h.operator('Harbor').driver('internal'),
    };
    for (const [name, driver] of Object.entries(callers)) seen.refusals[name] = code(await view(invoice, driver()));
    await settle(2);
    seen.events = await kindsOf(invoice.id);
    seen.mark = (await markOf(invoice.id)).mark;
    seen.first = counted(await view(invoice));
    seen.after = await kindsOf(invoice.id);
  }, LONG);

  it('staff on REST and the CLI, both assistants, a Live AI agent, an Import, a routine and an Operator are each refused', () => {
    expect(seen.refusals).toEqual(Object.fromEntries(Object.keys(seen.refusals).map((name) => [name, 'forbidden'])));
    expect(Object.keys(seen.refusals).length).toBe(9);
  });
  it("none of them raises viewed or marks the invoice, so the payer's first view after them still counts", () => {
    expect({ events: seen.events, mark: seen.mark, first: seen.first, after: seen.after }).toEqual({ events: ['sent'], mark: null, first: true, after: ['sent', 'viewed'] });
  });
});

describe('at most one viewed for an invoice in 24 hours', () => {
  const seen = {
    first: '' as boolean | string,
    reload: '' as boolean | string,
    second: '' as boolean | string,
    day0: [] as string[],
    burst: [] as (boolean | string)[],
    burstEvents: [] as string[],
    early: '' as boolean | string,
    earlyEvents: [] as string[],
    late: '' as boolean | string,
    lateEvents: [] as string[],
    before: null as Invoice | null,
    after: null as Invoice | null,
    versions: [] as number[],
  };
  beforeAll(async () => {
    const who = await person(h, 'Desmond', 'Achterberg');
    const invoice = await sendInvoice(h, who, [['Boiler service', 120]], { dueOn: day(30) });
    seen.before = await readInvoice(h, invoice.id);
    seen.versions.push((await markOf(invoice.id)).version);
    const device = payer();
    seen.first = counted(await view(invoice, device));
    seen.reload = counted(await view(invoice, device));
    seen.second = counted(await view(invoice));
    seen.day0 = await kindsOf(invoice.id);
    const other = await sendInvoice(h, who, [['Radiator flush', 60]]);
    seen.burst = (await Promise.all([1, 2, 3, 4, 5].map(() => view(other)))).map(counted);
    seen.burstEvents = await kindsOf(other.id);
    await h.clock.advance(24 * HOUR - 60_000);
    seen.early = counted(await view(invoice));
    seen.earlyEvents = await kindsOf(invoice.id);
    await h.clock.advance(2 * 60_000);
    seen.late = counted(await view(invoice));
    seen.lateEvents = await kindsOf(invoice.id);
    seen.after = await readInvoice(h, invoice.id);
    seen.versions.push((await markOf(invoice.id)).version);
  }, LONG);

  it('the first view counts; a reload and a second device on the same link raise nothing more', () => {
    expect({ first: seen.first, reload: seen.reload, second: seen.second, events: seen.day0 }).toEqual({ first: true, reload: false, second: false, events: ['sent', 'viewed'] });
  });
  it('five pages opened at the same moment raise one viewed, and one of them is told it counted', () => {
    expect({ counted: seen.burst.filter((c) => c === true).length, not: seen.burst.filter((c) => c === false).length, events: seen.burstEvents }).toEqual({ counted: 1, not: 4, events: ['sent', 'viewed'] });
  });
  it('a view 23 hours 59 minutes after the first raises nothing', () => {
    expect({ early: seen.early, events: seen.earlyEvents }).toEqual({ early: false, events: ['sent', 'viewed'] });
  });
  it('a view past 24 hours raises the second', () => {
    expect({ late: seen.late, events: seen.lateEvents }).toEqual({ late: true, events: ['sent', 'viewed', 'viewed'] });
  });
  it('two counted views change nothing staff read of the invoice, and its version stays', () => {
    expect({ after: seen.after, versions: seen.versions[1] }).toEqual({ after: seen.before, versions: seen.versions[0] });
  });
});

describe('the event', () => {
  const seen = { events: [] as Event[], expected: {} as Record<string, unknown>, keys: [] as string[], words: false, sameTransaction: null as boolean | null, acme: '' };
  const faults = { failed: '', failedMark: null as string | null, failedEvents: [] as string[], next: '' as boolean | string, nextEvents: [] as string[] };
  const lost = { answer: '', mark: null as string | null, events: [] as string[], retry: '' as boolean | string, retryEvents: [] as string[] };
  beforeAll(async () => {
    const who = await person(h, 'Margaret', 'Oyelaran');
    const kit = await product(h, { oneTime: usd(45) });
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ priceId: oneTime(kit).id, quantity: 1 }, { description: 'Bathroom tiling', unitAmount: usd(55), quantity: 1 }] }), 'drafting');
    const invoice = ok<{ invoices: { invoice: Invoice }[] }>(await owner().call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), 'sending').invoices[0]?.invoice ?? draft;
    ok(await view(invoice), "the payer's view");
    const { rows } = await h.pools.admin.query<{ same: boolean }>(
      `SELECT (SELECT xmin::text FROM payments.invoices WHERE id = $1::uuid) = (SELECT xmin::text FROM outbox_events WHERE event_type = 'payments.invoice.viewed' AND data::text LIKE '%' || $2::text || '%') AS same`,
      [invoice.id, invoice.id],
    );
    seen.sameTransaction = rows[0]?.same ?? null;
    seen.events = viewedOf(await eventsOf(invoice.id));
    seen.expected = { invoiceId: invoice.id, contactId: who.id, amount: invoice.total.amountMicros, amountDue: invoice.amountDue.amountMicros, currency: 'USD', productIds: [kit.id] };
    seen.keys = [...new Set(seen.events.flatMap((e) => Object.keys(e.data)))].filter((k) => !ALLOWED.has(k));
    seen.words = seen.events.some((e) => new RegExp(`Margaret|Oyelaran|Bathroom tiling|Attack kit|@example\\.com|${tokenIn(invoice)}`).test(JSON.stringify(e)));
    seen.acme = h.world.subAccount('Acme').id;

    const second = await sendInvoice(h, who, [['Loft hatch', 50]]);
    await h.failActivityLog(h.world.account('Harbor').id);
    try {
      faults.failed = code(await view(second));
    } finally {
      await h.clearFaults();
    }
    faults.failedMark = (await markOf(second.id)).mark;
    faults.failedEvents = await kindsOf(second.id);
    faults.next = counted(await view(second));
    faults.nextEvents = await kindsOf(second.id);

    const third = await sendInvoice(h, who, [['Loft ladder', 80]]);
    const device = payer();
    const operationId = randomUUID();
    h.loseCommit(VIEW);
    lost.answer = code(await view(third, device, { operationId }));
    lost.mark = (await markOf(third.id)).mark;
    lost.events = await kindsOf(third.id);
    lost.retry = counted(await view(third, device, { operationId }));
    lost.retryEvents = await kindsOf(third.id);
  }, LONG);

  it("names the invoice, its Contact, its total and what is due in millionths, the currency and its line's product, and nothing else", () => {
    expect(seen.events.map((e) => e.data)).toEqual([seen.expected]);
  });
  it("holds no name, address, line's words or the page's token, nor a field beyond ids, amounts and the currency", () => {
    expect({ keys: seen.keys, words: seen.words }).toEqual({ keys: [], words: false });
  });
  it("its record is the invoice, in the invoice's Sub-account", () => {
    expect(seen.events.map((e) => [e.recordKind, e.recordId, e.subAccountId])).toEqual([['invoice', seen.expected['invoiceId'], seen.acme]]);
  });
  it('is written in the transaction that marks the invoice', () => {
    expect(seen.sameTransaction).toBe(true);
  });
  it('a view whose Activity log entry cannot be written fails whole: no mark, no event, and the next view counts once', () => {
    expect(faults).toEqual({ failed: 'internal', failedMark: null, failedEvents: ['sent'], next: true, nextEvents: ['sent', 'viewed'] });
  });
  it('a view whose commit is lost keeps no mark and no event, and the same operation again counts once', () => {
    expect(lost).toEqual({ answer: 'internal', mark: null, events: ['sent'], retry: true, retryEvents: ['sent', 'viewed'] });
  });
});

describe('the same operation id again', () => {
  const seen = { first: '' as boolean | string, again: '' as boolean | string, events: [] as string[], later: '' as boolean | string, laterEvents: [] as string[], lostReply: '' as boolean | string, lostReplyEvents: [] as string[] };
  beforeAll(async () => {
    const who = await person(h, 'Imogen', 'Travers');
    const invoice = await sendInvoice(h, who, [['Loft insulation', 220]]);
    const device = payer();
    const operationId = randomUUID();
    seen.first = counted(await view(invoice, device, { operationId }));
    seen.again = counted(await view(invoice, device, { operationId }));
    seen.events = await kindsOf(invoice.id);
    await h.clock.advance(23 * HOUR);
    seen.later = counted(await view(invoice, device, { operationId }));
    seen.laterEvents = await kindsOf(invoice.id);
    const other = await sendInvoice(h, who, [['Loft boarding', 120]]);
    seen.lostReply = counted(await view(other, payer(), { loseFirstReply: true }));
    seen.lostReplyEvents = await kindsOf(other.id);
  }, LONG);

  it('answers what the first call answered and raises one viewed', () => {
    expect({ first: seen.first, again: seen.again, events: seen.events }).toEqual({ first: true, again: true, events: ['sent', 'viewed'] });
  });
  it('23 hours on it still answers the first call and raises nothing', () => {
    expect({ later: seen.later, events: seen.laterEvents }).toEqual({ later: true, events: ['sent', 'viewed'] });
  });
  it('a view whose reply was lost and sent again raises one viewed', () => {
    expect({ answer: seen.lostReply, events: seen.lostReplyEvents }).toEqual({ answer: true, events: ['sent', 'viewed'] });
  });
});

describe('refused, and nothing raised', () => {
  const draft = { answer: '', events: [] as string[], mark: null as string | null, sentFirst: '' as boolean | string };
  const trashed = { status: '', pageBefore: '', undo: '', answer: '', page: '', events: [] as string[], mark: null as string | null };
  const unknown = { answer: '', page: '', raised: -1 };
  const elsewhere = { answer: '', events: [] as string[], mark: null as string | null };
  const places = { birch: '', acme: '', acmeEvents: [] as (string | null)[], birchEvents: [] as string[], birchMark: null as string | null, birchViewed: 0 };
  beforeAll(async () => {
    const who = await person(h, 'Anders', 'Lindqvist');
    const made = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Decking', unitAmount: usd(70), quantity: 1 }] }), 'drafting');
    draft.answer = code(await view(made));
    draft.events = await kindsOf(made.id);
    draft.mark = (await markOf(made.id)).mark;
    ok(await owner().call('payments.invoices.send', { ids: [made.id], channels: ['email'] }), 'sending the draft');
    draft.sentFirst = counted(await view(made));

    const imported = await h.importer('Acme').driver('internal').call('payments.history.add', { contactId: who.id, amountMicros: 25_000_000, currency: 'USD', paidAt: new Date(h.clock.now() - 40 * DAY).toISOString(), externalId: `inv-${key('x')}` });
    const past = await readInvoice(h, ok<{ invoiceId: string }>(imported, 'importing a past payment').invoiceId);
    trashed.status = past.status;
    trashed.pageBefore = code(await payer().call('payments.invoice-pages.get', { token: tokenIn(past) }));
    trashed.undo = code(await owner().call('activity-log.undo', { entryId: entryOf(imported) }));
    trashed.answer = code(await view(past));
    trashed.page = code(await payer().call('payments.invoice-pages.get', { token: tokenIn(past) }));
    trashed.events = await kindsOf(past.id);
    trashed.mark = (await markOf(past.id)).mark;

    const before = await viewedInAll();
    const none = 'Zk3vQ0m1nR7sT2uW4xY6zA8bC0dE2fG4hJ6kL8mN0pQ';
    unknown.answer = code(await payer().call(VIEW, { token: none }));
    unknown.page = code(await payer().call('payments.invoice-pages.get', { token: none }));
    unknown.raised = (await viewedInAll()) - before;

    const acme = await sendInvoice(h, who, [['Decking oil', 20]]);
    elsewhere.answer = code(await view(acme, payer('Juniper', 'Juniper')));
    elsewhere.events = await kindsOf(acme.id);
    elsewhere.mark = (await markOf(acme.id)).mark;

    const birch = (await sentInvoice(h, { subAccount: 'Birch' })).invoice;
    places.birch = h.world.subAccount('Birch').id;
    places.acme = h.world.subAccount('Acme').id;
    await view(acme, payer(BRAND, 'Birch'));
    places.acmeEvents = viewedOf(await eventsOf(acme.id)).map((e) => e.subAccountId);
    places.birchEvents = (await kindsOf(birch.id)).filter((k) => k === 'viewed');
    places.birchMark = (await markOf(birch.id)).mark;
    ok(await view(birch, payer(BRAND, 'Birch')), "Birch's payer's view");
    places.birchViewed = viewedOf(await eventsOf(birch.id)).filter((e) => e.subAccountId === places.birch).length;
  }, LONG);

  it("a draft's token is not found, raises nothing and leaves no mark: once it is sent, the first view counts", () => {
    expect(draft).toEqual({ answer: 'not_found', events: [], mark: null, sentFirst: true });
  });
  it('the scene: an imported past payment has a paid invoice whose page opens, and the Owner undoes its import', () => {
    expect({ status: trashed.status, pageBefore: trashed.pageBefore, undo: trashed.undo, page: trashed.page }).toEqual({ status: 'paid', pageBefore: 'ok', undo: 'ok', page: 'not_found' });
  });
  it('an invoice in the trash is not found, raises nothing and is not marked', () => {
    expect({ answer: trashed.answer, events: trashed.events, mark: trashed.mark }).toEqual({ answer: 'not_found', events: [], mark: null });
  });
  it("a token that names nothing is refused as the page's own read refuses it, and raises nothing", () => {
    expect({ refused: unknown.answer !== 'ok', asThePageRead: unknown.answer === unknown.page, raised: unknown.raised }).toEqual({ refused: true, asThePageRead: true, raised: 0 });
  });
  it("Acme's token on another Account's host is refused, raises nothing and leaves no mark", () => {
    expect({ refused: elsewhere.answer !== 'ok', events: elsewhere.events, mark: elsewhere.mark }).toEqual({ refused: true, events: ['sent'], mark: null });
  });
  it("a view of Acme's invoice is raised in Acme alone and touches nothing of Birch's, whichever Sub-account the request names", () => {
    expect({ acmeEvents: places.acmeEvents, birchEvents: places.birchEvents, birchMark: places.birchMark }).toEqual({ acmeEvents: [places.acme], birchEvents: [], birchMark: null });
  });
  it("a view of Birch's invoice is raised once, in Birch", () => {
    expect(places.birchViewed).toBe(1);
  });
});

describe('an undo of a staff change to a viewed invoice', () => {
  const sameDay = { attached: '', first: '' as boolean | string, undo: '', files: -1, events: [] as string[] };
  const nextDay = { first: '' as boolean | string, attached: '', second: '' as boolean | string, undo: '', files: -1, events: [] as string[] };
  beforeAll(async () => {
    const filesOf = async (id: string) => ok<{ invoices: { id: string; attachments: unknown[] }[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id)?.attachments.length ?? -1;
    const rosalind = await person(h, 'Rosalind', 'Okafor');
    const one = await sendInvoice(h, rosalind, [['Conservatory glazing', 400]]);
    const attached = await owner().call('payments.invoices.attachments.add', { id: one.id, ...file('glazing-spec.txt', 'Toughened glass, 6 mm.') });
    sameDay.attached = code(attached);
    sameDay.first = counted(await view(one));
    sameDay.undo = code(await owner().call('activity-log.undo', { entryId: entryOf(attached) }));
    sameDay.files = await filesOf(one.id);
    await h.clock.advance(HOUR);
    await view(one);
    sameDay.events = await kindsOf(one.id);

    const leopold = await person(h, 'Leopold', 'Brandt');
    const two = await sendInvoice(h, leopold, [['Driveway resurfacing', 900]]);
    nextDay.first = counted(await view(two));
    const later = await owner().call('payments.invoices.attachments.add', { id: two.id, ...file('site-plan.txt', 'Tarmac, 60 square metres.') });
    nextDay.attached = code(later);
    await h.clock.advance(25 * HOUR);
    nextDay.second = counted(await view(two));
    nextDay.undo = code(await owner().call('activity-log.undo', { entryId: entryOf(later) }));
    nextDay.files = await filesOf(two.id);
    await h.clock.advance(HOUR);
    await view(two);
    nextDay.events = await kindsOf(two.id);
  }, LONG);

  it('the scene: each attachment was added and undone (the file is off the invoice), and the views before each undo counted', () => {
    expect({ a: [sameDay.attached, sameDay.first, sameDay.undo, sameDay.files], b: [nextDay.first, nextDay.attached, nextDay.second, nextDay.undo, nextDay.files] }).toEqual({ a: ['ok', true, 'ok', 0], b: [true, 'ok', true, 'ok', 0] });
  });
  it('regression: staff undo an attachment added before the first view, and a reload an hour later raises no second viewed', () => {
    expect(sameDay.events).toEqual(['sent', 'viewed']);
  });
  it("regression: an undo of an attachment added between two days' views does not bring the first day's mark back, so a reload an hour after the second viewed raises no third", () => {
    expect(nextDay.events).toEqual(['sent', 'viewed', 'viewed']);
  });
});

describe('a voided or paid invoice', () => {
  type Seen = { events: string[]; mark: string | null };
  const sentThenVoided = { void: '', events: [] as string[], mark: null as string | null };
  const draftVoided = { void: '', events: [] as string[], mark: null as string | null };
  const viewedThenVoided = { first: '' as boolean | string, markBefore: null as string | null, void: '', events: [] as string[], mark: null as string | null };
  const voidUndone = { void: '', undo: '', status: '', events: [] as string[], mark: null as string | null };
  const paid = { status: '', events: [] as string[], mark: null as string | null };
  const look = async (invoiceId: string): Promise<Seen> => ({ events: await kindsOf(invoiceId), mark: (await markOf(invoiceId)).mark });
  const voidOf = (id: string) => owner().call('payments.invoices.void', { id });
  beforeAll(async () => {
    const who = await person(h, 'Philippa', 'Danforth');

    const one = await sendInvoice(h, who, [['Gutter replacement', 240]]);
    sentThenVoided.void = code(await voidOf(one.id));
    await view(one);
    await view(one);
    Object.assign(sentThenVoided, await look(one.id));

    const made = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: who.id, lines: [{ description: 'Fascia boards', unitAmount: usd(85), quantity: 1 }] }), 'drafting');
    draftVoided.void = code(await voidOf(made.id));
    await view(made);
    await view(made);
    Object.assign(draftVoided, await look(made.id));

    const three = await sendInvoice(h, who, [['Soffit vents', 60]]);
    viewedThenVoided.first = counted(await view(three));
    viewedThenVoided.markBefore = (await markOf(three.id)).mark;
    viewedThenVoided.void = code(await voidOf(three.id));
    await h.clock.advance(25 * HOUR);
    await view(three);
    Object.assign(viewedThenVoided, await look(three.id));

    const four = await sendInvoice(h, who, [['Downpipe repair', 45]]);
    const voided = await voidOf(four.id);
    voidUndone.void = code(voided);
    voidUndone.undo = code(await owner().call('activity-log.undo', { entryId: entryOf(voided) }));
    voidUndone.status = (await readInvoice(h, four.id)).status;
    await view(four);
    Object.assign(voidUndone, await look(four.id));

    const five = await sendInvoice(h, who, [['Roof moss treatment', 150]]);
    await payInvoice(h, five);
    await settle();
    paid.status = (await readInvoice(h, five.id)).status;
    await view(five);
    Object.assign(paid, await look(five.id));
  }, LONG);

  it('the scene: each void was taken, the view before the third counted, and the paid invoice is paid', () => {
    expect({ voids: [sentThenVoided.void, draftVoided.void, viewedThenVoided.void, voidUndone.void], first: viewedThenVoided.first, paid: paid.status }).toEqual({ voids: ['ok', 'ok', 'ok', 'ok'], first: true, paid: 'paid' });
  });
  it('an invoice voided after it was sent raises no viewed, however often its page is opened, and is not marked', () => {
    expect({ events: sentThenVoided.events, mark: sentThenVoided.mark }).toEqual({ events: ['sent', 'voided'], mark: null });
  });
  it('a draft voided before it was ever sent raises no viewed when its link is opened, and is not marked', () => {
    expect({ events: draftVoided.events, mark: draftVoided.mark }).toEqual({ events: ['voided'], mark: null });
  });
  it('a view counted and then voided raises no later viewed 25 hours on, and the mark stays as the counted view left it', () => {
    expect({ events: viewedThenVoided.events, mark: viewedThenVoided.mark, marked: viewedThenVoided.markBefore !== null }).toEqual({ events: ['sent', 'viewed', 'voided'], mark: viewedThenVoided.markBefore, marked: true });
  });
  it('a void cannot be undone: the undo is refused, the invoice stays void, and its next view raises no viewed and marks nothing', () => {
    expect({ undo: voidUndone.undo, status: voidUndone.status, events: voidUndone.events, mark: voidUndone.mark }).toEqual({ undo: 'invalid_input', status: 'void', events: ['sent', 'voided'], mark: null });
  });
  it('a paid invoice still raises viewed when its page is opened, and is marked', () => {
    expect({ events: paid.events, marked: paid.mark !== null }).toEqual({ events: ['sent', 'paid', 'viewed'], marked: true });
  });
});

describe("alongside the invoice's other events", () => {
  const paid = { kinds: [] as string[], due: [] as unknown[], totals: [] as number[] };
  const late = { overdue: [] as unknown[], partIds: [] as string[], views: [] as (boolean | string)[], viewed: 0, due: [] as unknown[] };
  beforeAll(async () => {
    const ingrid = await person(h, 'Ingrid', 'Solvang');
    const one = await sendInvoice(h, ingrid, [['Loft conversion', 300]], { allowPartial: true, dueOn: day(30) });
    ok(await view(one), 'the first view');
    await payInvoice(h, one, usd(100));
    paid.totals.push((await readInvoice(h, one.id)).total.amountMicros);
    await h.clock.advance(DAY);
    ok(await view(one), "the next day's view");
    await payInvoice(h, one, usd(200));
    await settle();
    paid.totals.push((await readInvoice(h, one.id)).total.amountMicros);
    const events = await eventsOf(one.id);
    paid.kinds = kinds(events);
    paid.due = viewedOf(events).map((e) => e.data['amountDue']);

    const tobias = await person(h, 'Tobias', 'Wexford');
    const two = await sendInvoice(h, tobias, [['Garden wall', 300]], { paymentSchedule: [{ dueOn: day(3), amount: usd(100) }, { dueOn: day(10), amount: usd(200) }], lateFee: { kind: 'none' } });
    const listed = ok<{ invoices: { id: string; paymentSchedule: { id: string }[] | null }[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === two.id);
    late.partIds = (listed?.paymentSchedule ?? []).map((p) => p.id);
    late.views.push(counted(await view(two)));
    for (let i = 0; i < 12; i++) {
      await h.clock.advance(DAY);
      await settle(2);
      late.views.push(counted(await view(two)));
    }
    await settle();
    const all = await eventsOf(two.id);
    late.overdue = all.filter((e) => e.type === 'payments.invoice.overdue').map((e) => e.data['partId']);
    late.viewed = viewedOf(all).length;
    late.due = [...new Set(viewedOf(all).map((e) => e.data['amountDue']))];
  }, LONG);

  it('a view before and after a part payment leaves sent, partly paid and paid as they were, and no total moves', () => {
    expect({ kinds: paid.kinds, totals: paid.totals }).toEqual({ kinds: ['sent', 'viewed', 'partly-paid', 'viewed', 'paid'], totals: [300_000_000, 300_000_000] });
  });
  it('each viewed names what was due when the page was opened', () => {
    expect(paid.due).toEqual([300_000_000, 200_000_000]);
  });
  it('a page opened every day leaves overdue told once for each part of the schedule', () => {
    expect(late.overdue).toEqual(late.partIds);
    expect(late.partIds.length).toBe(2);
  });
  it('and each of those thirteen days raises its own viewed, for the whole amount still due', () => {
    expect({ views: late.views, viewed: late.viewed, due: late.due }).toEqual({ views: Array.from({ length: 13 }, () => true), viewed: 13, due: [300_000_000] });
  });
});

describe('the workflow trigger invoice.changed, change viewed', () => {
  type Run = { id: string; status: string; record: { kind: string; id: string } | null; test?: boolean };
  const MODULES = ['contacts', 'companies', 'opportunities', 'tasks', 'projects', 'custom-objects', 'notes', 'workflows', 'conversations', 'calendars', 'payments', 'phone', 'email', 'memberships', 'marketing', 'reputation'];
  const every = (except: readonly string[] = []) => Object.fromEntries(MODULES.filter((m) => !except.includes(m)).map((m) => [m, ROLE_ACTIONS]));
  const body = 'Pay page opened: change [{{trigger.change}}] invoice [{{trigger.invoiceId}}] total [{{trigger.amount}}] due [{{trigger.amountDue}}]';
  const listening = (options: Record<string, unknown>): Record<string, unknown> => {
    const step: Step = { id: key('note'), kind: 'note', body, next: null };
    return { format: 1, triggers: [{ id: key('t'), kind: 'invoice.changed', options, filter: null, start: step.id }], steps: [step], settings: {} };
  };
  const runsOf = async (workflowId: string, subAccount = 'Acme'): Promise<Run[]> =>
    ok<{ enrollments: Run[] }>(await owner(subAccount).call('workflows.enrollments.list', { workflowId, limit: 200 }), 'listing Enrollments').enrollments.filter((e) => e.test !== true);
  async function held(workflowId: string): Promise<string> {
    const rows: string[] = [];
    for (const run of await runsOf(workflowId)) {
      const { rows: e } = await h.pools.admin.query<{ row: string }>('SELECT row_to_json(e)::text AS row FROM workflow_enrollments e WHERE id = $1', [run.id]);
      rows.push(...e.map((r) => r.row));
    }
    const { rows: n } = await h.pools.migrator.query<{ row: string }>("SELECT row_to_json(n)::text AS row FROM record_notes n WHERE created_by_kind = 'workflow' AND created_by_id = $1", [workflowId]);
    return [...rows, ...n.map((r) => r.row)].join(' ').toLowerCase();
  }
  const who = (ids: Record<string, string>, runs: Run[]) => runs.map((r) => Object.entries(ids).find(([, id]) => id === r.record?.id)?.[0] ?? `another Record ${r.record?.id}`).sort();

  const seen = {
    any: [] as string[],
    forProduct: [] as string[],
    voided: [] as string[],
    blind: [] as string[],
    birch: [] as string[],
    anyText: '',
    blindText: '',
    invoiceId: '',
    productId: '',
    views: [] as (boolean | string)[],
  };
  beforeAll(async () => {
    const kit = await product(h, { oneTime: usd(45) });
    const sam = rest(h, 'Sam');
    const any = (await live(h, listening({ change: 'viewed' }), sam)).id;
    const forProduct = (await live(h, listening({ change: 'viewed', productId: kit.id }), sam)).id;
    const voided = (await live(h, listening({ change: 'voided' }), sam)).id;
    let blind = '';
    await asRole(h, 'Kim', { rights: every(['payments']) }, async () => {
      blind = (await live(h, listening({ change: 'viewed' }), rest(h, 'Kim'))).id;
    });
    const birch = (await live(h, listening({ change: 'viewed' }), owner('Birch'))).id;

    const beatrice = await person(h, 'Beatrice', 'Nakamura');
    const cormac = await person(h, 'Cormac', 'Whitlock');
    const draft = ok<Invoice>(await owner().call('payments.invoices.create', { contactId: beatrice.id, lines: [{ priceId: oneTime(kit).id, quantity: 1 }, { description: 'Fitting', unitAmount: usd(55), quantity: 1 }] }), 'drafting');
    const withKit = ok<{ invoices: { invoice: Invoice }[] }>(await owner().call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), 'sending').invoices[0]?.invoice ?? draft;
    const plain = await sendInvoice(h, cormac, [['Tree surgery', 310]]);
    const inBirch = await sentInvoice(h, { subAccount: 'Birch' });
    await settle();
    const device = payer();
    seen.views.push(counted(await view(withKit, device)), counted(await view(withKit, device)), counted(await view(withKit)));
    seen.views.push(counted(await view(plain)), counted(await view(inBirch.invoice)));
    for (let i = 0; i < 40; i++) {
      await settle(1);
      const [a, b, c] = [await runsOf(any), await runsOf(blind), await runsOf(birch, 'Birch')];
      if (a.length >= 2 && b.length >= 2 && c.length >= 1 && [...a, ...b, ...c].every((r) => r.status !== 'active')) break;
    }
    await settle(6);
    const ids: Record<string, string> = { Beatrice: beatrice.id, Cormac: cormac.id, "Birch's payer": inBirch.contactId };
    seen.any = who(ids, await runsOf(any));
    seen.forProduct = who(ids, await runsOf(forProduct));
    seen.voided = who(ids, await runsOf(voided));
    seen.blind = who(ids, await runsOf(blind));
    seen.birch = who(ids, await runsOf(birch, 'Birch'));
    seen.anyText = await held(any);
    seen.blindText = await held(blind);
    seen.invoiceId = withKit.id.toLowerCase();
    seen.productId = kit.id.toLowerCase();
  }, LONG);

  it('the scene: one view of each invoice counted, the reload and the second device did not', () => {
    expect(seen.views).toEqual([true, false, false, true, true]);
  });
  it("starts once on the Contact of each viewed invoice of its Sub-account, however often the page was opened", () => {
    expect(seen.any).toEqual(['Beatrice', 'Cormac']);
  });
  it("is handed the invoice, its total, its line's product and that it was viewed", () => {
    expect({ invoice: seen.anyText.includes(seen.invoiceId), change: seen.anyText.includes('change [viewed]'), product: seen.anyText.includes(seen.productId), amount: /100000000|100\.00/.test(seen.anyText) }).toEqual({
      invoice: true,
      change: true,
      product: true,
      amount: true,
    });
  });
  it('with a product named, starts only for an invoice that sells it', () => {
    expect(seen.forProduct).toEqual(['Beatrice']);
  });
  it('a workflow on change voided is not started by a view', () => {
    expect(seen.voided).toEqual([]);
  });
  it("a publisher who may not view Payments has the workflow started, handed that it was viewed and no id or amount of the invoice", () => {
    expect({ runs: seen.blind, change: seen.blindText.includes('change [viewed]'), invoice: seen.blindText.includes(seen.invoiceId), product: seen.blindText.includes(seen.productId), amount: /100000000|100\.00/.test(seen.blindText) }).toEqual({
      runs: ['Beatrice', 'Cormac'],
      change: true,
      invoice: false,
      product: false,
      amount: false,
    });
  });
  it("Birch's workflow is started by the view of Birch's invoice alone, and Acme's by none of Birch's", () => {
    expect({ birch: seen.birch, acme: seen.any.includes("Birch's payer") }).toEqual({ birch: ["Birch's payer"], acme: false });
  });
});

describe('the pay page, in a browser', () => {
  const VIEW_PATH = '/api/payments/invoice-pages/view';
  const opened = { first: -1, shown: false, afterOpen: [] as string[], afterReload: -1, secondTab: -1, events: [] as string[] };
  const failing: Record<string, { asked: number; shown: boolean; pay: boolean; errors: string[]; events: string[] }> = {};
  beforeAll(async () => {
    const who: Person = await person(h, 'Odette', 'Vasquez');
    const browser = await h.browser();
    const host = h.world.brand(BRAND).host;
    const address = (invoice: Invoice) => new URL(new URL(invoice.payUrl).pathname, `https://${host}`).href;
    const WAIT = 30_000;
    const tab = async () => {
      const page = await browser.page({ host });
      const calls = { n: 0 };
      page.on('request', (r) => {
        if (r.method() === 'POST' && new URL(r.url()).pathname === VIEW_PATH) calls.n++;
      });
      return { page, calls };
    };
    const answered = (page: Awaited<ReturnType<typeof tab>>['page']) => page.waitForResponse((r) => new URL(r.url()).pathname === VIEW_PATH && r.request().method() === 'POST', { timeout: WAIT });

    const invoice = await sendInvoice(h, who, [['Porch repair', 130]]);
    const one = await tab();
    let done = answered(one.page);
    await one.page.goto(address(invoice));
    await done;
    await one.page.getByTestId('invoice-pay').waitFor({ timeout: WAIT });
    await one.page.waitForTimeout(1_000);
    opened.first = one.calls.n;
    opened.shown = (await one.page.locator('body').innerText()).includes('Porch repair');
    opened.afterOpen = await kindsOf(invoice.id);
    done = answered(one.page);
    await one.page.reload();
    await done;
    await one.page.waitForTimeout(1_000);
    opened.afterReload = one.calls.n;
    const two = await tab();
    done = answered(two.page);
    await two.page.goto(address(invoice));
    await done;
    await two.page.waitForTimeout(1_000);
    opened.secondTab = two.calls.n;
    opened.events = await kindsOf(invoice.id);

    const ways: Record<string, (route: Route) => Promise<void>> = {
      'answered with an error': (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'Something went wrong on our side.' } }) }),
      refused: (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 'forbidden', message: 'A visitor may not call this.' } }) }),
      'answered with no JSON': (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>Bad gateway</body></html>' }),
      'never arriving': (route) => route.abort('failed'),
    };
    for (const [name, way] of Object.entries(ways)) {
      const broken = await sendInvoice(h, who, [['Porch paint', 60]]);
      const { page } = await tab();
      const errors: string[] = [];
      let asked = 0;
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route(`**${VIEW_PATH}`, async (route) => {
        asked++;
        await way(route);
      });
      await page.goto(address(broken));
      await page.getByTestId('invoice-pay').waitFor({ timeout: WAIT }).catch(() => undefined);
      await page.waitForTimeout(2_000);
      const text = await page.locator('body').innerText();
      failing[name] = { asked, shown: text.includes('Porch paint') && text.includes('$60.00'), pay: text.includes('Pay $60.00'), errors, events: await kindsOf(broken.id) };
      await page.close();
    }
  }, LONG);

  it('calls view once as it opens, and viewed is raised', () => {
    expect({ calls: opened.first, shown: opened.shown, events: opened.afterOpen }).toEqual({ calls: 1, shown: true, events: ['sent', 'viewed'] });
  });
  it('a reload and a second tab each call once more, and raise no second viewed', () => {
    expect({ afterReload: opened.afterReload, secondTab: opened.secondTab, events: opened.events }).toEqual({ afterReload: 2, secondTab: 1, events: ['sent', 'viewed'] });
  });
  for (const name of ['answered with an error', 'refused', 'answered with no JSON', 'never arriving']) {
    it(`still shows the invoice and its Pay button, with no error on the page, when the view call is ${name}`, () => {
      expect(failing[name]).toEqual({ asked: 1, shown: true, pay: true, errors: [], events: ['sent'] });
    });
  }
});
