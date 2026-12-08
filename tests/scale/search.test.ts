// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, measure, note, ok, report, requireTestMachine, rest, seedAcme, timedCall, type Seeded } from './seed.ts';

const SIZE = { contacts: 5_000_000, companies: 20_000, linked: 440_000, valued: 1_000_000 };
const PAGE_MS = 300;
const COUNT_MS = 1_500;
const FEED_LAG_MS = 5_000;
const MIN = 60_000;

const COMMON = { field: 'lastName', op: 'contains', value: 'owal' };
const RARE = { field: 'email', op: 'contains', value: '99999@mail' };

const NEEDLE = { firstName: 'Bartholomew', lastName: 'Quackenbush', email: 'bart.quackenbush@zephyr.example', phone: '+14155550199' };
const NEEDLE_QUERIES = [
  'bartholomew quakenbush',
  'barthlomew quackenbush',
  'bartho quacken',
  'bart.quackenbush@zephyr.example',
  '(415) 555-0199',
  '415.555.0199',
  '+1 415 555 0199',
  '4155550199',
];

let h: Harness;
let seeded: Seeded;
const truth = new Map<string, Set<string>>();
let needle: string;

interface Listed {
  contacts: { id: string }[];
  count: number;
  cursor: string | null;
}
interface Hits {
  hits: { kind: string; id: string; snippet: string | null }[];
}

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  seeded = await seedAcme(h, SIZE);
  note(`SCALE seed: ${SIZE.contacts} Contacts in ${seeded.seconds} s`);
  for (const [name, column, pattern] of [
    ['common', 'last_name', 'owal'],
    ['rare', 'email', '99999@mail'],
  ] as const) {
    const { rows } = await h.pools.admin.query<{ id: string }>(
      `SELECT c.id FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id
       WHERE c.sub_account_id = $1 AND r.deleted_at IS NULL AND c.erased_at IS NULL AND strpos(lower(c.${column}), $2) > 0`,
      [seeded.subAccountId, pattern],
    );
    truth.set(name, new Set(rows.map((r) => r.id)));
    note(`SCALE contains ${name} (${pattern}): ${rows.length} Contacts`);
  }
  needle = ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', NEEDLE), 'adding the Contact the search box must find').id;
}, 60 * MIN);

