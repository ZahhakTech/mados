// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { newId } from '@mados/shared';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, loggedBy, ok } from './attack-records.ts';
import { checkCsvPages } from './attack-mcp-csv-pages.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const BRAND = 'Harbor Digital';
const DAY = 86_400_000;
const MINUTE = 60_000;
const HEADER = ['id', 'subAccountId', 'opId', 'item', 'direction', 'units', 'unitsOut', 'priceVersion', 'outcome', 'charge', 'clientCharge', 'currency', 'clientCurrency', 'providerRef', 'happenedAt'];
const COL = { id: 0, subAccountId: 1, opId: 2, item: 3, direction: 4, units: 5, unitsOut: 6, priceVersion: 7, outcome: 8, charge: 9, clientCharge: 10, currency: 11, clientCurrency: 12, providerRef: 13, happenedAt: 14 } as const;
const FORMULA_ITEM = '=HYPERLINK("https://pay.example.com","sms")';
const LIGHTHOUSE_DAYS = 400;

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, place: string | null = null): Driver => h.as(who, { subAccount: place }).driver('rest');
const why = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let i = 0;
  let quoted = false;
  let closed = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
    quoted = false;
    closed = false;
  };
  while (i < text.length) {
    const c = text[i] ?? '';
    if (quoted && !closed) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        closed = true;
        i++;
        continue;
      }
      cell += c;
      i++;
      continue;
    }
    if (c === ',') {
      endCell();
      i++;
      continue;
    }
    if (c === '\n' || (c === '\r' && text[i + 1] === '\n')) {
      endCell();
      rows.push(row);
      row = [];
      i += c === '\r' ? 2 : 1;
      continue;
    }
    if (closed) throw new Error(`text after a closing quote at ${i}: ${JSON.stringify(text.slice(Math.max(0, i - 20), i + 20))}`);
    if (c === '\r') throw new Error(`a lone carriage return outside quotes at ${i}`);
    if (c === '"') {
      if (cell !== '') throw new Error(`a quote inside an unquoted cell at ${i}`);
      quoted = true;
      i++;
      continue;
    }
    cell += c;
    i++;
  }
  if (quoted && !closed) throw new Error('a quoted cell never closed');
  if (cell !== '' || row.length > 0 || quoted) {
    endCell();
    rows.push(row);
  }
  return rows;
}

