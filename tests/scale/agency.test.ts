// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { bootedAt, lanes, measure, note, ok, report, requireTestMachine, rest, settled, timedCall } from './seed.ts';

const N = 1_000;
const PAGE_MS = 300;
const MIN = 60_000;
const OWNER = 'Owner of Harbor';

let h: Harness;
let since = '';
const ids: string[] = [];
const label = (i: number) => `Scale ${String(i).padStart(4, '0')}`;
const pick = (k: number) => (k * 7919) % N;

interface Home {
  clients: { subAccountId: string; name: string; needsAttention: number; figures: Figures }[];
  totals: Figures;
}
interface Figures {
  newContacts: number;
  bookedAppointments: number;
  wonRevenue: { amountMicros: number; currency: string }[];
}

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  since = await bootedAt(h);
  const harbor = h.world.account('Harbor');
  const started = performance.now();
  await lanes(N, 16, async (i) => {
    const made = ok<{ id: string; brandId: string }>(await rest(h, OWNER, null).call('clients.create', { name: label(i), timeZone: 'Europe/London' }), `creating ${label(i)}`);
    ids[i] = made.id;
    h.world.subAccounts.push({ id: made.id, name: label(i), accountId: harbor.id, brandId: made.brandId });
  });
  await lanes(N, 16, async (i) => {
    ok(await rest(h, OWNER, label(i)).call('contacts.create', { firstName: `Contact of ${label(i)}` }), `a Contact in ${label(i)}`);
  });
  note(`SCALE seed: ${N} Sub-accounts and ${N} Contacts in ${Math.round((performance.now() - started) / 1000)} s`);
}, 60 * MIN);

beforeEach(async (context) => {
  note(`START ${context.task.name}`);
  await settled(h, since, context.task.name);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const owner = () => rest(h, OWNER, null);

describe('An Account with 1,000 Sub-accounts', { timeout: 20 * MIN }, () => {
  it('account.client.list.ac6: the client list\'s first page answers within 300 ms at p95', async () => {
    const listed = ok<{ count: number }>(await owner().call('clients.list', { limit: 1 }), 'counting the clients');
    expect(listed.count, 'every Sub-account is counted').toBeGreaterThanOrEqual(N);
    const t = await measure(50, async () => (await timedCall(h, owner(), 'clients.list', { limit: 50 }, 'the first page of the client list')).ms, 10);
    expect(t.p95, report('clients.list first page', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it('account.client.list.ac6: a search by name finds the one Sub-account within 300 ms at p95', async () => {
    const misses: string[] = [];
    const t = await measure(
      50,
      async (k) => {
        const i = pick(Math.abs(k));
        const { ms, data } = await timedCall<{ clients: { id: string }[] }>(h, owner(), 'clients.list', { q: label(i), limit: 50 }, `searching for ${label(i)}`);
        if (data.clients.map((c) => c.id).join() !== ids[i]) misses.push(`${label(i)}: ${data.clients.length} found`);
        return ms;
      },
      10,
    );
    expect(misses, 'each search finds exactly its Sub-account').toEqual([]);
    expect(t.p95, report('clients.list name search', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it("regression: account.home.ac6: the Account's home page answers within 300 ms at p95 with 1,000 Sub-accounts", async () => {
    const t = await measure(30, async () => (await timedCall(h, owner(), 'account.home.get', {}, "the Account's home page")).ms, 5);
    expect(t.p95, report('account.home.get', t, PAGE_MS)).toBeLessThanOrEqual(PAGE_MS);
  });

  it("account.home.ac6: no Sub-account is missing from the home page's clients or its totals", async () => {
    const home = ok<Home>(await owner().call('account.home.get', {}), "opening the Account's home page");
    const shown = new Map(home.clients.map((c) => [c.subAccountId, c]));
    const missing = ids.filter((id) => !shown.has(id));
    expect(missing.length, `Sub-accounts missing from the home page (first: ${missing.slice(0, 3).join(', ')})`).toBe(0);
    const wrong = ids.filter((id) => shown.get(id)?.figures.newContacts !== 1);
    expect(wrong.length, `Sub-accounts whose figures do not show their one new Contact (first: ${wrong.slice(0, 3).join(', ')})`).toBe(0);
    const sum = home.clients.reduce((n, c) => n + c.figures.newContacts, 0);
    expect(home.totals.newContacts, "the totals are the sum of the clients' own figures").toBe(sum);
    expect(home.totals.newContacts, 'and count every new Contact of the 1,000').toBeGreaterThanOrEqual(N);
  });
});
