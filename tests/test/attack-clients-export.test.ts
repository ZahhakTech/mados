// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, loggedBy, ok, type LoggedLine } from './attack-records.ts';
import { checkCsvPages } from './attack-mcp-csv-pages.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const BRAND = 'Harbor Digital';
const HEADER = ['Name', 'Status', 'Billing state', 'Client plan', 'Tags', 'Contact name', 'Email', 'Phone', 'Website', 'Created', 'Last staff sign-in'];
const COL = { name: 0, status: 1, billing: 2, plan: 3, tags: 4, contactName: 5, email: 6, phone: 7, website: 8, created: 9, signIn: 10 } as const;

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, place: string | null = null): Driver => h.as(who, { subAccount: place }).driver('rest');
const why = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

interface Exported {
  fileName: string;
  csv: string;
  count: number;
}
interface Listed {
  id: string;
  name: string;
  tags: string[];
  createdAt: string;
  phone: string | null;
  email: string | null;
  billing: { state: string } | null;
  lastStaffSignInAt: string | null;
}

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

function inertOf(stored: string): string {
  return RUNS.test(stored) ? `'${stored}` : stored;
}

function noCellRuns(rows: readonly string[][]): string[] {
  const bad: string[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      if (i === COL.phone && /^\+\d{7,15}$/.test(cell)) return;
      if (RUNS.test(cell)) bad.push(`${HEADER[i] ?? i}: ${JSON.stringify(cell)}`);
    });
  }
  return bad;
}

interface Export {
  outcome: Outcome;
  out: Exported | null;
  rows: string[][];
  entries: number;
  lines: LoggedLine[];
  ids: string[];
}

async function exportAs(d: Driver, input: Record<string, unknown> = {}, approvalId?: string): Promise<Export> {
  const logged = await loggedBy(h, 'clients.export', () => d.call('clients.export', input, approvalId === undefined ? {} : { approvalId }));
  const out = logged.outcome.ok ? (logged.outcome.data as Exported) : null;
  const rows = out === null ? [] : readCsv(out.csv);
  const after = logged.lines.find((l) => l.kind === 'client-export')?.after as { ids?: string[] } | undefined;
  return { outcome: logged.outcome, out, rows, entries: logged.entries, lines: logged.lines, ids: after?.ids ?? [] };
}

async function listAll(d: Driver, input: Record<string, unknown> = {}): Promise<{ clients: Listed[]; count: number }> {
  const clients: Listed[] = [];
  let cursor: string | null = null;
  let count: number;
  do {
    const page: { clients: Listed[]; cursor: string | null; count: number } = ok(await d.call('clients.list', { ...input, limit: 2, ...(cursor === null ? {} : { cursor }) }), `clients.list ${JSON.stringify(input)}`);
    clients.push(...page.clients);
    cursor = page.cursor;
    count = page.count;
  } while (cursor !== null);
  return { clients, count };
}

function namesOf(e: Export): string[] {
  expect(e.rows[0], 'the header').toEqual(HEADER);
  return e.rows.slice(1).map((r) => r[COL.name] ?? '');
}

const shown = (cell: string): string => (cell.startsWith("'") && RUNS.test(cell.slice(1)) ? cell.slice(1) : cell);

interface Made {
  id: string;
  name: string;
  contactName?: string;
  email?: string;
  phone?: string;
  website?: string;
  tags?: string[];
}

const made: Made[] = [];
const byName = new Map<string, Made>();
let paused = '';
let trashed = '';
const trashedName = `Old Mill Pottery ${newId().slice(-4)}`;
const pausedName = `Juniper Lane Yoga ${newId().slice(-4)}`;
const planted: { id: string; name: string; contactName: string }[] = [];