const RUNS = /^[ \u00a0"]*[=+\-@\t\r]/;
const NUMBER = /^[+-][\d\s().]*$/;
const runs = (cell: string): boolean => RUNS.test(cell) && !NUMBER.test(cell);
const inertOf = (stored: string): string => (runs(stored) ? `'${stored}` : stored);
const running = (rows: readonly string[][]): string[] => rows.flatMap((row) => row.filter(runs).map((cell) => JSON.stringify(cell)));

interface Money {
  amountMicros: number;
  currency: string;
}
interface Use {
  id: string;
  subAccountId: string;
  opId: string;
  item: string;
  direction: string;
  units: number;
  unitsOut: number;
  priceVersion: number;
  outcome: string;
  charge: Money | null;
  clientCharge: Money | null;
  providerRef: string | null;
  happenedAt: string;
}
interface Listed {
  usage: Use[];
  cursor: string | null;
  totals: { count: number; charge: Money | null; clientCharge: Money | null };
}
interface Exported {
  id: string;
  status: string;
  count: number;
  fileId: string | null;
  fileName: string;
  csv: string;
}
interface Export {
  outcome: Outcome;
  out: Exported | null;
  rows: string[][];
  data: string[][];
  entries: number;
}

const csvOf = (out: Exported | null): string[][] => (out === null ? [] : readCsv(out.csv));

async function exportAs(d: Driver, input: Record<string, unknown> = {}, options: { approvalId?: string; operationId?: string } = {}): Promise<Export> {
  const logged = await loggedBy(h, 'wallet.usage.export', () => d.call('wallet.usage.export', input, options));
  const out = logged.outcome.ok ? (logged.outcome.data as Exported) : null;
  const rows = csvOf(out);
  if (out !== null) expect(rows[0], 'the header').toEqual(HEADER);
  return { outcome: logged.outcome, out, rows, data: rows.slice(1), entries: logged.entries };
}

async function listAll(d: Driver, input: Record<string, unknown> = {}): Promise<{ usage: Use[]; totals: Listed['totals'] }> {
  const usage: Use[] = [];
  let cursor: string | null = null;
  let totals: Listed['totals'];
  do {
    const page: Listed = ok(await d.call('wallet.usage.list', { ...input, limit: 200, ...(cursor === null ? {} : { cursor }) }), `wallet.usage.list ${JSON.stringify(input)}`);
    usage.push(...page.usage);
    cursor = page.cursor;
    totals = page.totals;
  } while (cursor !== null);
  return { usage, totals };
}

function rowOf(u: Use): string[] {
  return [
    u.id,
    u.subAccountId,
    u.opId,
    u.item,
    u.direction,
    String(u.units),
    String(u.unitsOut),
    String(u.priceVersion),
    u.outcome,
    u.charge === null ? '' : String(u.charge.amountMicros),
    u.clientCharge === null ? '' : String(u.clientCharge.amountMicros),
    u.charge?.currency ?? '',
    u.clientCharge?.currency ?? '',
    u.providerRef ?? '',
    u.happenedAt,
  ].map(inertOf);
}

const idsOf = (e: Export): string[] => e.data.map((r) => r[COL.id] ?? '');
const subsOf = (e: Export): string[] => [...new Set(e.data.map((r) => r[COL.subAccountId] ?? ''))].sort();
const exportsStored = async (): Promise<number> => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM wallet.usage_export')).rows[0]?.n ?? 0);

const harbor = (): string => h.world.account('Harbor').id;
const kestrel = (): string => h.world.account('Kestrel').id;
const days: string[] = [];
const at = (day: string, minute: number): Date => new Date(Date.parse(`${day}T10:00:00Z`) + minute * MINUTE);

const made: Record<'quayside' | 'oldMill' | 'tidewater' | 'lighthouse', { id: string; name: string }> = {
  quayside: { id: '', name: `Quayside Bakery ${newId().slice(-4)}` },
  oldMill: { id: '', name: `Old Mill Pottery ${newId().slice(-4)}` },
  tidewater: { id: '', name: `Tidewater Plumbing ${newId().slice(-4)}` },
  lighthouse: { id: '', name: `Lighthouse Marine Supply ${newId().slice(-4)}` },
};
const tricky: { opId: string; providerRef: string; item?: string; inbound?: boolean }[] = [
  { opId: `=cmd|' /C calc'!A0 ${randomUUID()}`, providerRef: '=HYPERLINK("https://pay.example.com","Refund")' },
  { opId: `+SUM(1,2) ${randomUUID()}`, providerRef: '@SUM(A1:A9)' },
  { opId: `-2+3+cmd|' /C calc'!A0 ${randomUUID()}`, providerRef: '\t=1+1' },
  { opId: `\r=1+1, "quoted"\nnext line ${randomUUID()}`, providerRef: ' "=Nadia Petrov"' },
  { opId: `\u00a0+cmd ${randomUUID()}`, providerRef: '-42', inbound: true },
  { opId: `@risk ${randomUUID()}`, providerRef: 'SM-plain, with "quotes"\r\nand a line break', item: FORMULA_ITEM, inbound: true },
];
let tidewaterUses: Use[] = [];
let oldMillUses: Use[] = [];

let wallet: Wallet;

async function charge(subAccountId: string, item: string, when: Date, o: { units?: bigint; opId?: string; providerRef?: string; inbound?: boolean; w?: Wallet; accountId?: string } = {}): Promise<string> {
  const w = o.w ?? wallet;
  const accountId = o.accountId ?? harbor();
  const units = o.units ?? 1n;
  const opId = o.opId ?? `op-${randomUUID()}`;
  const providerRef = o.providerRef ?? `SM${randomUUID().replace(/-/g, '')}`;
  if (o.inbound === true) {
    const r = await w.charge({ subAccountId, accountId, opId, provider: 'twilio', providerRef, item, quantity: units, direction: 'inbound', happenedAt: when });
    if (r !== 'charged' && r !== 'deferred') throw new Error(`charging ${item}: ${r}`);
    return opId;
  }
  const reserved = await w.reserve({ subAccountId, opId, item, units });
  if (reserved.status === 'refused') throw new Error(`reserving ${item}: ${reserved.reason}`);
  await w.markAttempted(subAccountId, opId);
  await w.saveProviderRef(subAccountId, opId, providerRef);
  await w.settle({ subAccountId, opId, provider: 'twilio', providerRef, reservationId: reserved.reservationId, item, quantity: units, quantityOut: 0n, direction: 'outbound', happenedAt: when });
  return opId;
}

async function create(key: keyof typeof made): Promise<void> {
  made[key].id = ok<{ id: string }>(await rest(OWNER).call('clients.create', { name: made[key].name, timeZone: 'America/New_York' }), `creating ${made[key].name}`).id;
  await wallet.openSubAccount({ accountId: harbor(), subAccountId: made[key].id });
}

beforeAll(async () => {
  h = await bootRecords({ engine: true });
  ok(await rest(OWNER).call('wallet.topups.create', { amount: { amountMicros: 50_000_000, currency: 'USD' } }), "Harbor's Owner tops up");
  const today = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  for (const back of [12, 8, 3]) days.push(new Date(today - back * DAY).toISOString().slice(0, 10));
  const [d1 = '', d2 = '', d3 = ''] = days;

  wallet = new Wallet(h.pools.migrator, defaultConfig());
  await wallet.openAccount({ accountId: harbor() });
  await wallet.publishPrices(1, new Date('2000-01-01T00:00:00Z'), { [FORMULA_ITEM]: { price: 8_300n, cost: 7_900n, provider: 'carrier' } });
  await wallet.reloadPrices();
  for (const place of ['Acme', 'Birch', 'Cedar']) await wallet.openSubAccount({ accountId: harbor(), subAccountId: sub(place) });
  for (const key of Object.keys(made) as (keyof typeof made)[]) await create(key);

  for (let i = 0; i < 3; i++) await charge(sub('Acme'), 'sms.out', at(d1, i));
  await charge(sub('Acme'), 'voice.out', at(d2, 0), { units: 2n });
  for (let i = 0; i < 2; i++) await charge(sub('Birch'), 'sms.out', at(d2, 10 + i));
  await charge(sub('Birch'), 'prospects.search', at(d3, 0));
  await charge(sub('Birch'), 'sms.in', at(d3, 1), { inbound: true });
  await charge(sub('Cedar'), 'sms.out', at(d3, 2));
  for (const [i, t] of tricky.entries()) {
    await charge(made.quayside.id, t.item ?? (t.inbound === true ? 'sms.in' : 'sms.out'), at(d2, 20 + i), { opId: t.opId, providerRef: t.providerRef, ...(t.inbound === true ? { inbound: true } : {}) });
  }
  for (let i = 0; i < 2; i++) await charge(made.oldMill.id, 'sms.out', at(d2, 30 + i));
  for (let i = 0; i < 2; i++) await charge(made.tidewater.id, 'sms.out', at(d1, 30 + i));
  for (let i = 0; i < LIGHTHOUSE_DAYS; i++) await charge(made.lighthouse.id, 'sms.in', new Date(today - (20 + i) * DAY + 9 * 3_600_000), { inbound: true });

  tidewaterUses = (await listAll(rest(OWNER), { subAccountId: made.tidewater.id })).usage;
  oldMillUses = (await listAll(rest(OWNER), { subAccountId: made.oldMill.id })).usage;
  if (tidewaterUses.length !== 2 || oldMillUses.length !== 2) throw new Error(`Tidewater ${tidewaterUses.length} and Old Mill ${oldMillUses.length} uses, not 2 each`);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("Harbor's Owner", () => {
  it('exports every Sub-account charged, each row with our charge in USD, the count and a dated .csv name; nothing kept as a file', async () => {
    const e = await exportAs(rest(OWNER));
    expect(why(e.outcome)).toBe('ok');
    const listed = await listAll(rest(OWNER));
    expect(e.out?.count).toBe(listed.totals.count);
    expect(e.data.length).toBe(listed.totals.count);
    expect(subsOf(e)).toEqual([sub('Acme'), sub('Birch'), sub('Cedar'), ...Object.values(made).map((m) => m.id)].sort());
    expect(e.data.filter((r) => r[COL.charge] === '' || r[COL.currency] !== 'USD').length, 'rows without our charge').toBe(0);
    expect(e.data.reduce((n, r) => n + Number(r[COL.charge]), 0), 'the charges add up to the totals').toBe(listed.totals.charge?.amountMicros);
    expect(e.out?.status).toBe('finished');
    expect(e.out?.fileId).toBeNull();
    expect(e.out?.fileName).toMatch(/^usage-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(e.entries, 'one Activity log entry').toBe(1);
  });

  it('every filter (Sub-account, item, days, together) gives the rows wallet.usage.list pages to its end, oldest first, cell for cell, with its count', async () => {
    const [d1 = '', d2 = '', d3 = ''] = days;
    const asks: Record<string, unknown>[] = [
      {},
      { subAccountId: sub('Acme') },
      { subAccountId: made.quayside.id },
      { item: 'sms.out' },
      { item: FORMULA_ITEM },
      { item: 'sms.in', subAccountId: sub('Birch') },
      { from: d2 },
      { to: d2 },
      { from: d2, to: d2 },
      { from: d1, to: d3, item: 'voice.out' },
      { from: d1, to: d1, subAccountId: sub('Acme') },
      { item: 'no.such.item' },
      { from: '2001-01-01', to: '2001-12-31' },
    ];
    for (const input of asks) {
      const what = JSON.stringify(input);
      const listed = await listAll(rest(OWNER), input);
      const e = await exportAs(rest(OWNER), input);
      expect(why(e.outcome), what).toBe('ok');
      expect(e.out?.count, what).toBe(listed.totals.count);
      expect(e.data, what).toEqual([...listed.usage].reverse().map(rowOf));
    }
    const acmeDay1 = await exportAs(rest(OWNER), { subAccountId: sub('Acme'), from: d1, to: d1 });
    expect(acmeDay1.data.map((r) => r[COL.item])).toEqual(['sms.out', 'sms.out', 'sms.out']);
    const calls = await exportAs(rest(OWNER), { item: 'voice.out' });
    expect(calls.data.map((r) => [r[COL.subAccountId], r[COL.units]])).toEqual([[sub('Acme'), '2']]);
  });

  it('a range ending before it starts is refused at `to`, and writes nothing', async () => {
    const before = await exportsStored();
    const e = await exportAs(rest(OWNER), { from: days[2], to: days[0] });
    expect(codeOf(e.outcome)).toBe('invalid_input');
    expect(e.outcome.ok ? [] : (e.outcome.error.fields ?? []).map((f) => f.path)).toEqual(['to']);
    expect([await exportsStored(), e.entries]).toEqual([before, 0]);
  });
});

describe('the CSV', () => {
  it('no cell runs as a formula: operation ids, provider references and item names starting like one come out with a leading apostrophe; a negative number stays as it is', async () => {
    const e = await exportAs(rest(OWNER));
    expect(running(e.rows)).toEqual([]);
    const q = await exportAs(rest(OWNER), { subAccountId: made.quayside.id });
    expect(q.data.length).toBe(tricky.length);
    const byOp = new Map(q.data.map((r) => [r[COL.opId] ?? '', r]));
    for (const t of tricky) {
      const row = byOp.get(inertOf(t.opId));
      expect(row, `the row of ${JSON.stringify(t.opId)}`).toBeDefined();
      expect(row?.[COL.providerRef], JSON.stringify(t.providerRef)).toBe(inertOf(t.providerRef));
      expect(row?.[COL.item], JSON.stringify(t.item ?? 'a text')).toBe(inertOf(t.item ?? (t.inbound === true ? 'sms.in' : 'sms.out')));
    }
    expect(byOp.get(inertOf(tricky[4]?.opId ?? ''))?.[COL.providerRef], 'a negative number').toBe('-42');
    expect(running(q.rows)).toEqual([]);
  });

  it('commas, quotes, line breaks and carriage returns are quoted: the file reads back strictly to one row of 15 cells per use', async () => {
    const e = await exportAs(rest(OWNER), { subAccountId: made.quayside.id });
    expect(e.rows.every((r) => r.length === HEADER.length), 'fifteen cells in every row').toBe(true);
    expect(e.rows.length).toBe((e.out?.count ?? -1) + 1);
    const newline = e.data.find((r) => (r[COL.opId] ?? '').includes('next line'));
    expect(newline?.[COL.opId]).toBe(inertOf(tricky[3]?.opId ?? ''));
    expect(e.data.some((r) => r[COL.providerRef] === 'SM-plain, with "quotes"\r\nand a line break')).toBe(true);
  });
});

describe('reach', () => {
  it('Lee, reaching Birch and Cedar on a Role that may export in Billing, exports those two alone, with our charge; Acme or a Sub-account made later answers as an id that never was', async () => {
    await asRole(h, 'Lee', { rights: { billing: ['view', 'export'] } }, async () => {
      const e = await exportAs(rest('Lee'));
      expect(why(e.outcome)).toBe('ok');
      expect(subsOf(e)).toEqual([sub('Birch'), sub('Cedar')].sort());
      const listed = await listAll(rest('Lee'));
      expect(e.data).toEqual([...listed.usage].reverse().map(rowOf));
      expect(e.out?.count).toBe(5);
      expect(e.data.every((r) => r[COL.charge] !== '' && r[COL.currency] === 'USD'), 'Account staff see our charge').toBe(true);
      const birch = await exportAs(rest('Lee'), { subAccountId: sub('Birch'), item: 'sms.out' });
      expect(birch.data.map((r) => r[COL.subAccountId])).toEqual([sub('Birch'), sub('Birch')]);
      for (const [what, id] of [
        ['Acme', sub('Acme')],
        ['Quayside', made.quayside.id],
        ['Lighthouse', made.lighthouse.id],
      ] as const) {
        const theirs = why(await rest('Lee').call('wallet.usage.export', { subAccountId: id }));
        expect(theirs, what).toBe(why(await rest('Lee').call('wallet.usage.export', { subAccountId: newId() })));
        expect(theirs, what).toMatch(/^not_found/);
      }
    });
  });

  it("Acme's own Admin, in Acme, exports Acme's usage alone, never our charge; Birch answers as an id that never was", async () => {
    const admin = rest('Acme Admin', 'Acme');
    const e = await exportAs(admin);
    expect(why(e.outcome)).toBe('ok');
    expect(subsOf(e)).toEqual([sub('Acme')]);
    expect(e.out?.count).toBe(4);
    expect(e.data.map((r) => [r[COL.charge], r[COL.currency]]), 'no charge or currency of ours').toEqual(e.data.map(() => ['', '']));
    expect(e.data).toEqual([...(await listAll(admin)).usage].reverse().map(rowOf));
    const birch = why(await admin.call('wallet.usage.export', { subAccountId: sub('Birch') }));
    expect(birch).toBe(why(await admin.call('wallet.usage.export', { subAccountId: newId() })));
    expect(birch).toMatch(/^not_found/);
    const own = await exportAs(admin, { subAccountId: sub('Acme'), item: 'voice.out' });
    expect(own.data.map((r) => [r[COL.units], r[COL.charge]])).toEqual([['2', '']]);
  });

  it("over MCP in Acme, the Owner's assistant, once approved, gets Acme's usage without our charge", async () => {
    const assistant = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const asked = await exportAs(assistant);
    expect(codeOf(asked.outcome), why(asked.outcome)).toBe('approval_required');
    const id = asked.outcome.ok ? '' : (asked.outcome.error.approval?.id ?? '');
    ok(await rest(OWNER).call('approvals.decide', { id, decision: 'approve' }), 'the Owner approves');
    const done = await exportAs(assistant, {}, { approvalId: id });
    expect(why(done.outcome)).toBe('ok');
    expect(subsOf(done)).toEqual([sub('Acme')]);
    expect(done.data.every((r) => r[COL.charge] === '' && r[COL.currency] === ''), 'no charge of ours').toBe(true);
  });
});

describe('the right to export', () => {
  it("Acme's built-in User in Acme, and a Role that may view Billing but not export, are refused and write nothing", async () => {
    const before = await exportsStored();
    const user = await exportAs(rest('Acme User', 'Acme'));
    expect(codeOf(user.outcome), why(user.outcome)).toBe('forbidden');
    await asRole(h, 'Kim', { rights: { billing: ['view'] } }, async () => {
      ok(await rest('Kim').call('wallet.usage.list', { limit: 5 }), 'Kim reads the usage');
      for (const place of [null, 'Acme']) {
        const e = await exportAs(rest('Kim', place));
        expect(codeOf(e.outcome), `Kim in ${place ?? 'the Account'}: ${why(e.outcome)}`).toBe('forbidden');
        expect(e.entries).toBe(0);
      }
    });
    expect([await exportsStored(), user.entries]).toEqual([before, 0]);
  });

  it('a key without export in Billing, or without the sensitive.bulk-export scope, is refused; a master key with the scope gets the file', async () => {
    const before = await exportsStored();
    const key = ok<{ key: { id: string }; secret: string }>(
      await rest(OWNER).call('keys.create', { name: `Acme books ${newId().slice(-4)}`, kind: 'scoped', subAccountIds: [sub('Acme')], rights: { billing: ['view'] }, sensitive: ['bulk-export'] }),
      'a scoped key with view in Billing',
    );
    const scoped = h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme', brand: BRAND }).driver('rest');
    ok(await scoped.call('wallet.usage.list', { limit: 5 }), 'the scoped key reads the usage');
    const viewOnly = await exportAs(scoped);
    expect(codeOf(viewOnly.outcome), `a key with view in Billing alone: ${why(viewOnly.outcome)}`).toBe('forbidden');
    expect(viewOnly.entries).toBe(0);
    const plain = ok<{ key: { id: string }; secret: string }>(await rest(OWNER).call('keys.create', { name: `Agency sync ${newId().slice(-4)}`, kind: 'master' }), 'a master key');
    const refused = await exportAs(h.app({ id: plain.key.id, secret: plain.secret }, { subAccount: null, brand: BRAND }).driver('rest'));
    expect(codeOf(refused.outcome), why(refused.outcome)).toBe('forbidden');
    expect(refused.outcome.ok ? '' : refused.outcome.error.message).toMatch(/sensitive\.bulk-export/);
    expect([await exportsStored(), refused.entries]).toEqual([before, 0]);
    const full = ok<{ key: { id: string }; secret: string }>(await rest(OWNER).call('keys.create', { name: `Agency export ${newId().slice(-4)}`, kind: 'master', sensitive: ['bulk-export'] }), 'a master key with bulk export');
    const e = await exportAs(h.app({ id: full.key.id, secret: full.secret }, { subAccount: null, brand: BRAND }).driver('rest'), { subAccountId: sub('Birch') });
    expect(why(e.outcome)).toBe('ok');
    expect(e.out?.csv).toBe((await exportAs(rest(OWNER), { subAccountId: sub('Birch') })).out?.csv);
  });

  it('a retry under the same operation id after the right to export is taken away is refused, never the stored file', async () => {
    const operationId = newId();
    const first = await asRole(h, 'Kim', { rights: { billing: ['view', 'export'] } }, () => exportAs(rest('Kim'), {}, { operationId }));
    expect(why(first.outcome)).toBe('ok');
    expect(subsOf(first)).toEqual([sub('Acme')]);
    const again = await exportAs(rest('Kim'), {}, { operationId });
    expect(codeOf(again.outcome), `the retry: ${why(again.outcome).slice(0, 200)}`).toBe('forbidden');
    expect(again.out).toBeNull();
    await asRole(h, 'Lee', { rights: { billing: ['view', 'export'] } }, async () => {
      const lee = await exportAs(rest('Lee'), {}, { operationId });
      if (lee.out !== null) {
        expect(lee.out.csv === first.out?.csv, "Lee is handed Kim's stored file").toBe(false);
        expect(subsOf(lee).filter((id) => id !== sub('Birch') && id !== sub('Cedar'))).toEqual([]);
      }
    });
  });

  it('regression: a retry under the same operation id after the reach narrowed answers the stored file, rows of the Sub-account no longer reached included', async () => {
    const operationId = newId();
    await asRole(h, 'Lee', { rights: { billing: ['view', 'export'] } }, async () => {
      const first = await exportAs(rest('Lee'), {}, { operationId });
      expect(subsOf(first)).toEqual([sub('Birch'), sub('Cedar')].sort());
      ok(await rest(OWNER).call('users.reach.set', { userId: h.world.user('Lee').id, reach: { subAccountIds: [sub('Birch')] } }), "Lee's reach narrowed to Birch");
      try {
        const again = await exportAs(rest('Lee'), {}, { operationId });
        const cedar = again.data.filter((r) => r[COL.subAccountId] === sub('Cedar')).length;
        expect(cedar, `Cedar's rows in the retry (${why(again.outcome).slice(0, 120)})`).toBe(0);
      } finally {
        ok(await rest(OWNER).call('users.reach.set', { userId: h.world.user('Lee').id, reach: { subAccountIds: [sub('Birch'), sub('Cedar')] } }), "Lee's reach back");
      }
    });
  });
});

describe('an internal agent', () => {
  it("the Owner's assistant waits for a person (bulk-export): nothing is exported, stored or logged until approved, then it gets the Owner's own file", async () => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const input = { subAccountId: sub('Birch') };
    const before = await exportsStored();
    const asked = await exportAs(assistant, input);
    expect(codeOf(asked.outcome), why(asked.outcome)).toBe('approval_required');
    const approval = asked.outcome.ok ? undefined : asked.outcome.error.approval;
    expect(approval?.kind).toBe('bulk-export');
    expect([await exportsStored(), asked.entries], 'nothing stored or logged while it waits').toEqual([before, 0]);
    const waiting = await exportAs(assistant, input, { approvalId: approval?.id ?? '' });
    expect(waiting.out, why(waiting.outcome)).toBeNull();
    expect(await exportsStored()).toBe(before);
    ok(await rest(OWNER).call('approvals.decide', { id: approval?.id ?? '', decision: 'approve' }), 'the Owner approves');
    const done = await exportAs(assistant, input, { approvalId: approval?.id ?? '' });
    expect(why(done.outcome)).toBe('ok');
    expect(done.out?.csv).toBe((await exportAs(rest(OWNER), input)).out?.csv);
    expect(done.entries).toBe(1);
  });

  it('a rejected export gives the assistant nothing', async () => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const before = await exportsStored();
    const asked = await exportAs(assistant, { item: 'sms.out' });
    const id = asked.outcome.ok ? '' : (asked.outcome.error.approval?.id ?? '');
    expect(codeOf(asked.outcome)).toBe('approval_required');
    ok(await rest(OWNER).call('approvals.decide', { id, decision: 'reject' }), 'the Owner rejects');
    const after = await exportAs(assistant, { item: 'sms.out' }, { approvalId: id });
    expect(after.out, why(after.outcome)).toBeNull();
    expect(await exportsStored()).toBe(before);
  });
});

describe('a Sub-account in the trash', () => {
  it("is still in the Owner's whole export, and exported when named", async () => {
    ok(await rest(OWNER).call('clients.delete', { id: made.oldMill.id, confirmName: made.oldMill.name }), 'Old Mill to the trash');
    const whole = await exportAs(rest(OWNER));
    expect(idsOf(whole)).toEqual(expect.arrayContaining(oldMillUses.map((u) => u.id)));
    const named = await exportAs(rest(OWNER), { subAccountId: made.oldMill.id });
    expect(why(named.outcome)).toBe('ok');
    expect(named.data).toEqual([...oldMillUses].reverse().map(rowOf));
  });
});

describe('a large range', () => {
  it('every day there is (2000 to 2099) answers the whole file over REST in good time, 400 days of one Sub-account included', async () => {
    const input = { from: '2000-01-01', to: '2099-12-31' };
    const started = Date.now();
    const e = await exportAs(rest(OWNER), input);
    const took = Date.now() - started;
    expect(why(e.outcome)).toBe('ok');
    expect(took, 'milliseconds').toBeLessThan(30_000);
    const totals = ok<Listed>(await rest(OWNER).call('wallet.usage.list', { ...input, limit: 1 }), 'the totals').totals;
    expect(e.out?.count).toBe(totals.count);
    expect(e.data.length).toBe(totals.count);
    expect(e.data.filter((r) => r[COL.subAccountId] === made.lighthouse.id).length).toBe(LIGHTHOUSE_DAYS);
    const one = await exportAs(rest(OWNER), { ...input, subAccountId: made.lighthouse.id });
    expect(one.data).toEqual([...(await listAll(rest(OWNER), { subAccountId: made.lighthouse.id })).usage].reverse().map(rowOf));
  }, 3 * MINUTE);

  it("regression: an approved assistant downloads the complete 400-day usage CSV through Code Mode", async () => {
    const input = { subAccountId: made.lighthouse.id };
    const own = await exportAs(rest(OWNER), input);
    if (!own.out) throw new Error(why(own.outcome));
    expect(own.out.csv.length).toBeGreaterThan(30_000);
    await checkCsvPages(h, rest(OWNER), 'wallet.usage.export', input, own.out, 'code');
  }, 3 * MINUTE);
});

describe("the agency Wallet's Export as CSV", () => {
  it('saves a .csv of every Sub-account, then of the one chosen, holding the rows the table shows', async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.goto('/agency/wallet');
    const button = page.getByTestId('wallet-usage-export');
    await button.waitFor({ state: 'visible', timeout: MINUTE });
    await page.getByTestId('wallet-usage').waitFor({ state: 'visible', timeout: MINUTE });

    const save = async (): Promise<{ name: string; rows: string[][] }> => {
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: MINUTE }), button.click()]);
      const path = await download.path();
      return { name: download.suggestedFilename(), rows: readCsv(await readFile(path, 'utf8')) };
    };

    const all = await save();
    expect(all.name).toMatch(/^usage-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(all.rows[0]).toEqual(HEADER);
    const listed = await listAll(rest(OWNER));
    expect(all.rows.slice(1)).toEqual([...listed.usage].reverse().map(rowOf));
    const shown = await page.getByTestId('wallet-usage').locator('tbody tr').count();
    expect(shown).toBe(Math.min(50, listed.totals.count));

    await page.getByRole('combobox', { name: 'Sub-account' }).click();
    await page.getByRole('option', { name: 'Acme', exact: true }).click();
    const rows = page.getByTestId('wallet-usage').locator('tbody tr');
    for (let i = 0; i < 100 && (await rows.count()) !== 4; i++) await sleep(100);
    expect(await rows.count()).toBe(4);
    const table: [string, string][] = [];
    for (let i = 0; i < 4; i++) {
      const cells = rows.nth(i).locator('td');
      table.push([(await cells.nth(1).locator('span[data-item]').getAttribute('data-item')) ?? '', ((await cells.nth(2).textContent()) ?? '').trim()]);
    }
    const acme = await save();
    expect(acme.rows.slice(1)).toEqual([...(await listAll(rest(OWNER), { subAccountId: sub('Acme') })).usage].reverse().map(rowOf));
    expect([...acme.rows.slice(1)].reverse().map((r) => [r[COL.item], r[COL.units]]), "the file's rows are the table's").toEqual(table);
    await page.close();
  }, 5 * MINUTE);
});