beforeEach((context) => {
  note(`START ${context.task.name}`);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const sam = (): Driver => rest(h, 'Sam');
const sorted = (ids: Iterable<string>) => [...ids].sort();
const outside = (ids: readonly string[], set: ReadonlySet<string>) => ids.filter((id) => !set.has(id)).length;

async function bulkSet(filter: unknown, tag: string): Promise<string[]> {
  const job = (await timedCall<{ id: string }>(h, sam(), 'records.bulk.start', { kind: 'contact', selection: { filter }, action: { type: 'tags.add', tags: [tag] } }, 'the bulk tag action', 20 * MIN)).data;
  const until = Date.now() + 30 * MIN;
  for (;;) {
    const now = ok<{ status: string }>(await sam().call('records.bulk.get', { id: job.id }), 'the bulk job');
    if (now.status === 'finished' || now.status === 'cancelled') break;
    if (Date.now() > until) throw new Error(`the bulk tag job is still ${now.status} after 30 minutes`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const got = ok<{ results?: { recordId: string }[] }>(await sam().call('records.bulk.get', { id: job.id, results: true }), 'the bulk set');
  return (got.results ?? []).map((r) => r.recordId);
}

describe('"contains" with three or more characters among 5 million Contacts (trigrams)', { timeout: 60 * MIN }, () => {
  for (const [name, filter] of [
    ['common', COMMON],
    ['rare', RARE],
  ] as const) {
    it(`the ${name} pattern (${filter.field} contains "${filter.value}"): its first page, asked without its count, answers within 300 ms at p95 and holds only matches`, async () => {
      const set = truth.get(name) ?? new Set<string>();
      let page: string[] = [];
      const t = await measure(15, async () => {
        const r = await timedCall<Listed>(h, sam(), 'contacts.list', { filter, limit: 50, count: false }, `the ${name} page`);
        page = r.data.contacts.map((c) => c.id);
        return r.ms;
      }, 1);
      expect({ rows: page.length, outside: outside(page, set) }, 'a full page of matches').toEqual({ rows: Math.min(50, set.size), outside: 0 });
      expect(t.p95, report(`contains ${name} page without its count`, t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
    });

    it(`the ${name} pattern: its exact count answers within 1.5 s at p95, and the pages and a bulk tag set hold exactly the matches`, async () => {
      const set = truth.get(name) ?? new Set<string>();
      let count = -1;
      const t = await measure(10, async () => {
        const r = await timedCall<Listed>(h, sam(), 'contacts.list', { filter, limit: 50 }, `the ${name} count`);
        count = r.data.count;
        return r.ms;
      }, 1);
      expect(count, 'the count is exact').toBe(set.size);
      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const pageOf: Listed = (await timedCall<Listed>(h, sam(), 'contacts.list', { filter, limit: 500, ...(cursor === null ? {} : { cursor }) }, `a ${name} page`)).data;
        paged.push(...pageOf.contacts.map((c) => c.id));
        cursor = pageOf.cursor;
      } while (cursor !== null);
      expect(sorted(paged), 'the pages').toEqual(sorted(set));
      expect(sorted(await bulkSet(filter, `search-${name}`)), 'the bulk set').toEqual(sorted(set));
      expect(t.p95, report(`contains ${name} count`, t, COUNT_MS)).toBeLessThanOrEqual(COUNT_MS);
    });
  }
});

describe('the search box among 5 million Contacts (the text index)', { timeout: 20 * MIN }, () => {
  it('a partial name with a typo, the email and the phone written four ways each find the one Contact as the first hit, within 300 ms at p95', async () => {
    const missed: string[] = [];
    const t = await measure(NEEDLE_QUERIES.length * 3, async (i) => {
      const q = NEEDLE_QUERIES[(i < 0 ? -1 - i : i) % NEEDLE_QUERIES.length] ?? '';
      const r = await timedCall<Hits>(h, sam(), 'search.query', { q }, `searching '${q}'`);
      if (r.data.hits[0]?.id !== needle && !missed.includes(q)) missed.push(q);
      return r.ms;
    }, 1);
    const line = report('search box: typo, partial, email and phone', t, PAGE_MS);
    expect(missed, `queries whose first hit is not the Contact (${line})`).toEqual([]);
    expect(t.p95, line).toBeLessThanOrEqual(PAGE_MS);
  });
});

describe(`the search box's lag among 5 million Contacts: a write shows within ${FEED_LAG_MS / 1000} s`, { timeout: 20 * MIN }, () => {
  async function lag(q: string, id: string, found: boolean): Promise<number> {
    const t0 = performance.now();
    for (;;) {
      const r = await timedCall<Hits>(h, sam(), 'search.query', { q }, `searching '${q}'`);
      if (r.data.hits.some((hit) => hit.id === id) === found) return performance.now() - t0;
      if (performance.now() - t0 > 2 * FEED_LAG_MS) return Number.POSITIVE_INFINITY;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('a Contact added, renamed and deleted is found, found by its new name only, and gone, each within the lag', async () => {
    const lags: Record<string, number[]> = { added: [], renamed: [], 'old name gone': [], deleted: [] };
    for (let n = 0; n < 5; n++) {
      const word = `Zyx${Date.now().toString(36)}${n}`;
      const renamed = `Qwv${Date.now().toString(36)}${n}`;
      const made = ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName: 'Feed', lastName: word, email: `feed-${n}-${Date.now()}@feed.example` }), 'adding one');
      lags['added']?.push(await lag(word, made.id, true));
      ok(await rest(h, ADMIN).call('contacts.update', { id: made.id, lastName: renamed }), 'renaming it');
      lags['renamed']?.push(await lag(renamed, made.id, true));
      lags['old name gone']?.push(await lag(word, made.id, false));
      ok(await rest(h, ADMIN).call('contacts.delete', { id: made.id }), 'deleting it');
      lags['deleted']?.push(await lag(renamed, made.id, false));
    }
    const worst = Object.fromEntries(Object.entries(lags).map(([what, ms]) => [what, Math.round(Math.max(...ms))]));
    note(`SCALE search lag (worst of 5, ms): ${JSON.stringify(worst)}`);
    expect(Object.entries(worst).filter(([, ms]) => ms > FEED_LAG_MS).map(([what]) => what), `worst lags ${JSON.stringify(worst)} against ${FEED_LAG_MS} ms`).toEqual([]);
  });
});
