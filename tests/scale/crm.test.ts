// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import {
  ADMIN,
  Capped,
  LAST_NAMES,
  codeOf,
  contactId,
  emailOf,
  measure,
  note,
  ok,
  report,
  requireTestMachine,
  rest,
  seedAcme,
  timedCall,
  timing,
  within,
  type Seeded,
} from './seed.ts';

const SIZE = { contacts: 5_000_000, companies: 20_000, linked: 440_000, valued: 1_000_000 };
const PAGE_MS = 300;
const COUNT_MS = 1_500;
const MIN = 60_000;

const CONTAINS = { all: [{ field: 'firstName', op: 'contains', value: 'e' }, { field: 'linked.company.name', op: 'contains', value: 'Corp' }] };
const BY_LAST_NAME = [{ field: 'lastName', direction: 'asc' }];

let h: Harness;
let seeded: Seeded;
let truth: Map<string, string>;

const random = (n: number) => 1 + Math.floor(Math.random() * n);

interface Listed {
  contacts: { id: string }[];
  count: number;
  cursor: string | null;
}

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  seeded = await seedAcme(h, SIZE);
  note(`SCALE seed: ${SIZE.contacts} Contacts, ${SIZE.companies} Companies, ${SIZE.linked} links, ${SIZE.valued} field values in ${seeded.seconds} s`);
  const { rows } = await h.pools.admin.query<{ id: string; email: string | null }>(
    `WITH corp AS (
       SELECT co.id FROM companies co
         JOIN records o ON o.sub_account_id = co.sub_account_id AND o.account_id = co.account_id AND o.id = co.id AND o.deleted_at IS NULL
       WHERE co.sub_account_id = $1 AND co.name ILIKE '%corp%'),
     linked AS (
       SELECT l.to_id AS id FROM record_links l JOIN corp ON corp.id = l.from_id WHERE l.sub_account_id = $1 AND l.deleted_at IS NULL
       UNION
       SELECT l.from_id FROM record_links l JOIN corp ON corp.id = l.to_id WHERE l.sub_account_id = $1 AND l.deleted_at IS NULL)
     SELECT c.id, c.email FROM linked
       JOIN contacts c ON c.sub_account_id = $1 AND c.id = linked.id
       JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id
     WHERE r.deleted_at IS NULL AND c.erased_at IS NULL AND strpos(lower(c.first_name), 'e') > 0`,
    [seeded.subAccountId],
  );
  truth = new Map(rows.map((r) => [r.id, r.email ?? '']));
  note(`SCALE contains set: ${truth.size} Contacts`);
}, 60 * MIN);