describe('a Sub-account handed over', () => {
  it("stays in the old Account's whole export, never in the new Account's, and its id is not found to the old Account", async () => {
    const offer = ok<{ id: string }>(await rest(OWNER).call('handovers.start', { subAccountId: made.tidewater.id, toAccountId: kestrel() }), 'Harbor offers Tidewater');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts Tidewater');
    const ids = tidewaterUses.map((u) => u.id);

    const whole = await exportAs(rest(OWNER));
    expect(why(whole.outcome)).toBe('ok');
    const rowsOf = whole.data.filter((r) => ids.includes(r[COL.id] ?? ''));
    expect(rowsOf).toEqual([...tidewaterUses].reverse().map(rowOf));
    expect(whole.out?.count).toBe((await listAll(rest(OWNER))).totals.count);
    const named = why(await rest(OWNER).call('wallet.usage.export', { subAccountId: made.tidewater.id }));
    expect(named).toBe(why(await rest(OWNER).call('wallet.usage.export', { subAccountId: newId() })));
    expect(named).toMatch(/^not_found/);

    const theirs = await exportAs(rest(KESTREL));
    expect(why(theirs.outcome)).toBe('ok');
    expect(idsOf(theirs).filter((id) => ids.includes(id))).toEqual([]);
    expect(theirs.out?.csv ?? '').not.toContain(tidewaterUses[0]?.opId ?? 'never');
    const one = await exportAs(rest(KESTREL), { subAccountId: made.tidewater.id });
    expect(why(one.outcome)).toBe('ok');
    expect(idsOf(one).filter((id) => ids.includes(id))).toEqual([]);
    const acme = why(await rest(KESTREL).call('wallet.usage.export', { subAccountId: sub('Acme') }));
    expect(acme).toBe(why(await rest(KESTREL).call('wallet.usage.export', { subAccountId: newId() })));
    expect(acme).toMatch(/^not_found/);
  });

  it("a text Kestrel charges in Tidewater under an operation id Harbor used there adds to neither Account's export of the other's charge", async () => {
    const reused = tidewaterUses[0];
    if (!reused) throw new Error('no Tidewater use');
    ok(await rest(KESTREL).call('wallet.topups.create', { amount: { amountMicros: 20_000_000, currency: 'USD' } }), "Kestrel's Owner tops up");
    const w = new Wallet(h.pools.migrator, defaultConfig());
    await w.openAccount({ accountId: kestrel() });
    await w.openSubAccount({ accountId: kestrel(), subAccountId: made.tidewater.id });
    await w.reloadPrices();
    const reserved = await w.reserve({ subAccountId: made.tidewater.id, opId: reused.opId, item: 'sms.out', units: 1n });
    if (reserved.status === 'reserved') {
      await w.markAttempted(made.tidewater.id, reused.opId);
      await w.saveProviderRef(made.tidewater.id, reused.opId, `SM${randomUUID().replace(/-/g, '')}`);
      await w.settle({ subAccountId: made.tidewater.id, opId: reused.opId, provider: 'twilio', providerRef: null, reservationId: reserved.reservationId, item: 'sms.out', quantity: 1n, quantityOut: 0n, direction: 'outbound' });
    }

    const harborRow = (await exportAs(rest(OWNER))).data.find((r) => r[COL.id] === reused.id);
    expect(harborRow?.[COL.charge], "Harbor's charge for its own text").toBe(String(reused.charge?.amountMicros));
    const kestrelRows = (await exportAs(rest(KESTREL), { subAccountId: made.tidewater.id })).data;
    const kestrelList = (await listAll(rest(KESTREL), { subAccountId: made.tidewater.id })).usage;
    expect(kestrelRows).toEqual([...kestrelList].reverse().map(rowOf));
    expect(kestrelRows.length, `Kestrel's rows (the reservation: ${reserved.status})`).toBe(reserved.status === 'reserved' ? 1 : 0);
    expect(kestrelRows.map((r) => r[COL.charge]), "Kestrel's charge for its one text, not Harbor's added").toEqual(kestrelRows.map(() => String(reused.charge?.amountMicros)));
  });
});

