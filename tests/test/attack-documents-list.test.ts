// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness, Outcome } from '../src/index.ts';
import { company } from './attack-companies.ts';
import { bootPayments } from './attack-payments.ts';
import { STAFF_ACTIONS } from './attack-records.ts';
import { OWNER, agreementTree, clientTree, createTemplate, ok, owner, person, prose, rest, verdict, withRole, type Person } from './attack-documents-fields.ts';

const STATUSES = ['draft', 'sent', 'completed', 'declined', 'withdrawn', 'expired', 'awaiting-payment'] as const;
type Status = (typeof STATUSES)[number];
type Stored = Exclude<Status, 'expired'>;
type Counts = Record<Status, number>;

interface Listed {
  id: string;
  title: string;
  status: Status;
  recipients: { contactId: string }[];
}
interface Page {
  documents: Listed[];
  cursor: string | null;
  counts: Counts;
}

let h: Harness;

afterAll(async () => {
  await h?.close();
});

const list = (input: Record<string, unknown>, who = OWNER, subAccount = 'Acme'): Promise<Outcome> => rest(h, who, subAccount).call('payments.documents.list', input);
const page = async (input: Record<string, unknown>, who = OWNER, subAccount = 'Acme'): Promise<Page> => ok<Page>(await list(input, who, subAccount), `listing documents ${JSON.stringify(input)} as ${who}`);

interface Walk {
  docs: Listed[];
  ids: string[];
  counts: Counts[];
  sizes: number[];
}

async function walk(input: Record<string, unknown>, who = OWNER, subAccount = 'Acme'): Promise<Walk> {
  const out: Walk = { docs: [], ids: [], counts: [], sizes: [] };
  let cursor: string | null = null;
  do {
    const got: Page = await page({ ...input, ...(cursor === null ? {} : { cursor }) }, who, subAccount);
    out.docs.push(...got.documents);
    out.counts.push(got.counts);
    out.sizes.push(got.documents.length);
    cursor = got.cursor;
    if (out.sizes.length > 400) throw new Error('the list never ended');
  } while (cursor !== null);
  out.ids = out.docs.map((d) => d.id);
  return out;
}

const zero = (): Counts => Object.fromEntries(STATUSES.map((s) => [s, 0])) as Counts;
const countOf = (statuses: readonly Status[]): Counts => {
  const c = zero();
  for (const s of statuses) c[s] += 1;
  return c;
};
const dupes = (ids: readonly string[]): string[] => ids.filter((id, i) => ids.indexOf(id) !== i);

const today = (): string => new Date(h.clock.now()).toISOString().slice(0, 10);
const dayOffset = (days: number): string => new Date(h.clock.now() + days * 86_400_000).toISOString().slice(0, 10);

interface TruthRow {
  id: string;
  status: Stored;
  expires_on: string | null;
}

const statusNow = (r: TruthRow): Status => ((r.status === 'sent' || r.status === 'draft') && r.expires_on !== null && r.expires_on < today() ? 'expired' : r.status);

async function truth(subAccount = 'Acme'): Promise<{ id: string; status: Status }[]> {
  const { rows } = await h.pools.admin.query<TruthRow>(
    'SELECT id::text, status, expires_on::text FROM payments.documents WHERE sub_account_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC',
    [h.world.subAccount(subAccount).id],
  );
  return rows.map((r) => ({ id: r.id, status: statusNow(r) }));
}

interface Copy {
  id: string;
  title: string;
  at: string;
  status: Stored;
  expiresOn?: string | null;
}

async function columns(table: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'payments' AND table_name = $1 AND is_generated = 'NEVER' ORDER BY ordinal_position",
    [table],
  );
  return rows.map((r) => r.column_name);
}