beforeEach((context) => {
  note(`START ${context.task.name}`);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const admin = () => rest(h, ADMIN);
const sam = () => rest(h, 'Sam');

async function allPages(d: Driver, input: Record<string, unknown>): Promise<{ ids: string[]; count: number; ms: number[] }> {
  const ids: string[] = [];
  const ms: number[] = [];
  let count = -1;
  let cursor: string | null = null;
  do {
    const page: { ms: number; data: Listed } = await timedCall<Listed>(h, d, 'contacts.list', { ...input, ...(cursor === null ? {} : { cursor }) }, `page ${ms.length + 1}`);
    ms.push(page.ms);
    if (count < 0) count = page.data.count;
    ids.push(...page.data.contacts.map((c) => c.id));
    cursor = page.data.cursor;
  } while (cursor !== null);
  return { ids, count, ms };
}

function difference(a: Iterable<string>, b: ReadonlySet<string> | ReadonlyMap<string, unknown>): string[] {
  return [...a].filter((x) => !b.has(x));
}

describe('A Sub-account with 5 million Contacts: speed budgets', { timeout: 20 * MIN }, () => {
  it('contacts.create.ac9: adding one more Contact answers within 300 ms at p95, with no limit', async () => {
    const t = await measure(20, async (i) => (await timedCall(h, admin(), 'contacts.create', { firstName: 'Scale', email: `scale-add-${i}-${Date.now()}@example.com` }, 'adding a Contact')).ms);
    expect(t.p95, report('contacts.create', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('opening a Contact (contacts.get) answers within 300 ms at p95', async () => {
    const t = await measure(30, async () => (await timedCall(h, admin(), 'contacts.get', { id: contactId(random(SIZE.contacts)) }, 'opening a Contact')).ms);
    expect(t.p95, report('contacts.get', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('regression: the first page of the whole list of 5 million Contacts answers within 300 ms at p95 (contacts.list.ac5)', async () => {
    let count = 0;
    const t = await measure(15, async () => {
      const r = await timedCall<Listed>(h, admin(), 'contacts.list', { limit: 50 }, 'the first page');
      count = r.data.count;
      return r.ms;
    });
    const live = Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM records WHERE sub_account_id = $1 AND kind = 'contact' AND deleted_at IS NULL`, [seeded.subAccountId])).rows[0]?.n);
    expect(count, 'the count is every live Contact').toBe(live);
    expect(t.p95, report('contacts.list first page', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('regression: scrolling the list of 5 million Contacts answers each 500-row page within 300 ms at p95 (contacts.list.ac5)', async () => {
    const d = admin();
    const ms: number[] = [];
    let cursor: string | null = null;
    let rows = 0;
    let capped = false;
    try {
      while (rows < 100_000) {
        const page: { ms: number; data: Listed } = await timedCall<Listed>(h, d, 'contacts.list', { limit: 500, ...(cursor === null ? {} : { cursor }) }, `page ${ms.length + 1}`);
        ms.push(page.ms);
        rows += page.data.contacts.length;
        cursor = page.data.cursor;
        if (cursor === null) break;
        if (ms.length >= 40 && timing(ms).p95 > 3 * PAGE_MS) break;
      }
    } catch (error) {
      if (!(error instanceof Capped)) throw error;
      ms.push(error.ms);
      capped = true;
    }
    const t = timing(ms, capped);
    expect(t.p95, `${report('contacts.list scrolling', t, PAGE_MS)}; reached ${rows} rows`).toBeLessThanOrEqual(PAGE_MS);
    expect(rows, 'scrolled 100,000 rows').toBeGreaterThanOrEqual(100_000);
  });

  it('regression: "starts with" on email among 5 million Contacts answers within 300 ms at p95', async () => {
    const t = await measure(15, async () => (await timedCall(h, admin(), 'contacts.list', { filter: { field: 'email', op: 'starts_with', value: `p${random(SIZE.contacts)}@` }, limit: 50 }, 'a starts-with list')).ms);
    expect(t.p95, report('contacts.list email starts with', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('regression: "starts with" on last name among 5 million Contacts answers within 300 ms at p95', async () => {
    const t = await measure(15, async () => (await timedCall(h, admin(), 'contacts.list', { filter: { field: 'lastName', op: 'starts_with', value: LAST_NAMES[random(40) - 1]?.slice(0, 3) ?? 'Bak' }, limit: 50 }, 'a starts-with list')).ms);
    expect(t.p95, report('contacts.list last name starts with', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('regression: a filter on a custom field among 5 million Contacts is complete within 300 ms at p95 (contacts.filter.fields.ac5)', async () => {
    const key = seeded.field.key;
    const first = await timedCall<Listed>(h, admin(), 'contacts.list', { filter: { field: key, op: 'is', value: codeOf(17) }, limit: 500 }, 'the first filter on the field');
    const expected = new Set<string>();
    for (let i = 17; i <= SIZE.valued; i += 5000) expected.add(contactId(i));
    expect(first.data.count, 'the count is complete').toBe(expected.size);
    expect(new Set(first.data.contacts.map((c) => c.id)), 'every matching Contact').toEqual(expected);
    const t = await measure(15, async () => (await timedCall(h, admin(), 'contacts.list', { filter: { field: key, op: 'is', value: codeOf(random(4999)) }, limit: 50 }, 'filtering on the field')).ms, 0);
    expect(t.p95, `${report('contacts.list custom field', t, PAGE_MS)}; first filter ${Math.round(first.ms)} ms`).toBeLessThanOrEqual(PAGE_MS);
  });

  it('regression: the search box (search.query) among 5 million Contacts answers within 300 ms at p95', async () => {
    const t = await measure(20, async (i) => {
      const n = random(SIZE.contacts);
      return (await timedCall(h, admin(), 'search.query', { q: i % 2 === 0 ? emailOf(n) : `Peter ${LAST_NAMES[n % 40] ?? ''}` }, 'searching')).ms;
    });
    expect(t.p95, report('search.query', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('regression: the first page of a "contains" list of 110,001 matches with a linked Company condition, asked without its count (count: false), answers within 300 ms at p95 (contacts.filter.contains.ac2)', async () => {
    expect(truth.size, 'the list matches more than 100,000 Contacts').toBeGreaterThan(100_000);
    let page: string[] = [];
    const t = await measure(10, async () => {
      const r = await timedCall<Listed>(h, sam(), 'contacts.list', { filter: CONTAINS, limit: 50, count: false }, 'the contains page');
      page = r.data.contacts.map((c) => c.id);
      return r.ms;
    }, 1);
    expect(t.p95, report('contacts.list contains first page without its count', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
    expect({ rows: page.length, outside: difference(page, truth).length }, 'a full page of the list').toEqual({ rows: 50, outside: 0 });
  });

  it('regression: the exact count of that "contains" list, asked on its own call, answers within 1.5 s at p95 (contacts.filter.contains.ac2)', async () => {
    let count = 0;
    const t = await measure(10, async () => {
      const r = await timedCall<Listed>(h, sam(), 'contacts.list', { filter: CONTAINS, limit: 50 }, 'the contains count');
      count = r.data.count;
      return r.ms;
    }, 1);
    expect(t.p95, report('contacts.list contains count', t, COUNT_MS)).toBeLessThanOrEqual(COUNT_MS);
    expect(count, 'the count is exact').toBe(truth.size);
  });
});

describe('A "contains" list of more than 100,000 Contacts under concurrent edits', () => {
  it('regression: the count, pages and bulk tag set of the "contains" list agree under concurrent edits (contacts.filter.contains.ac2)', async () => {
    const probe = await timedCall<Listed>(h, sam(), 'contacts.list', { filter: CONTAINS, sort: BY_LAST_NAME, limit: 500 }, 'the first page, before anyone edits');
    note(`SCALE contains under edits: the first page answered in ${Math.round(probe.ms)} ms; paging every page while others edit`);
    const members = [...truth.keys()];
    let stop = false;
    let edits = 0;
    const refused: string[] = [];
    const editor = async (d: Driver) => {
      while (!stop) {
        const id = edits % 4 === 3 ? contactId(SIZE.linked + random(SIZE.contacts - SIZE.linked)) : (members[random(members.length) - 1] ?? '');
        const input = edits % 4 === 3 ? { id, city: `Edited ${edits}` } : { id, lastName: LAST_NAMES[random(40) - 1] ?? 'Baker' };
        const outcome = await d.call('contacts.update', input);
        if (outcome.ok) edits++;
        else if (refused.length < 5) refused.push(JSON.stringify(outcome.error).slice(0, 200));
      }
    };
    const editors = [editor(rest(h, 'Kim')), editor(rest(h, ADMIN)), editor(rest(h, ADMIN))];
    let read: { ids: string[]; count: number; ms: number[] };
    let bulkIds: string[];
    let jobId: string;
    try {
      read = await allPages(sam(), { filter: CONTAINS, sort: BY_LAST_NAME, limit: 500 });
      const job = (await timedCall<{ id: string }>(h, sam(), 'records.bulk.start', { kind: 'contact', selection: { filter: CONTAINS }, action: { type: 'tags.add', tags: ['scale-contains'] } }, 'the bulk tag action', 10 * MIN)).data;
      jobId = job.id;
      const items = ok<{ results?: { recordId: string }[] }>(await sam().call('records.bulk.get', { id: job.id, results: true }), 'the bulk set');
      bulkIds = (items.results ?? []).map((r) => r.recordId);
    } finally {
      stop = true;
      await Promise.all(editors);
    }
    const t = timing(read.ms);
    note(`SCALE contains under edits: ${read.ms.length} pages, ${edits} edits by others, count ${read.count}, paged ${read.ids.length} (${new Set(read.ids).size} distinct), bulk ${bulkIds.length}, truth ${truth.size}; page p50 ${t.p50} ms p95 ${t.p95} ms`);
    expect(edits, `others edited while Sam read (refusals: ${refused.join(' | ')})`).toBeGreaterThan(20);

    const paged = new Set(read.ids);
    const bulk = new Set(bulkIds);
    const summary = (name: string, got: ReadonlySet<string>, size: number) =>
      `${name}: ${size} rows, ${got.size} distinct, ${difference(truth.keys(), got).length} missing, ${difference(got, truth).length} extra`;
    expect(read.count, 'the count is the exact set').toBe(truth.size);
    expect({ duplicates: read.ids.length - paged.size, missing: difference(truth.keys(), paged).length, extra: difference(paged, truth).length }, summary('the pages', paged, read.ids.length)).toEqual({ duplicates: 0, missing: 0, extra: 0 });
    expect({ missing: difference(truth.keys(), bulk).length, extra: difference(bulk, truth).length }, summary('the bulk set', bulk, bulkIds.length)).toEqual({ missing: 0, extra: 0 });

    let status = '';
    for (let waited = 0; waited < 20 * MIN && status !== 'finished'; waited += 2_000) {
      status = ok<{ status: string }>(await sam().call('records.bulk.get', { id: jobId }), 'the bulk job').status;
      if (status !== 'finished') await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    expect(status, 'the bulk tag action finished').toBe('finished');
  }, 120 * MIN);
});

describe("An agent's bulk export at scale", () => {
  it("contacts.export.csv.ac4: an agent's export of every Contact in Paris (500,000) waits for a person, then holds exactly those Contacts", async () => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const input = { selection: { filter: { field: 'city', op: 'is', value: 'Paris' } }, columns: ['email'] };
    const { rows } = await h.pools.admin.query<{ email: string }>(
      `SELECT c.email FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id
       WHERE c.sub_account_id = $1 AND r.deleted_at IS NULL AND c.erased_at IS NULL AND lower(c.city) = 'paris'`,
      [seeded.subAccountId],
    );
    const expected = new Set(rows.map((r) => r.email));

    const ask = await within(h, assistant, 'contacts.export.start', input, 'the assistant exports them', { cap: 20 * MIN });
    note(`SCALE agent export: the ask answered in ${Math.round(ask.ms)} ms`);
    const asked = ask.outcome;
    expect(asked.ok ? 'ok' : asked.error.code, 'the export asks for a person').toBe('approval_required');
    const approvalId = asked.ok ? '' : (asked.error.approval?.id ?? '');
    expect(ok<{ status: string }>(await assistant.call('approvals.get', { id: approvalId }), 'polling').status).toBe('waiting');
    const before = await h.pools.admin.query(`SELECT 1 FROM contact_exports WHERE sub_account_id = $1`, [seeded.subAccountId]);
    expect(before.rowCount, 'no export or file exists until a person approves').toBe(0);

    expect(ok<{ status: string }>(await admin().call('approvals.decide', { id: approvalId, decision: 'approve' }), 'approving').status).toBe('approved');
    const approved = await within(h, assistant, 'contacts.export.start', input, 'the approved export', { cap: 20 * MIN, approvalId });
    const job = ok<{ id: string }>(approved.outcome, 'the approved export');
    const out = ok<{ count: number; fileId: string | null }>(await assistant.call('contacts.export.get', { id: job.id }), 'the export');
    note(`SCALE agent export: ${out.count} Contacts in ${Math.round(approved.ms)} ms after approval`);
    expect(out.count, 'exactly those Contacts').toBe(expected.size);
    const { url } = ok<{ url: string }>(await assistant.call('records.files.link', { fileId: out.fileId ?? '' }), 'a link');
    const response = await h.fetch(url, { method: 'GET', headers: {} });
    expect(response.status).toBe(200);
    const lines = (await response.text()).split(/\r?\n/).filter((line) => line !== '');
    const emails = new Set(lines.slice(1).map((line) => line.replace(/^"|"$/g, '')));
    expect({ missing: [...expected].filter((e) => !emails.has(e)).length, extra: [...emails].filter((e) => !expected.has(e)).length }).toEqual({ missing: 0, extra: 0 });
  }, 45 * MIN);
});