describe('a Sub-account purged', () => {
  it("stays in the Owner's whole export, and its id is not found", async () => {
    await h.pools.admin.query(`UPDATE sub_accounts SET deleted_at = now() - interval '40 days' WHERE id = $1`, [made.oldMill.id]);
    const purged = async () => (await h.pools.admin.query<{ purged: boolean }>('SELECT purged_at IS NOT NULL AS purged FROM sub_accounts WHERE id = $1', [made.oldMill.id])).rows[0]?.purged !== false;
    for (let i = 0; i < 30 && !(await purged()); i++) {
      await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
      await h.clock.advance(5_000);
    }
    expect(await purged(), 'guard: Old Mill is purged').toBe(true);

    const whole = await exportAs(rest(OWNER));
    expect(why(whole.outcome)).toBe('ok');
    expect(whole.data.filter((r) => r[COL.subAccountId] === made.oldMill.id)).toEqual([...oldMillUses].reverse().map(rowOf));
    expect(whole.out?.count).toBe((await listAll(rest(OWNER))).totals.count);
    const named = why(await rest(OWNER).call('wallet.usage.export', { subAccountId: made.oldMill.id }));
    expect(named).toBe(why(await rest(OWNER).call('wallet.usage.export', { subAccountId: newId() })));
    expect(named).toMatch(/^not_found/);
    const theirs = await exportAs(rest(KESTREL));
    expect(theirs.data.filter((r) => r[COL.subAccountId] === made.oldMill.id)).toEqual([]);
  }, 5 * MINUTE);
});