async function copies(source: string, made: readonly Copy[]): Promise<void> {
  const doc = await columns('documents');
  const docSet: Record<string, string> = {
    id: 'c.id',
    title: 'c.title',
    created_at: 'c.at',
    status: 'c.status',
    expires_on: 'c.expires_on',
    invoice_id: 'NULL',
    signed_pdf: "CASE WHEN c.status = 'completed' THEN coalesce(d.shown_pdf, decode('00', 'hex')) END",
    sha256: "CASE WHEN c.status = 'completed' THEN d.shown_sha256 END",
    completed_at: "CASE WHEN c.status = 'completed' THEN c.at END",
    deleted_at: 'NULL',
    version: '1',
  };
  await h.pools.admin.query(
    `INSERT INTO payments.documents (${doc.join(', ')})
     SELECT ${doc.map((col) => docSet[col] ?? `d.${col}`).join(', ')}
       FROM payments.documents d
       CROSS JOIN unnest($2::uuid[], $3::text[], $4::timestamptz[], $5::text[], $6::date[]) AS c(id, title, at, status, expires_on)
      WHERE d.id = $1`,
    [source, made.map((c) => c.id), made.map((c) => c.title), made.map((c) => c.at), made.map((c) => c.status), made.map((c) => c.expiresOn ?? null)],
  );
  const rec = await columns('document_recipients');
  const recSet: Record<string, string> = {
    id: 'gen_random_uuid()',
    document_id: 'c.id',
    token: 'NULL',
    status: "'waiting'",
    signature: 'NULL',
    signed_at: 'NULL',
    decline_reason: 'NULL',
    fills: 'NULL',
    sent_messages: 'NULL',
    created_at: 'c.at',
    deleted_at: 'NULL',
    version: '1',
  };
  await h.pools.admin.query(
    `INSERT INTO payments.document_recipients (${rec.join(', ')})
     SELECT ${rec.map((col) => recSet[col] ?? `r.${col}`).join(', ')}
       FROM payments.document_recipients r
       CROSS JOIN unnest($2::uuid[], $3::timestamptz[]) AS c(id, at)
      WHERE r.document_id = $1 AND r.deleted_at IS NULL`,
    [source, made.map((c) => c.id), made.map((c) => c.at)],
  );
}

async function documentTitled(title: string, recipients: string[], options: { recordId?: string; subAccount?: string } = {}): Promise<string> {
  const subAccount = options.subAccount ?? 'Acme';
  const body = prose(recipients.length > 1 ? agreementTree() : clientTree());
  const template = ok<{ id: string }>(await createTemplate(h, { title, body }, subAccount), `the Owner making the template "${title}"`);
  const input = { templateId: template.id, recipients: recipients.map((contactId) => ({ contactId })), ...(options.recordId === undefined ? {} : { recordId: options.recordId }) };
  return ok<{ id: string }>(await owner(h, subAccount).call('payments.documents.create', input), `the Owner making "${title}"`).id;
}

async function contactWithEmail(first: string, last: string, email: string): Promise<Person> {
  const made = ok<{ id: string }>(await owner(h).call('contacts.create', { firstName: first, lastName: last, email }), `adding ${first} ${last}`);
  return { id: made.id, email, name: `${first} ${last}` };
}

const at = (iso: string, plusMs: number): string => new Date(Date.parse(iso) + plusMs).toISOString();
const HOUR = 3_600_000;

const BULK = 230;
let bulk: (Copy & { now: Status })[] = [];
let ada: Person;

let ruth: Person;
let ruthDocs: { id: string; status: Status; at: string; title: string }[] = [];

let titled: Record<string, string> = {};
let philippa: Person;
let philippaDoc = '';

let edges: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', string> = { A: '', B: '', C: '', D: '', E: '', F: '' };

let mine: Person;
let alsoMine: Person;
let samsClient: Person;
const kimDocs: Record<'visible' | 'visibleToo' | 'visibleCompleted' | 'hidden' | 'mixed' | 'hiddenRecord' | 'hiddenCompleted', string> = {
  visible: '',
  visibleToo: '',
  visibleCompleted: '',
  hidden: '',
  mixed: '',
  hiddenRecord: '',
  hiddenCompleted: '',
};

let birchDoc = '';
let samsCompany: { id: string };
let birchClient: Person;

