// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { download } from './attack-contacts.ts';
import { OWNER, checkout, code, complete, monthly, ok, rest, said, usd, type Money } from './attack-payments.ts';
import { DAY, bootLifecycle, everyMonth, person, plan, saveCard, type Person } from './attack-payments-lifecycle.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

interface Row {
  id: string;
}
interface Inv extends Row {
  status: string;
  total: Money;
}
interface Coupon extends Row {
  code: string;
}

let h: Harness;
let who: Person;
beforeAll(async () => {
  h = await bootLifecycle();
  who = await person(h, 'Augustine', 'Fairbrother');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const day = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString().slice(0, 10);
const at = (offset: number) => new Date(h.clock.now() + offset * DAY).toISOString();
const unique = () => randomUUID().slice(0, 6).toUpperCase();
const line = (description: string, dollars: number) => ({ description, unitAmount: usd(dollars), quantity: 1 });
const draft = async (description: string, dollars: number, contactId = who.id) => ok<Inv>(await owner().call('payments.invoices.create', { contactId, lines: [line(description, dollars)] }), 'drafting');
function pageOf(outcome: Outcome, what: string): { ids: string[]; cursor: string | null } {
  const data = ok<Record<string, unknown>>(outcome, what);
  const key = Object.keys(data).find((k) => Array.isArray(data[k])) ?? '';
  return { ids: ((data[key] ?? []) as Row[]).map((r) => r.id), cursor: (data['cursor'] ?? null) as string | null };
}
async function rest_(tool: string, input: Record<string, unknown>, cursor: string | null, by = owner()): Promise<string[][]> {
  const pages: string[][] = [];
  for (let n = 0; cursor !== null && n < 300; n++) {
    const page = pageOf(await by.call(tool, { ...input, cursor }), `the next page of ${tool}`);
    pages.push(page.ids);
    cursor = page.cursor;
  }
  return pages;
}
async function walked(tool: string, input: Record<string, unknown>, between: () => Promise<unknown>): Promise<string> {
  const before = pageOf(await owner().call(tool, { ...input, limit: 200 }), `reading ${tool} whole`).ids;
  if (before.length < 3) return `only ${before.length} rows`;
  const limit = Math.max(1, Math.floor(before.length / 3));
  const first = pageOf(await owner().call(tool, { ...input, limit }), `the first page of ${tool}`);
  await between();
  const seen = [...first.ids, ...(await rest_(tool, { ...input, limit }, first.cursor)).flat()];
  if (new Set(seen).size !== seen.length) return 'a row came twice';
  const missed = before.filter((id) => !seen.includes(id)).length;
  if (missed > 0) return `${missed} of ${before.length} rows never came`;
  return JSON.stringify(seen.filter((id) => before.includes(id))) === JSON.stringify(before) ? 'whole' : 'out of order';
}

describe('the Payments lists read a page at a time', () => {
  it('regression: with a row made after the first page, the pages give the list as it stood, each row once and in its order: invoices, estimates, coupons, links, tax rates, shipping rates, gift cards, recurring invoices, subscriptions, checkouts, orders, transactions and products', async () => {
    const tag = unique();
    const kit = await plan(h, [{ amount: usd(18) }, everyMonth(usd(9))], 'Acme', 'Beeswax candles');
    const priceId = kit.prices.find((p) => p.recurring === null)?.id ?? '';
    const card = await saveCard(h, who.id);
    let made = 0;
    const makers: Record<string, () => Promise<unknown>> = {
      'payments.invoices.list': async () => draft(`Candle order ${++made}`, 20 + made),
      'payments.estimates.list': async () => ok(await owner().call('payments.estimates.create', { contactIds: [who.id], lines: [line(`Chandlery quote ${++made}`, 200)], expiresOn: day(30) }), 'drafting an estimate'),
      'payments.coupons.list': async () => ok(await owner().call('payments.coupons.create', { code: `WICK${tag}${++made}`, percentOffBps: 500 }), 'adding a coupon'),
      'payments.links.list': async () => ok(await owner().call('payments.links.create', { name: `Candle link ${++made}`, items: [{ priceId }] }), 'adding a payment link'),
      'payments.taxes.list': async () => ok(await owner().call('payments.taxes.create', { label: `Chandlers levy ${++made}`, rateBps: 100 + made, region: { country: ['IS', 'MT', 'LU', 'EE', 'LV', 'LT', 'SI', 'SK'][made % 8] } }), 'adding a tax rate'),
      'payments.shipping.list': async () => ok(await owner().call('payments.shipping.create', { label: `Parcel band ${++made}`, countries: ['FR'], kind: 'flat', amount: usd(4 + made) }), 'adding a shipping rate'),
      'payments.gift-cards.list': async () => ok(await owner().call('payments.gift-cards.issue', { amount: usd(10), email: `gift.${tag.toLowerCase()}.${++made}@example.com` }), 'issuing a gift card'),
      'payments.invoices.schedules.list': async () =>
        ok(await owner().call('payments.invoices.schedules.create', { contactId: who.id, lines: [line(`Monthly candle box ${++made}`, 30)], interval: 'month', startsOn: day(20), timeZone: 'America/New_York' }), 'adding a recurring invoice'),
      'payments.subscriptions.list': async () => ok(await owner().call('payments.subscriptions.create', { contactId: who.id, priceId: monthly(kit).id, paymentMethodId: card.id }), 'starting a subscription'),
      'payments.checkouts.list': async () => ok(await complete(h, (await checkout(h, [{ priceId }])).id), 'paying a checkout'),
      'payments.orders.list': async () => ok(await complete(h, (await checkout(h, [{ priceId }])).id), 'paying a checkout'),
      'payments.transactions.list': async () => ok(await complete(h, (await checkout(h, [{ priceId }])).id), 'paying a checkout'),
      'payments.products.list': async () => plan(h, [{ amount: usd(7) }], 'Acme', `Candle snuffer ${tag} ${++made}`),
    };
    for (const make of Object.values(makers)) for (let n = 0; n < 4; n++) await make();
    const seen: Record<string, string> = {};
    for (const [tool, make] of Object.entries(makers)) seen[tool] = await walked(tool, {}, make);
    expect(JSON.stringify(seen, null, 1)).toBe(JSON.stringify(Object.fromEntries(Object.keys(makers).map((tool) => [tool, 'whole'])), null, 1));
  });
});

describe('a list whose last row answered moves between two pages', () => {
  const fiveDrafts = async (contactId: string) => {
    const made: Inv[] = [];
    for (const dollars of [20, 40, 60, 80, 100]) made.push(await draft(`Lantern ${dollars}`, dollars, contactId));
    return made;
  };
  const totalsOf = async (ids: string[]) => {
    const all = ok<{ invoices: Inv[] }>(await owner().call('payments.invoices.list', { limit: 200 }), 'listing').invoices;
    return ids.map((id) => (all.find((i) => i.id === id)?.total.amountMicros ?? 0) / 1_000_000);
  };

  it('regression: sorted by total, an invoice made between two pages that sorts before the last row answered comes on no later page, and none comes twice', async () => {
    const buyer = await person(h, 'Rosalie', 'Thornbury');
    const five = await fiveDrafts(buyer.id);
    const input = { contactId: buyer.id, sort: [{ field: 'total', direction: 'asc' }], limit: 2 };
    const first = pageOf(await owner().call('payments.invoices.list', input), 'the first page');
    const cheap = await draft('Lantern wick', 30, buyer.id);
    const later = await rest_('payments.invoices.list', input, first.cursor);
    expect(JSON.stringify({ first: await totalsOf(first.ids), later: await Promise.all(later.map(totalsOf)), cheapCame: later.flat().includes(cheap.id), five: five.length })).toBe(
      JSON.stringify({ first: [20, 40], later: [[60, 80], [100]], cheapCame: false, five: 5 }),
    );
  });

  it('regression: sorted by total, the last row answered is changed to a higher total between two pages: every invoice not yet answered still comes, each once', async () => {
    const buyer = await person(h, 'Lucinda', 'Hartwell');
    const five = await fiveDrafts(buyer.id);
    const input = { contactId: buyer.id, sort: [{ field: 'total', direction: 'asc' }], limit: 2 };
    const first = pageOf(await owner().call('payments.invoices.list', input), 'the first page');
    const moved = first.ids[1] ?? '';
    ok(await owner().call('payments.invoices.update', { id: moved, lines: [line('Lantern 40, brass', 90)] }), 'raising the second draft to 90 USD');
    const later = (await rest_('payments.invoices.list', input, first.cursor)).flat();
    const untouched = five.filter((i) => !first.ids.includes(i.id)).map((i) => i.id);
    expect(JSON.stringify({ first: first.ids.length, missed: (await totalsOf(untouched.filter((id) => !later.includes(id)))).sort((a, b) => a - b), twice: later.length - new Set(later).size }), JSON.stringify(await totalsOf(later))).toBe(
      JSON.stringify({ first: 2, missed: [], twice: 0 }),
    );
  });

  it('regression: of drafts only, the last draft answered is sent between two pages and so leaves the list: every draft not yet answered still comes, each once', async () => {
    const buyer = await person(h, 'Clarissa', 'Pemberley');
    const five = await fiveDrafts(buyer.id);
    const input = { contactId: buyer.id, status: 'draft', limit: 2 };
    const first = pageOf(await owner().call('payments.invoices.list', input), 'the first page');
    ok(await owner().call('payments.invoices.send', { ids: [first.ids[1] ?? ''] }), 'marking the second draft answered as sent');
    const later = (await rest_('payments.invoices.list', input, first.cursor)).flat();
    const untouched = five.filter((i) => !first.ids.includes(i.id)).map((i) => i.id);
    expect(JSON.stringify({ first: await totalsOf(first.ids), missed: (await totalsOf(untouched.filter((id) => !later.includes(id)))).sort((a, b) => a - b), twice: later.length - new Set(later).size }), JSON.stringify(await totalsOf(later))).toBe(
      JSON.stringify({ first: [100, 80], missed: [], twice: 0 }),
    );
  });
});

describe('a cursor carried somewhere else', () => {
  it('regression: to another list, another status, another sort or other words is refused naming cursor, over REST, MCP and the CLI, and a cursor that is no cursor is refused the same way', async () => {
    const tag = unique();
    for (let n = 0; n < 3; n++) ok(await owner().call('payments.coupons.create', { code: `LAMP${tag}${n}`, percentOffBps: 500 }), 'adding a coupon');
    const kit = await plan(h, [{ amount: usd(15) }], 'Acme', 'Lamp oil');
    for (let n = 0; n < 3; n++) ok(await complete(h, (await checkout(h, [{ priceId: kit.prices[0]?.id }])).id), 'paying a checkout');
    const coupons = pageOf(await owner().call('payments.coupons.list', { status: 'active', limit: 1 }), 'the first page of coupons').cursor;
    const orders = pageOf(await owner().call('payments.orders.list', { limit: 1 }), 'the first page of orders').cursor;
    const checkouts = pageOf(await owner().call('payments.checkouts.list', { status: 'paid', limit: 1 }), 'the first page of checkouts').cursor;
    const outcomes = [
      await owner().call('payments.coupons.list', { status: 'off', limit: 1, cursor: coupons }),
      await owner().call('payments.coupons.list', { limit: 1, cursor: coupons }),
      await mcp().call('payments.coupons.list', { status: 'active', query: tag, limit: 1, cursor: coupons }),
      await owner().call('payments.links.list', { limit: 1, cursor: coupons }),
      await owner().call('payments.transactions.list', { limit: 1, cursor: orders }),
      await cli().call('payments.orders.list', { limit: 1, cursor: orders, sort: [{ field: 'total', direction: 'asc' }] }),
      await owner().call('payments.checkouts.list', { status: 'abandoned', limit: 1, cursor: checkouts }),
      await owner().call('payments.checkouts.list', { limit: 1, cursor: checkouts }),
      await owner().call('payments.orders.list', { limit: 1, cursor: 'bm90IGEgY3Vyc29y' }),
    ];
    const kept = [await owner().call('payments.coupons.list', { status: 'active', limit: 1, cursor: coupons }), await owner().call('payments.orders.list', { limit: 1, cursor: orders }), await owner().call('payments.checkouts.list', { status: 'paid', limit: 1, cursor: checkouts })];
    expect(JSON.stringify({ had: [coupons, orders, checkouts].map((c) => c !== null), refused: outcomes.map(code), named: outcomes.map((o) => (o.ok ? '' : (o.error.fields?.[0]?.path ?? ''))), kept: kept.map(code) }), outcomes.map(said).join(' | ').slice(0, 1500)).toBe(
      JSON.stringify({ had: [true, true, true], refused: outcomes.map(() => 'invalid_input'), named: outcomes.map(() => 'cursor'), kept: ['ok', 'ok', 'ok'] }),
    );
  });
});

describe("where a coupon stands, as the coupons list's status filter", () => {
  it('regression: is worked out before the page is cut: pages of one give exactly the active ones although others stand between them; expired wins over scheduled and off, scheduled over off; inactive is every one switched off; and a scheduled one is active once its start has come', async () => {
    const tag = unique();
    const add = async (name: string, extra: Record<string, unknown> = {}, change?: Record<string, unknown>) => {
      const made = ok<Coupon>(await owner().call('payments.coupons.create', { code: `${name}${tag}`, percentOffBps: 1000, ...extra }), `adding ${name}`);
      if (change) ok(await owner().call('payments.coupons.update', { id: made.id, ...change }), `changing ${name}`);
      return made;
    };
    await add('ACTIVEA');
    await add('EXPIRED', {}, { endsAt: at(-1) });
    await add('ACTIVEB', { endsAt: at(20) });
    await add('SCHEDULED', { startsAt: at(2) });
    await add('OFF', {}, { active: false });
    await add('ACTIVEC', { startsAt: at(-3) });
    await add('OFFEXPIRED', {}, { active: false, endsAt: at(-2) });
    await add('OFFSCHEDULED', { startsAt: at(4) }, { active: false });
    const names = async (status: string | undefined, by = owner()) =>
      ok<{ coupons: Coupon[] }>(await by.call('payments.coupons.list', { query: tag, limit: 200, ...(status === undefined ? {} : { status }) }), `listing ${status ?? 'all'}`).coupons.map((c) => c.code.replace(tag, '')).sort();
    const first = pageOf(await owner().call('payments.coupons.list', { query: tag, status: 'active', limit: 1 }), 'the first page of the active ones');
    const paged = [first.ids, ...(await rest_('payments.coupons.list', { query: tag, status: 'active', limit: 1 }, first.cursor))].map((p) => p.length);
    const now = { all: (await names(undefined)).length, active: await names('active'), scheduled: await names('scheduled', mcp()), expired: await names('expired'), off: await names('off'), inactive: await names('inactive', cli()) };
    const unknown = await owner().call('payments.coupons.list', { query: tag, status: 'paused' });
    await h.clock.advance(2 * DAY + 60_000);
    const later = { active: await names('active'), scheduled: await names('scheduled') };
    expect(JSON.stringify({ paged, now, unknown: code(unknown), later }, null, 1)).toBe(
      JSON.stringify(
        {
          paged: [1, 1, 1],
          now: { all: 8, active: ['ACTIVEA', 'ACTIVEB', 'ACTIVEC'], scheduled: ['OFFSCHEDULED', 'SCHEDULED'], expired: ['EXPIRED', 'OFFEXPIRED'], off: ['OFF'], inactive: ['OFF', 'OFFEXPIRED', 'OFFSCHEDULED'] },
          unknown: 'invalid_input',
          later: { active: ['ACTIVEA', 'ACTIVEB', 'ACTIVEC', 'SCHEDULED'], scheduled: ['OFFSCHEDULED'] },
        },
        null,
        1,
      ),
    );
  });
});

describe('an export', () => {
  const csvIds = (csv: string) =>
    csv
      .trim()
      .split('\n')
      .slice(1)
      .map((row) => row.split(',')[0]?.replace(/"/g, '') ?? '');
  const exported = async (tool: string, input: Record<string, unknown>, who_ = OWNER) => {
    const d = rest(h, who_);
    const out = await d.call(tool, input);
    if (!out.ok) return { code: code(out), header: '', ids: [] as string[], count: -1 };
    const job = out.data as { count: number; fileId: string | null };
    const csv = job.fileId ? await download(h, d, job.fileId) : '';
    return { code: 'ok', header: csv.trim().split('\n')[0] ?? '', ids: csvIds(csv), count: job.count };
  };
  const listIds = async (tool: string, input: Record<string, unknown>, who_ = OWNER) => pageOf(await rest(h, who_).call(tool, { ...input, limit: 200 }), `listing ${tool}`).ids;

  it("regression: of orders and of transactions writes the rows the list shows for the same Contact, status, kind, words and sort, in the list's order, and nothing else of the Sub-account", async () => {
    const tag = unique().toLowerCase();
    const kit = await plan(h, [{ amount: usd(26) }], 'Acme', 'Storm lantern');
    const dear = await plan(h, [{ amount: usd(140) }], 'Acme', 'Ship lamp');
    const email = `cordelia.blackwood.${tag}@example.com`;
    const orders: { id: string; paymentIds: string[] }[] = [];
    for (const priceId of [kit.prices[0]?.id, dear.prices[0]?.id, kit.prices[0]?.id]) {
      const started = await checkout(h, [{ priceId }], { customer: { email } });
      orders.push(ok<{ order: { id: string; paymentIds: string[] } }>(await complete(h, started.id), 'paying').order);
    }
    ok(await complete(h, (await checkout(h, [{ priceId: kit.prices[0]?.id }])).id), "someone else's order");
    ok(await owner().call('payments.refunds.create', { paymentId: orders[0]?.paymentIds[0] ?? '', amount: usd(6) }), 'refunding 6 USD of the first');
    const contactId = ok<{ orders: { id: string; contactId: string | null }[] }>(await owner().call('payments.orders.list', { limit: 200 }), 'listing orders').orders.find((o) => o.id === orders[0]?.id)?.contactId ?? '';
    const filters: [string, string, Record<string, unknown>][] = [
      ['payments.orders.export', 'payments.orders.list', { contactId }],
      ['payments.orders.export', 'payments.orders.list', { contactId, sort: [{ field: 'total', direction: 'desc' }] }],
      ['payments.orders.export', 'payments.orders.list', { ids: [orders[2]?.id ?? '', orders[0]?.id ?? ''] }],
      ['payments.orders.export', 'payments.orders.list', { query: 'no order says this' }],
      ['payments.transactions.export', 'payments.transactions.list', { contactId }],
      ['payments.transactions.export', 'payments.transactions.list', { contactId, kind: 'refund' }],
      ['payments.transactions.export', 'payments.transactions.list', { contactId, kind: 'payment', sort: [{ field: 'amount', direction: 'asc' }] }],
    ];
    const seen: unknown[] = [];
    for (const [exportTool, listTool, input] of filters) {
      const file = await exported(exportTool, input);
      const list = await listIds(listTool, input);
      seen.push([file.code, list.length, file.count, JSON.stringify(file.ids) === JSON.stringify(list)]);
    }
    const paged = await owner().call('payments.orders.export', { contactId, limit: 1 });
    expect(JSON.stringify({ seen, paged: code(paged) }), said(paged)).toBe(
      JSON.stringify({ seen: [['ok', 3, 3, true], ['ok', 3, 3, true], ['ok', 2, 2, true], ['ok', 0, 0, true], ['ok', 4, 4, true], ['ok', 1, 1, true], ['ok', 3, 3, true]], paged: 'invalid_input' }),
    );
  });

  it("regression: by a User whose Role shows only the Contacts assigned to them writes that User's own list: the order of the Contact given to them and not another buyer's, which the Owner's export holds; and one whose Role hides email gets the paid checkouts with no email column", async () => {
    const tag = unique().toLowerCase();
    const kit = await plan(h, [{ amount: usd(31) }], 'Acme', 'Hurricane lamp');
    const email = `ottoline.merriweather.${tag}@example.com`;
    const started = await checkout(h, [{ priceId: kit.prices[0]?.id }], { customer: { email } });
    const order = ok<{ order: { id: string } }>(await complete(h, started.id), 'paying').order;
    const hers = ok<{ order: { id: string } }>(await complete(h, (await checkout(h, [{ priceId: kit.prices[0]?.id }], { customer: { email: `sybil.ravenscroft.${tag}@example.com` } })).id), 'paying the second').order;
    const hersContact = ok<{ orders: { id: string; contactId: string | null }[] }>(await owner().call('payments.orders.list', { limit: 200 }), 'listing orders').orders.find((o) => o.id === hers.id)?.contactId ?? '';
    ok(await owner().call('records.owner.set', { recordId: hersContact, ownerId: h.world.user('Sam').id }), 'giving the second buyer to Sam');
    const ownerFile = await exported('payments.orders.export', {});
    const ownerCheckouts = await exported('payments.checkouts.export', { status: 'paid' });
    const assigned = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, payments: STAFF_ACTIONS }, onlyAssigned: true }, async () => {
      const file = await exported('payments.orders.export', {}, 'Sam');
      const list = await listIds('payments.orders.list', {}, 'Sam');
      const money = await exported('payments.transactions.export', {}, 'Sam');
      const moneyList = await listIds('payments.transactions.list', {}, 'Sam');
      return { code: file.code, same: JSON.stringify(file.ids) === JSON.stringify(list), holdsOwn: file.ids.includes(hers.id), holdsOther: file.ids.includes(order.id), money: money.code, moneySame: JSON.stringify(money.ids) === JSON.stringify(moneyList), moneyRows: money.ids.length > 0 };
    });
    const noEmail = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, payments: STAFF_ACTIONS }, hiddenFields: ['email'] }, async () => {
      const d = rest(h, 'Sam');
      const out = ok<{ fileId: string | null }>(await d.call('payments.checkouts.export', { status: 'paid' }), 'exporting the paid checkouts as Sam');
      const csv = out.fileId ? await download(h, d, out.fileId) : '';
      return { header: csv.trim().split('\n')[0]?.includes('email'), holdsEmail: csv.includes(email), rows: csvIds(csv).includes(started.id) };
    });
    expect(JSON.stringify({ owner: [ownerFile.ids.includes(order.id), ownerFile.ids.includes(hers.id), ownerCheckouts.header.includes('email'), ownerCheckouts.ids.includes(started.id)], assigned, noEmail })).toBe(
      JSON.stringify({ owner: [true, true, true, true], assigned: { code: 'ok', same: true, holdsOwn: true, holdsOther: false, money: 'ok', moneySame: true, moneyRows: true }, noEmail: { header: false, holdsEmail: false, rows: true } }),
    );
  });
});