async function create(spec: Omit<Made, 'id'>): Promise<Made> {
  const input = {
    name: spec.name,
    timeZone: 'America/New_York',
    ...(spec.contactName === undefined ? {} : { contactName: spec.contactName }),
    ...(spec.email === undefined ? {} : { email: spec.email }),
    ...(spec.phone === undefined ? {} : { phone: spec.phone }),
    ...(spec.website === undefined ? {} : { website: spec.website }),
  };
  const { id } = ok<{ id: string }>(await rest(OWNER).call('clients.create', input), `creating ${spec.name}`);
  if (spec.tags !== undefined) ok(await rest(OWNER).call('clients.tags.add', { ids: [id], tags: spec.tags }), `tagging ${spec.name}`);
  const one = { ...spec, id };
  made.push(one);
  byName.set(spec.name, one);
  return one;
}

beforeAll(async () => {
  h = await bootRecords();
  await create({
    name: '=HYPERLINK("https://pay.example.com","Northwind Dental")',
    contactName: '+Rosa Delgado',
    email: '-billing@northwind-dental.com',
    phone: '+14155550123',
    website: 'https://northwind-dental.example.com',
    tags: ['dental', "=cmd|' /C calc'!A0"],
  });
  await create({ name: '@Marina Bay Florists', contactName: '-Owen Park', email: '+orders@marinabay-florists.com', phone: '+442079460750', tags: ['@risk', 'florist'] });
  await create({ name: '"=SUM(1,2)" Quayside Bakery, "Harbour" branch', contactName: 'Ana "Bea" Lima, Jr.', email: 'ana@quayside-bakery.example', tags: ['bakery', 'wholesale, retail'] });
  await create({ name: 'Pine Hill Vets\nNorth branch', contactName: 'Dr. Priya Nair', phone: '+13125550177', tags: ['vets'] });
  await create({ name: 'Cobalt Coffee\r=1+1 Roasters', contactName: '=Marcus Hale', tags: ['dental'] });
  await create({ name: '-42 Fitness Studio', contactName: 'Lena Brooks', email: 'lena@42fitness.example', website: 'https://42fitness.example.com' });
  paused = (await create({ name: pausedName, contactName: 'Iris Moreno', tags: ['wellness'] })).id;
  ok(await rest(OWNER).call('clients.pause', { id: paused }), 'pausing Juniper Lane Yoga');
  trashed = (await create({ name: trashedName, contactName: 'Hugo Varga' })).id;
  ok(await rest(OWNER).call('clients.delete', { id: trashed, confirmName: trashedName }), 'Old Mill Pottery to the trash');
  for (const [name, contactName] of [
    ['\t=SUM(A1:A9) Elm Street Dental', ' =Grace Kim'],
    ['\r=SUM(1) Bayside Pilates', '\u00a0+Tomas Ruiz'],
    ['  @Orchard Hill Farm', ' "=Nadia Petrov"'],
  ] as const) {
    const one = await create({ name: `Riverside Clinic ${newId().slice(-6)}` });
    await h.pools.admin.query('UPDATE sub_accounts SET name = $2 WHERE id = $1', [one.id, name]);
    await h.pools.admin.query(`UPDATE client_settings SET contact = jsonb_set(coalesce(contact, '{}'::jsonb), '{name}', to_jsonb($2::text)) WHERE sub_account_id = $1`, [one.id, contactName]);
    planted.push({ id: one.id, name, contactName });
  }
  await h.pools.admin.query("UPDATE users SET signed_in_at = now() - interval '3 days' WHERE id = $1", [h.world.user('Sam').id]);
  await h.pools.admin.query("UPDATE users SET signed_in_at = now() - interval '40 days' WHERE id = $1", [h.world.user('Lee').id]);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('reach', () => {
  it("the Owner's export holds every live Sub-account clients.list shows, in its order, with the same count and ids in the log", async () => {
    const listed = await listAll(rest(OWNER));
    const e = await exportAs(rest(OWNER));
    expect(why(e.outcome)).toBe('ok');
    expect(namesOf(e).map(shown)).toEqual(listed.clients.map((c) => c.name));
    expect(e.ids).toEqual(listed.clients.map((c) => c.id));
    expect(e.out?.count).toBe(listed.count);
    expect(e.ids, 'the trash is not asked').not.toContain(trashed);
    expect(e.out?.fileName).toMatch(/^sub-accounts-\d{4}-\d{2}-\d{2}\.csv$/);
  });

  it('Sam, who reaches Acme alone, exports Acme alone over REST and the CLI: file, count and log ids', async () => {
    for (const surface of ['rest', 'cli'] as const) {
      const e = await exportAs(h.as('Sam', { subAccount: null }).driver(surface), { q: '' });
      expect(why(e.outcome), surface).toBe('ok');
      expect(namesOf(e), surface).toEqual(['Acme']);
      expect(e.ids, surface).toEqual([sub('Acme')]);
      expect(e.out?.count, surface).toBe(1);
    }
    const trash = await exportAs(rest('Sam'), { trash: true });
    expect(trash.ids, "Sam's trash export: Old Mill Pottery is not his").toEqual([]);
    expect(namesOf(trash)).toEqual([]);
  });

  it('Lee, who reaches Birch and Cedar, exports those two alone', async () => {
    const e = await exportAs(rest('Lee'));
    expect(why(e.outcome)).toBe('ok');
    expect(namesOf(e)).toEqual(['Birch', 'Cedar']);
    expect(e.ids).toEqual([sub('Birch'), sub('Cedar')]);
    expect(e.out?.count).toBe(2);
  });

  it("Kestrel's Owner exports Kestrel's own Sub-accounts and none of Harbor's, whatever Harbor id a filter names", async () => {
    const kestrel = rest(KESTREL);
    const listed = await listAll(kestrel);
    const e = await exportAs(kestrel);
    expect(why(e.outcome)).toBe('ok');
    expect(e.ids).toEqual(listed.clients.map((c) => c.id));
    const harborIds = new Set([sub('Acme'), sub('Birch'), sub('Cedar'), ...made.map((m) => m.id)]);
    expect(e.ids.filter((id) => harborIds.has(id))).toEqual([]);
    expect(e.out?.csv ?? '').not.toMatch(/Acme|Birch|Cedar|Northwind|Marina Bay|Quayside/);
    const harborBrand = h.world.brand(BRAND).id;
    const named = await exportAs(kestrel, { brandId: harborBrand });
    const nothing = await exportAs(kestrel, { brandId: newId() });
    expect({ count: named.out?.count, csv: named.out?.csv }, "Harbor's Brand answers as an id that names nothing").toEqual({ count: nothing.out?.count, csv: nothing.out?.csv });
    expect(named.out?.count).toBe(0);
    const trash = await exportAs(kestrel, { trash: true });
    expect(trash.ids, "Kestrel's trash").not.toContain(trashed);
  });

  it("a Sub-account's session is refused, whoever holds it, and writes nothing to the log", async () => {
    for (const [who, place] of [
      [OWNER, 'Acme'],
      ['Acme Admin', 'Acme'],
      ['Acme User', 'Acme'],
    ] as const) {
      const e = await exportAs(rest(who, place));
      expect(codeOf(e.outcome), `${who} in ${place}: ${why(e.outcome)}`).toBe('forbidden');
      expect(e.entries, `${who} in ${place}`).toBe(0);
    }
    const atAccount = await exportAs(rest('Acme Admin'));
    expect(atAccount.outcome.ok, `Acme Admin at Account scope: ${why(atAccount.outcome)}`).toBe(false);
  });

  it('a scoped key reaching Acme alone, even with export and the sensitive.bulk-export scope, acts in Acme, where the Account-level export is refused, and gets no file', async () => {
    const key = ok<{ key: { id: string }; secret: string }>(
      await rest(OWNER).call('keys.create', { name: `Acme reporting ${newId().slice(-4)}`, kind: 'scoped', subAccountIds: [sub('Acme')], rights: { clients: ['view', 'export'] }, sensitive: ['bulk-export'] }),
      'a scoped key for Acme',
    );
    const e = await exportAs(h.app({ id: key.key.id, secret: key.secret }, { subAccount: null, brand: BRAND }).driver('rest'));
    expect(e.out, why(e.outcome)).toBeNull();
    expect(codeOf(e.outcome)).toBe('forbidden');
    expect(e.outcome.ok ? '' : e.outcome.error.message).toMatch(/Account-level action/);
    expect(e.entries).toBe(0);
  });
});

describe('permission', () => {
  it('a custom Role that may see Sub-accounts but not export from them is refused, in plain words', async () => {
    await asRole(h, 'Kim', { rights: { clients: ['view'], 'client-plans': ['view'] } }, async () => {
      ok(await rest('Kim').call('clients.list', {}), 'Kim lists Sub-accounts');
      const e = await exportAs(rest('Kim'));
      expect(codeOf(e.outcome)).toBe('forbidden');
      const message = e.outcome.ok ? '' : e.outcome.error.message;
      expect(message).toMatch(/export from Sub-accounts/);
      expect(message).not.toMatch(/clients[:.]export|client-plans|manage-settings/);
      expect(e.entries).toBe(0);
    });
  });

  it('a Role that may export but not see Client plans gets empty billing columns, and is refused the billing filter and sorts in plain words', async () => {
    const owner = await exportAs(rest(OWNER), { q: 'Acme' });
    expect(owner.rows[1]?.[COL.billing], "the Owner's Billing state for Acme").not.toBe('');
    await asRole(h, 'Kim', { rights: { clients: ['view', 'export'] } }, async () => {
      const e = await exportAs(rest('Kim'));
      expect(why(e.outcome)).toBe('ok');
      expect(namesOf(e)).toEqual(['Acme']);
      expect(e.rows.slice(1).map((r) => [r[COL.billing], r[COL.plan]])).toEqual([['', '']]);
      const listed = ok<{ clients: Listed[] }>(await rest('Kim').call('clients.list', {}), 'Kim lists');
      expect(listed.clients.map((c) => c.billing)).toEqual([null]);
      for (const input of [{ billingState: ['none'] }, { sort: 'billingState' }, { sort: 'nextChargeAt', direction: 'desc' }]) {
        const refused = await exportAs(rest('Kim'), input);
        expect(codeOf(refused.outcome), JSON.stringify(input)).toBe('forbidden');
        const message = refused.outcome.ok ? '' : refused.outcome.error.message;
        expect(message, JSON.stringify(input)).toMatch(/see Client plans/);
        expect(message, JSON.stringify(input)).not.toMatch(/client-plans|clients[:.]/);
        expect(refused.entries, JSON.stringify(input)).toBe(0);
      }
    });
  });
});

describe('a sensitive bulk export', () => {
  it("the Owner's assistant waits for a person (bulk-export), logs nothing until approved, then gets the Owner's own file", async () => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const input = { tag: 'dental' };
    const asked = await exportAs(assistant, input);
    expect(codeOf(asked.outcome), why(asked.outcome)).toBe('approval_required');
    const approval = asked.outcome.ok ? undefined : asked.outcome.error.approval;
    expect(approval?.kind).toBe('bulk-export');
    expect(asked.entries, 'nothing logged while it waits').toBe(0);
    ok(await rest(OWNER).call('approvals.decide', { id: approval?.id ?? '', decision: 'approve' }), 'the Owner approves');
    const done = await exportAs(assistant, input, approval?.id ?? '');
    expect(why(done.outcome)).toBe('ok');
    const own = await exportAs(rest(OWNER), input);
    expect(done.out).toEqual(own.out);
    expect(done.out).not.toHaveProperty('csv_page');
    expect(done.ids).toEqual(own.ids);
    expect(done.entries).toBe(1);
  });

  it("Sam's Account-scope assistant, once Sam approves, still exports Acme alone", async () => {
    const assistant = h.assistant('Sam', { subAccount: null }).driver('mcp');
    const asked = await exportAs(assistant, { sort: 'createdAt' });
    expect(codeOf(asked.outcome), why(asked.outcome)).toBe('approval_required');
    const id = asked.outcome.ok ? '' : (asked.outcome.error.approval?.id ?? '');
    ok(await rest('Sam').call('approvals.decide', { id, decision: 'approve' }), 'Sam approves');
    const done = await exportAs(assistant, { sort: 'createdAt' }, id);
    expect(why(done.outcome)).toBe('ok');
    expect(namesOf(done)).toEqual(['Acme']);
    expect(done.ids).toEqual([sub('Acme')]);
  });

  it("regression: an approved assistant downloads the complete client CSV past the MCP response limit", async () => {
    const name = `Lighthouse Marine Supply ${newId().slice(-4)}`;
    const location = await create({ name, contactName: 'Theo Grant', tags: ['anchor, "⚓🛟" rope and mooring line '.repeat(1_200).trim()] });
    const input = { q: name };
    const own = await exportAs(rest(OWNER), input);
    if (!own.out) throw new Error(why(own.outcome));
    expect(own.out.csv.length).toBeGreaterThan(30_000);
    await checkCsvPages(h, rest(OWNER), 'clients.export', input, own.out, 'lean', async () => {
      ok(await rest(OWNER).call('clients.tags.add', { ids: [location.id], tags: ['After the original export'] }), 'changing a client between pages');
    });
  });

  it('a master key without the sensitive.bulk-export scope is refused saying so; with it, it exports every Sub-account', async () => {
    const plain = ok<{ key: { id: string }; secret: string }>(await rest(OWNER).call('keys.create', { name: `Agency sync ${newId().slice(-4)}`, kind: 'master' }), 'a master key');
    const refused = await exportAs(h.app({ id: plain.key.id, secret: plain.secret }, { subAccount: null, brand: BRAND }).driver('rest'));
    expect(codeOf(refused.outcome), why(refused.outcome)).toBe('forbidden');
    expect(refused.outcome.ok ? '' : refused.outcome.error.message).toMatch(/sensitive\.bulk-export/);
    expect(refused.entries).toBe(0);
    const scoped = ok<{ key: { id: string }; secret: string }>(
      await rest(OWNER).call('keys.create', { name: `Agency export ${newId().slice(-4)}`, kind: 'master', sensitive: ['bulk-export'] }),
      'a master key with bulk export',
    );
    const e = await exportAs(h.app({ id: scoped.key.id, secret: scoped.secret }, { subAccount: null, brand: BRAND }).driver('rest'));
    expect(why(e.outcome)).toBe('ok');
    expect(e.ids).toEqual((await listAll(rest(OWNER))).clients.map((c) => c.id));
  });
});

describe('the CSV', () => {
  it('every cell a spreadsheet would run comes out inert, a phone in E.164 stays as it is, and each made value reads back', async () => {
    const e = await exportAs(rest(OWNER));
    expect(noCellRuns(e.rows)).toEqual([]);
    const rowOf = new Map(e.ids.map((id, i) => [id, e.rows[i + 1] ?? []]));
    for (const m of made) {
      if (m.id === trashed || planted.some((p) => p.id === m.id)) continue;
      const row = rowOf.get(m.id);
      expect(row, m.name).toBeDefined();
      if (!row) continue;
      expect(row[COL.name], 'name').toBe(inertOf(m.name));
      expect(row[COL.contactName], `${m.name}: contact name`).toBe(inertOf(m.contactName ?? ''));
      expect(row[COL.email], `${m.name}: email`).toBe(inertOf(m.email ?? ''));
      expect(row[COL.phone], `${m.name}: phone, as it is`).toBe(m.phone ?? '');
      expect(row[COL.website], `${m.name}: website`).toBe(m.website ?? '');
      expect(row[COL.status], `${m.name}: status`).toBe(m.id === paused ? 'paused' : 'active');
    }
    const florists = rowOf.get(byName.get('@Marina Bay Florists')?.id ?? '');
    expect(florists?.[COL.tags]).toMatch(/^'@risk|^florist/);
    const dental = rowOf.get(made[0]?.id ?? '');
    expect(shown(dental?.[COL.tags] ?? '').split('; ').sort()).toEqual(['=cmd|\' /C calc\'!A0', 'dental'].sort());
  });

  it('a tab, a carriage return, spaces or a no-break space before a formula, planted in the database, still come out inert', async () => {
    const e = await exportAs(rest(OWNER));
    const rowOf = new Map(e.ids.map((id, i) => [id, e.rows[i + 1] ?? []]));
    for (const p of planted) {
      const row = rowOf.get(p.id);
      expect(row?.[COL.name], JSON.stringify(p.name)).toBe(`'${p.name}`);
      expect(row?.[COL.contactName], JSON.stringify(p.contactName)).toBe(`'${p.contactName}`);
    }
    expect(noCellRuns(e.rows)).toEqual([]);
  });

  it('commas, quotes, line breaks and lone carriage returns are quoted: the file reads back strictly to one row of 11 cells per Sub-account', async () => {
    const e = await exportAs(rest(OWNER), { trash: true });
    expect(why(e.outcome)).toBe('ok');
    const all = await exportAs(rest(OWNER));
    for (const file of [e, all]) {
      expect(file.rows.length).toBe((file.out?.count ?? -1) + 1);
      expect(file.rows.every((r) => r.length === HEADER.length), 'eleven cells in every row').toBe(true);
    }
    const listed = await listAll(rest(OWNER));
    expect(all.rows.slice(1).map((r) => shown(r[COL.name] ?? ''))).toEqual(listed.clients.map((c) => c.name));
    expect(all.rows.slice(1).map((r) => r[COL.created])).toEqual(listed.clients.map((c) => c.createdAt));
    expect(all.rows.slice(1).map((r) => shown(r[COL.tags] ?? ''))).toEqual(listed.clients.map((c) => c.tags.join('; ')));
    expect(all.rows.slice(1).map((r) => r[COL.signIn])).toEqual(listed.clients.map((c) => c.lastStaffSignInAt ?? ''));
    expect(all.rows.slice(1).map((r) => r[COL.billing])).toEqual(listed.clients.map((c) => c.billing?.state ?? ''));
    expect(all.rows.slice(1).map((r) => shown(r[COL.email] ?? ''))).toEqual(listed.clients.map((c) => c.email ?? ''));
    expect(all.rows.slice(1).map((r) => r[COL.phone])).toEqual(listed.clients.map((c) => c.phone ?? ''));
    const quayside = all.rows.find((r) => shown(r[COL.name] ?? '').includes('Quayside'));
    expect(quayside?.[COL.contactName]).toBe('Ana "Bea" Lima, Jr.');
    expect(e.rows.slice(1).map((r) => [shown(r[COL.name] ?? ''), r[COL.status]])).toEqual([[trashedName, 'trash']]);
  });
});

describe('filters, the trash and sorts give exactly what clients.list gives', () => {
  const asks: Record<string, unknown>[] = [
    {},
    { trash: true },
    { trash: false },
    { paused: true },
    { paused: false },
    { q: 'dental' },
    { q: '  BAY ' },
    { tag: 'DENTAL' },
    { tag: 'wholesale, retail' },
    { billingState: ['none'] },
    { billingState: ['paused', 'past-due'] },
    { sort: 'name', direction: 'desc' },
    { sort: 'createdAt' },
    { sort: 'createdAt', direction: 'desc' },
    { sort: 'lastStaffSignInAt' },
    { sort: 'lastStaffSignInAt', direction: 'desc' },
    { sort: 'billingState', direction: 'desc' },
    { sort: 'nextChargeAt' },
    { direction: 'desc' },
    { signedInSince: new Date(Date.now() - 10 * 86_400_000).toISOString() },
    { notSignedInSince: new Date(Date.now() - 10 * 86_400_000).toISOString() },
    { trash: true, sort: 'createdAt', direction: 'desc' },
    { paused: false, tag: 'dental', sort: 'name' },
  ];

  it('as the Owner, every ask', async () => {
    const brandId = h.world.brand(BRAND).id;
    for (const input of [...asks, { brandId }]) {
      const listed = await listAll(rest(OWNER), input);
      const e = await exportAs(rest(OWNER), input);
      const what = JSON.stringify(input);
      expect(why(e.outcome), what).toBe('ok');
      expect(e.ids, what).toEqual(listed.clients.map((c) => c.id));
      expect(e.rows.slice(1).map((r) => shown(r[COL.name] ?? '')), what).toEqual(listed.clients.map((c) => c.name));
      expect(e.out?.count, what).toBe(listed.count);
    }
  });

  it('as Lee, whose reach is chosen, the same asks', async () => {
    for (const input of asks) {
      const listed = await listAll(rest('Lee'), input);
      const e = await exportAs(rest('Lee'), input);
      const what = JSON.stringify(input);
      expect(e.ids, what).toEqual(listed.clients.map((c) => c.id));
      expect(e.out?.count, what).toBe(listed.count);
    }
  });
});

describe('the Activity log', () => {
  it('one entry with one line: the count and ids, nothing else, and no trashed Sub-account unless the trash was asked', async () => {
    const e = await exportAs(rest(OWNER), { paused: false });
    expect(e.entries).toBe(1);
    expect(e.lines.map((l) => l.kind)).toEqual(['client-export']);
    expect(e.lines[0]?.before).toBeNull();
    const after = e.lines[0]?.after as Record<string, unknown>;
    expect(Object.keys(after).sort()).toEqual(['count', 'ids']);
    expect(after['count']).toBe(e.out?.count);
    expect(e.ids).not.toContain(trashed);
    expect(e.ids).not.toContain(paused);
    const trash = await exportAs(rest(OWNER), { trash: true });
    expect(trash.ids).toEqual([trashed]);
  });

  it("a Sub-account's own Admin reading its log there sees no line of the Account's exports", async () => {
    ok(await rest(OWNER).call('clients.export', {}), "the Owner's export");
    const read = ok<{ entries: { action: string; lines: { recordKind: string }[] }[] }>(
      await rest('Acme Admin', 'Acme').call('activity-log.list', { action: 'clients.export', limit: 200 }),
      "Acme's log as its Admin reads it",
    );
    expect(read.entries.flatMap((x) => x.lines.map((l) => l.recordKind))).toEqual([]);
  });

  it("staff who read the whole log but reach Acme alone are told the ids of Sub-accounts outside their reach through the Owner's export line", async () => {
    const owner = await exportAs(rest(OWNER));
    expect(owner.ids).toContain(sub('Birch'));
    await asRole(h, 'Kim', { rights: { clients: ['view'], contacts: ['view'], settings: ['view', 'manage-settings'] } }, async () => {
      const reaches = new Set([sub('Acme')]);
      for (const wholeAccount of [false, true]) {
        const read = ok<{ entries: { lines: { after: unknown }[] }[] }>(
          await rest('Kim').call('activity-log.list', { action: 'clients.export', wholeAccount, limit: 200 }),
          `Kim reads the log, wholeAccount ${wholeAccount}`,
        );
        const told = read.entries.flatMap((x) => x.lines.flatMap((l) => ((l.after as { ids?: string[] } | null)?.ids ?? []))).filter((id) => !reaches.has(id));
        expect(told, `wholeAccount ${wholeAccount}`).toEqual([]);
      }
    });
  });
});