beforeAll(async () => {
  h = await bootPayments({ template: await acceptanceTemplate() });
  const kimId = h.world.user('Kim').id;
  const samId = h.world.user('Sam').id;

  ada = await person(h, 'Ada', 'Lovelace');
  const adaSource = await documentTitled('Bookkeeping engagement letter', [ada.id]);

  const start = '2025-06-01T12:00:00.000Z';
  const tie = at(start, -120 * HOUR);
  const pattern: Stored[] = ['draft', 'sent', 'draft', 'withdrawn', 'sent', 'draft', 'awaiting-payment', 'draft', 'declined', 'sent'];
  bulk = Array.from({ length: BULK }, (_, i) => {
    let status: Stored = pattern[i % pattern.length] ?? 'draft';
    let expiresOn: string | null = null;
    if (i === 10) {
      status = 'sent';
      expiresOn = dayOffset(2);
    }
    if (i === 20) {
      status = 'draft';
      expiresOn = dayOffset(-1);
    }
    if (i === BULK - 2) {
      status = 'sent';
      expiresOn = '2025-01-31';
    }
    if (i === BULK - 1) status = 'completed';
    if (status === 'completed' && i !== BULK - 1) status = 'draft';
    const when = i >= 120 && i < 126 ? tie : at(start, -i * HOUR);
    const copy: Copy = { id: randomUUID(), title: `Bookkeeping engagement letter ${i + 1}`, at: when, status, expiresOn };
    return { ...copy, now: statusNow({ id: copy.id, status, expires_on: expiresOn }) };
  });
  await copies(adaSource, bulk);

  ruth = await person(h, 'Ruth', 'Ellison');
  const ruthSource = await documentTitled('Garden design proposal', [ruth.id]);
  const ruthPlan: { status: Stored; expiresOn?: string; at: string; title: string }[] = [
    { status: 'draft', at: '2023-05-01T09:00:00.000Z', title: 'Garden design proposal, front lawn' },
    { status: 'draft', at: '2023-05-02T09:00:00.000Z', title: 'Garden design proposal, patio' },
    { status: 'sent', at: '2023-05-03T09:00:00.000Z', title: 'Garden design proposal, pond' },
    { status: 'sent', at: '2023-05-04T09:00:00.000Z', title: 'Garden planting plan, borders' },
    { status: 'completed', at: '2023-05-05T09:00:00.000Z', title: 'Garden planting plan, orchard' },
    { status: 'completed', at: '2023-05-06T09:00:00.000Z', title: 'Garden design proposal, terrace' },
    { status: 'declined', at: '2023-05-07T09:00:00.000Z', title: 'Garden design proposal, greenhouse' },
    { status: 'withdrawn', at: '2023-05-08T09:00:00.000Z', title: 'Garden planting plan, hedges' },
    { status: 'awaiting-payment', at: '2023-05-09T09:00:00.000Z', title: 'Garden design proposal, decking' },
    { status: 'sent', expiresOn: '2023-06-01', at: '2023-05-10T09:00:00.000Z', title: 'Garden planting plan, meadow' },
    { status: 'draft', expiresOn: '2023-06-01', at: '2023-05-11T09:00:00.000Z', title: 'Garden design proposal, gate' },
    { status: 'draft', at: '2023-05-12T09:00:00.000Z', title: 'Garden planting plan, roses' },
  ];
  const ruthCopies = ruthPlan.map((p) => ({ id: randomUUID(), title: p.title, at: p.at, status: p.status, expiresOn: p.expiresOn ?? null }));
  await copies(ruthSource, ruthCopies);
  ruthDocs = [{ id: ruthSource, status: 'draft', at: new Date().toISOString(), title: 'Garden design proposal' }, ...ruthCopies.map((c) => ({ id: c.id, status: statusNow({ id: c.id, status: c.status, expires_on: c.expiresOn }), at: c.at, title: c.title }))];

  const titles = {
    percent: 'Spring 100% Renewal',
    percentNot: 'Spring 1000 Renewal',
    percentNotToo: 'Spring 100 Renewal offer',
    underscore: 'Q4_Budget sign-off',
    underscoreNot: 'Q4-Budget sign-off',
    underscoreNotToo: 'Q4 Budget sign-off',
    backslash: 'Shared drive \\Clients\\Ridgeway',
    backslashNot: 'Shared drive Clients Ridgeway',
    mixed: 'NorthWind Freight Contract',
  };
  const titleCopies = Object.entries(titles).map(([key, title], i) => ({ key, id: randomUUID(), title, at: at('2022-08-01T10:00:00.000Z', i * HOUR), status: 'sent' as const }));
  await copies(adaSource, titleCopies);
  titled = Object.fromEntries(titleCopies.map((c) => [c.key, c.id]));

  const tag = randomUUID().slice(0, 6);
  philippa = await contactWithEmail('Philippa', 'Quennell', `pq.${tag}@harrowgate-consulting.example`);
  philippaDoc = await documentTitled('Consulting agreement', [philippa.id]);

  const edgeAt = {
    A: '2024-03-09T23:59:59.999Z',
    B: '2024-03-10T00:00:00.000Z',
    C: '2024-03-10T23:59:59.999Z',
    D: '2024-03-11T00:00:00.000Z',
    E: '2024-03-11T23:59:59.999Z',
    F: '2024-03-12T00:00:00.000Z',
  } as const;
  const edgeCopies = (Object.keys(edgeAt) as (keyof typeof edgeAt)[]).map((k) => ({ k, id: randomUUID(), title: `Calloway lease ${k}`, at: edgeAt[k], status: 'draft' as const }));
  await copies(adaSource, edgeCopies);
  edges = Object.fromEntries(edgeCopies.map((c) => [c.k, c.id])) as typeof edges;

  mine = await person(h, 'Margaret', 'Hamilton', 'Acme', { ownerId: kimId });
  alsoMine = await person(h, 'Katherine', 'Johnson', 'Acme', { ownerId: kimId });
  samsClient = await person(h, 'Dorothy', 'Vaughan', 'Acme', { ownerId: samId });
  samsCompany = await company(h, { name: 'Vaughan Aeronautics', ownerId: samId });
  kimDocs.visible = await documentTitled('Orbital mechanics retainer', [mine.id]);
  kimDocs.visibleToo = await documentTitled('Orbital mechanics retainer', [alsoMine.id]);
  kimDocs.hidden = await documentTitled('Orbital mechanics retainer', [samsClient.id]);
  kimDocs.mixed = await documentTitled('Orbital mechanics retainer', [mine.id, samsClient.id]);
  kimDocs.hiddenRecord = await documentTitled('Orbital mechanics retainer', [alsoMine.id], { recordId: samsCompany.id });
  kimDocs.visibleCompleted = randomUUID();
  kimDocs.hiddenCompleted = randomUUID();
  await copies(kimDocs.visible, [{ id: kimDocs.visibleCompleted, title: 'Orbital mechanics retainer', at: '2021-02-01T10:00:00.000Z', status: 'completed' }]);
  await copies(kimDocs.hidden, [{ id: kimDocs.hiddenCompleted, title: 'Orbital mechanics retainer', at: '2021-02-02T10:00:00.000Z', status: 'completed' }]);

  birchClient = await person(h, 'Mary', 'Jackson', 'Birch');
  birchDoc = await documentTitled('Orbital mechanics retainer', [birchClient.id], { subAccount: 'Birch' });
}, 10 * 60_000);

describe('paging past 200', () => {
  it('reaches every document by paging at 50, none twice, newest first, in the database order, with the same true counts on every page', async () => {
    const expected = await truth();
    expect(expected.length, 'Acme holds more than 200 documents').toBeGreaterThan(200);
    const got = await walk({});
    expect(dupes(got.ids), 'no document twice').toEqual([]);
    expect(got.ids, 'every document, newest first (made time, then id)').toEqual(expected.map((r) => r.id));
    expect(got.sizes.slice(0, -1).every((n) => n === 50), `every page but the last holds 50: ${got.sizes.join(',')}`).toBe(true);
    expect(got.ids).toContain(bulk[BULK - 1]?.id);
    expect(got.ids).not.toContain(birchDoc);
    const counts = countOf(expected.map((r) => r.status));
    for (const [i, c] of got.counts.entries()) expect(c, `the counts on page ${i + 1}`).toEqual(counts);
    expect(countOf(got.docs.map((d) => d.status))).toEqual(counts);
  }, 5 * 60_000);

  it('pages at 7 through a tie of six made times in the same order, none twice', async () => {
    const expected = (await truth()).map((r) => r.id);
    const got = await walk({ limit: 7 });
    expect(dupes(got.ids)).toEqual([]);
    expect(got.ids).toEqual(expected);
    const tied = bulk.slice(120, 126).map((c) => c.id);
    const where = tied.map((id) => got.ids.indexOf(id));
    expect(where.every((i) => i >= 0), 'all six tied documents listed').toBe(true);
  }, 5 * 60_000);

  it('answers exactly 200 for limit 200 with a cursor to the rest, and the rest after it', async () => {
    const expected = (await truth()).map((r) => r.id);
    const first = await page({ limit: 200 });
    expect(first.documents).toHaveLength(200);
    expect(first.cursor).not.toBeNull();
    const after = await walk({ limit: 200, cursor: first.cursor });
    expect([...first.documents.map((d) => d.id), ...after.ids]).toEqual(expected);
  }, 5 * 60_000);

  it('finds a completed document past the newest 200 by its status', async () => {
    const old = bulk[BULK - 1];
    if (!old) throw new Error('no oldest copy');
    const all = await truth();
    expect(all.findIndex((r) => r.id === old.id), 'it is past the newest 200').toBeGreaterThanOrEqual(BULK - 1);
    const expected = all.filter((r) => r.status === 'completed').map((r) => r.id);
    const got = await walk({ status: 'completed' });
    expect(got.ids).toEqual(expected);
    expect(got.ids).toContain(old.id);
    expect(got.docs.every((d) => d.status === 'completed')).toBe(true);
  }, 5 * 60_000);

  it('lists a sent document past its last day, 229th in age, as expired and not as sent; one whose last day is ahead stays sent', async () => {
    const expiredSent = bulk[BULK - 2];
    const lastDayToday = bulk[10];
    const expiredDraft = bulk[20];
    if (!expiredSent || !lastDayToday || !expiredDraft) throw new Error('missing copies');
    const all = await truth();
    const expired = await walk({ status: 'expired' });
    expect(expired.ids).toEqual(all.filter((r) => r.status === 'expired').map((r) => r.id));
    expect(expired.ids).toContain(expiredSent.id);
    expect(expired.ids).toContain(expiredDraft.id);
    expect(expired.docs.every((d) => d.status === 'expired')).toBe(true);
    const sent = await walk({ status: 'sent' });
    expect(sent.ids).toEqual(all.filter((r) => r.status === 'sent').map((r) => r.id));
    expect(sent.ids).not.toContain(expiredSent.id);
    expect(sent.ids).toContain(lastDayToday.id);
  }, 5 * 60_000);

  it('pages a status filter across several pages in order, none twice, with counts that ignore the status', async () => {
    const all = await truth();
    const drafts = all.filter((r) => r.status === 'draft').map((r) => r.id);
    expect(drafts.length, 'drafts fill several pages').toBeGreaterThan(60);
    const got = await walk({ status: 'draft', limit: 30 });
    expect(dupes(got.ids)).toEqual([]);
    expect(got.ids).toEqual(drafts);
    const counts = countOf(all.map((r) => r.status));
    for (const c of got.counts) expect(c).toEqual(counts);
  }, 5 * 60_000);
});

describe('counts', () => {
  const ruthCounts = () => countOf(ruthDocs.map((d) => d.status));

  it("count every status of one recipient's documents exactly, whatever the status filter", async () => {
    expect(ruthCounts(), 'Ruth holds every status').toEqual({ draft: 4, sent: 2, completed: 2, declined: 1, withdrawn: 1, expired: 2, 'awaiting-payment': 1 });
    for (const status of [undefined, ...STATUSES]) {
      const got = await walk({ contactId: ruth.id, ...(status === undefined ? {} : { status }), limit: 5 });
      for (const c of got.counts) expect(c, `counts with status ${status ?? 'none'}`).toEqual(ruthCounts());
      const want = ruthDocs.filter((d) => status === undefined || d.status === status);
      expect(new Set(got.ids), `documents with status ${status ?? 'none'}`).toEqual(new Set(want.map((d) => d.id)));
      expect(got.ids).toHaveLength(want.length);
    }
  }, 5 * 60_000);

  it('honour the made-from-and-to days and the query alongside the recipient', async () => {
    const inMay = (d: { at: string }, from: string, to: string) => d.at.slice(0, 10) >= from && d.at.slice(0, 10) <= to;
    const windowed = await page({ contactId: ruth.id, from: '2023-05-04', to: '2023-05-09', status: 'completed' });
    expect(windowed.counts).toEqual(countOf(ruthDocs.filter((d) => inMay(d, '2023-05-04', '2023-05-09')).map((d) => d.status)));
    expect(new Set(windowed.documents.map((d) => d.id))).toEqual(new Set(ruthDocs.filter((d) => inMay(d, '2023-05-04', '2023-05-09') && d.status === 'completed').map((d) => d.id)));
    const planting = await page({ contactId: ruth.id, query: 'planting PLAN' });
    const want = ruthDocs.filter((d) => d.title.toLowerCase().includes('planting plan'));
    expect(planting.counts).toEqual(countOf(want.map((d) => d.status)));
    expect(new Set(planting.documents.map((d) => d.id))).toEqual(new Set(want.map((d) => d.id)));
  }, 5 * 60_000);

  it("answer every status, zero where none match, for a filter nothing matches", async () => {
    const none = await page({ query: `Nothing called ${randomUUID()}` });
    expect(none).toEqual({ documents: [], cursor: null, counts: zero() });
  }, 5 * 60_000);
});

describe('cursors', () => {
  const refusedAtCursor = (outcome: Outcome) => verdict(outcome);

  it('refuse a cursor from another status, recipient, query, day range or record', async () => {
    const drafts = await page({ status: 'draft', limit: 1 });
    expect(drafts.cursor).not.toBeNull();
    const cursor = drafts.cursor as string;
    expect(refusedAtCursor(await list({ status: 'sent', limit: 1, cursor })), 'another status').toBe('invalid_input cursor');
    expect(refusedAtCursor(await list({ limit: 1, cursor })), 'no status').toBe('invalid_input cursor');
    expect(refusedAtCursor(await list({ status: 'draft', contactId: ada.id, limit: 1, cursor })), 'a recipient added').toBe('invalid_input cursor');
    expect(refusedAtCursor(await list({ status: 'draft', query: 'Bookkeeping', limit: 1, cursor })), 'a query added').toBe('invalid_input cursor');
    expect(refusedAtCursor(await list({ status: 'draft', from: '2025-01-01', limit: 1, cursor })), 'a day added').toBe('invalid_input cursor');

    const queried = await page({ query: 'Bookkeeping', limit: 1 });
    expect(queried.cursor).not.toBeNull();
    expect(refusedAtCursor(await list({ query: 'Garden', limit: 1, cursor: queried.cursor })), 'another query').toBe('invalid_input cursor');
    const ranged = await page({ from: '2025-05-01', to: '2025-06-30', limit: 1 });
    expect(ranged.cursor).not.toBeNull();
    expect(refusedAtCursor(await list({ from: '2025-05-01', to: '2025-06-29', limit: 1, cursor: ranged.cursor })), 'another last day').toBe('invalid_input cursor');
    expect(verdict(await list({ status: 'draft', limit: 3, cursor })), 'only the page size changed').toBe('ok');
  }, 5 * 60_000);

  it("refuse another list's cursor (tax rates, Contacts) and anything not a cursor", async () => {
    for (const label of ['VAT', 'Sales tax']) ok(await owner(h).call('payments.taxes.create', { label, rateBps: 2000 }), `adding ${label}`);
    const taxes = ok<{ cursor: string | null }>(await owner(h).call('payments.taxes.list', { limit: 1 }), 'listing tax rates');
    expect(taxes.cursor).not.toBeNull();
    expect(refusedAtCursor(await list({ limit: 1, cursor: taxes.cursor })), 'a tax rates cursor').toBe('invalid_input cursor');
    const contactsCursor = ok<{ cursor: string | null }>(await owner(h).call('contacts.list', { limit: 1 }), 'listing Contacts').cursor;
    expect(contactsCursor).not.toBeNull();
    expect(refusedAtCursor(await list({ limit: 1, cursor: contactsCursor })), 'a Contacts cursor').toBe('invalid_input cursor');
    const forged = Buffer.from(JSON.stringify({ o: 5, k: 'not-this-list' })).toString('base64url');
    for (const cursor of ['not a cursor', forged, '', Buffer.from(JSON.stringify({ o: -1 })).toString('base64url')]) {
      expect(refusedAtCursor(await list({ limit: 1, cursor })), `cursor ${JSON.stringify(cursor)}`).toBe('invalid_input cursor');
    }
  }, 5 * 60_000);
});

describe('query', () => {
  const ids = async (query: string, extra: Record<string, unknown> = {}) => (await walk({ query, ...extra })).ids;

  it('takes % as a literal percent sign', async () => {
    expect(await ids('100%')).toEqual([titled['percent']]);
    expect(await ids('spring 100% RENEWAL')).toEqual([titled['percent']]);
  }, 5 * 60_000);

  it('takes _ as a literal underscore', async () => {
    expect(await ids('q4_budget')).toEqual([titled['underscore']]);
    expect(await ids('  Q4_Budget  '), 'the query trimmed').toEqual([titled['underscore']]);
  }, 5 * 60_000);

  it('takes a backslash as itself', async () => {
    expect(await ids('\\Clients')).toEqual([titled['backslash']]);
    expect(await ids('\\')).toEqual([titled['backslash']]);
  }, 5 * 60_000);

  it('matches the title whatever its case', async () => {
    expect(await ids('northwind freight')).toEqual([titled['mixed']]);
    expect(await ids('NORTHWIND')).toEqual([titled['mixed']]);
  }, 5 * 60_000);

  it("matches a recipient's shown name and email whatever their case, though neither is in the title", async () => {
    expect(await ids('pHiLiPpA qUeNnElL')).toEqual([philippaDoc]);
    expect(await ids('HARROWGATE-CONSULTING')).toEqual([philippaDoc]);
    expect(await ids(philippa.email.toUpperCase())).toEqual([philippaDoc]);
    const adas = await walk({ query: 'ada lovelace', limit: 200 });
    expect(adas.ids.length).toBeGreaterThan(BULK);
    expect(adas.ids).toContain(bulk[BULK - 1]?.id);
    expect(adas.ids).not.toContain(philippaDoc);
  }, 5 * 60_000);

  it('refuses an empty or blank query, and one past 200 characters', async () => {
    expect(verdict(await list({ query: '' }))).toBe('invalid_input query');
    expect(verdict(await list({ query: '    ' }))).toBe('invalid_input query');
    expect(verdict(await list({ query: 'a'.repeat(201) }))).toBe('invalid_input query');
    expect(verdict(await list({ query: 'a'.repeat(200) }))).toBe('ok');
  }, 5 * 60_000);
});

describe('from and to', () => {
  const calloway = async (range: Record<string, unknown>) => (await walk({ query: 'Calloway lease', ...range })).ids;

  it('include whole UTC days at both ends, to the millisecond', async () => {
    expect(await calloway({ from: '2024-03-10', to: '2024-03-11' })).toEqual([edges.E, edges.D, edges.C, edges.B]);
    expect(await calloway({ from: '2024-03-11' })).toEqual([edges.F, edges.E, edges.D]);
    expect(await calloway({ to: '2024-03-10' })).toEqual([edges.C, edges.B, edges.A]);
    expect(await calloway({ from: '2024-03-10', to: '2024-03-10' }), 'one day').toEqual([edges.C, edges.B]);
    expect((await walk({ from: '2024-03-10', to: '2024-03-11' })).ids).toEqual([edges.E, edges.D, edges.C, edges.B]);
  }, 5 * 60_000);

  it('count only the days given', async () => {
    const got = await page({ from: '2024-03-10', to: '2024-03-11' });
    expect(got.counts).toEqual(countOf(['draft', 'draft', 'draft', 'draft']));
  }, 5 * 60_000);

  it('refuse to before from, and a day that is not a date', async () => {
    expect(verdict(await list({ from: '2024-03-11', to: '2024-03-10' }))).toBe('invalid_input to');
    expect(verdict(await list({ from: '2024-02-30' }))).toBe('invalid_input from');
    expect(verdict(await list({ to: '10/03/2024' }))).toMatch(/^invalid_input to(,to)*$/);
    expect(verdict(await list({ from: '2024-02-29', to: '2024-02-29' })), 'a leap day').toBe('ok');
  }, 5 * 60_000);
});

describe('limit', () => {
  it('takes 1 to 200, 50 unless given, and refuses anything else', async () => {
    expect((await page({})).documents).toHaveLength(50);
    expect((await page({ limit: 1 })).documents).toHaveLength(1);
    expect((await page({ limit: 200 })).documents).toHaveLength(200);
    for (const limit of [0, 201, -1, 1.5, 'ten', 10_000]) expect(verdict(await list({ limit })), `limit ${JSON.stringify(limit)}`).toBe('invalid_input limit');
  }, 5 * 60_000);
});

describe('a Role under "assigned to me only"', () => {
  const rights = { contacts: STAFF_ACTIONS, companies: STAFF_ACTIONS, opportunities: STAFF_ACTIONS, payments: ['view'] as const };
  const asKim = <T>(fn: () => Promise<T>) => withRole(h, 'Kim', { rights, onlyAssigned: true }, fn);

  it('never sees nor counts a document with a recipient or a Record she cannot see', async () => {
    await asKim(async () => {
      const got = await walk({ query: 'Orbital mechanics', limit: 1 }, 'Kim');
      expect(new Set(got.ids)).toEqual(new Set([kimDocs.visible, kimDocs.visibleToo, kimDocs.visibleCompleted]));
      expect(got.sizes, 'three pages of one, the last ending at her own').toEqual([1, 1, 1]);
      for (const c of got.counts) expect(c).toEqual(countOf(['draft', 'draft', 'completed']));
      const completed = await page({ query: 'Orbital mechanics', status: 'completed' }, 'Kim');
      expect(completed.documents.map((d) => d.id)).toEqual([kimDocs.visibleCompleted]);
      expect(completed.counts).toEqual(countOf(['draft', 'draft', 'completed']));
      const all = await walk({}, 'Kim');
      for (const id of [kimDocs.hidden, kimDocs.mixed, kimDocs.hiddenRecord, kimDocs.hiddenCompleted, birchDoc]) expect(all.ids).not.toContain(id);
      expect(Object.values(all.counts[0] ?? zero()).reduce((a, b) => a + b, 0), 'her counts add up to what she pages').toBe(all.ids.length);
    });
  }, 5 * 60_000);

  it("finds nothing and counts nothing by a hidden Contact's name, email or id, as for a Contact that does not exist", async () => {
    await asKim(async () => {
      expect(await page({ query: 'Dorothy Vaughan' }, 'Kim')).toEqual({ documents: [], cursor: null, counts: zero() });
      expect(await page({ query: samsClient.email }, 'Kim')).toEqual({ documents: [], cursor: null, counts: zero() });
      const hidden = await list({ contactId: samsClient.id }, 'Kim');
      const missing = await list({ contactId: randomUUID() }, 'Kim');
      expect(hidden.ok ? hidden.data : verdict(hidden)).toEqual(missing.ok ? missing.data : verdict(missing));
      if (hidden.ok) expect(hidden.data).toEqual({ documents: [], cursor: null, counts: zero() });
    });
  }, 5 * 60_000);

  it("lists her own Contact's documents by contactId without the one shared with a hidden Contact", async () => {
    await asKim(async () => {
      const got = await walk({ contactId: mine.id }, 'Kim');
      expect(new Set(got.ids)).toEqual(new Set([kimDocs.visible, kimDocs.visibleCompleted]));
      expect(got.counts[0]).toEqual(countOf(['draft', 'completed']));
    });
  }, 5 * 60_000);

  it('the Owner sees and counts all of them, and the one about a Record by recordId', async () => {
    const got = await walk({ query: 'Orbital mechanics' });
    expect(new Set(got.ids)).toEqual(new Set(Object.values(kimDocs)));
    expect(got.counts[0]).toEqual(countOf(['draft', 'draft', 'draft', 'draft', 'draft', 'completed', 'completed']));
    expect(await page({ recordId: samsCompany.id })).toMatchObject({ documents: [{ id: kimDocs.hiddenRecord }], cursor: null, counts: countOf(['draft']) });
    await asKim(async () => {
      const hidden = await list({ recordId: samsCompany.id }, 'Kim');
      const missing = await list({ recordId: randomUUID() }, 'Kim');
      expect(hidden.ok ? hidden.data : verdict(hidden), "Sam's Company as for one that does not exist").toEqual(missing.ok ? missing.data : verdict(missing));
    });
  }, 5 * 60_000);
});

describe("another Sub-account's documents", () => {
  it('never appear in Acme by title, recipient or day, and Acme’s never in Birch', async () => {
    const acme = await walk({ query: 'Orbital mechanics' });
    expect(acme.ids).not.toContain(birchDoc);
    expect(await page({ contactId: birchClient.id })).toEqual({ documents: [], cursor: null, counts: zero() });
    expect(await page({ query: 'Mary Jackson' })).toEqual({ documents: [], cursor: null, counts: zero() });
    const birch = await walk({}, OWNER, 'Birch');
    expect(birch.ids).toEqual((await truth('Birch')).map((r) => r.id));
    expect(birch.ids).toContain(birchDoc);
    for (const id of Object.values(kimDocs)) expect(birch.ids).not.toContain(id);
    const birchQueried = await walk({ query: 'Orbital mechanics' }, OWNER, 'Birch');
    expect(birchQueried.ids).toEqual([birchDoc]);
    expect(birchQueried.counts[0]).toEqual(countOf(['draft']));
  }, 5 * 60_000);
});
