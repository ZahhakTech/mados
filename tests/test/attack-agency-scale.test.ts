// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { code, ok, rest, said, JUNIPER, OWNER } from './attack-account.ts';
import { bootedAt as bootTime, lanes, settled } from '../scale/seed.ts';

const N = Number(process.env['SCALE_SUB_ACCOUNTS'] ?? '1000');
const SAMPLES = 200;
const WARMUP = 20;
const BUDGET_P95_MS = 300;

let h: Harness;
let bootedAt = '';
const ids: string[] = [];
const label = (i: number) => `Scale ${String(i).padStart(4, '0')}`;

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? Number.NaN;
}

async function timed(what: string, call: (k: number) => Promise<{ ok: boolean }>): Promise<{ p50: number; p95: number }> {
  await settled(h, bootedAt, what);
  for (let k = 0; k < WARMUP; k++) await call(SAMPLES + k);
  const ms: number[] = [];
  for (let k = 0; k < SAMPLES; k++) {
    const t = performance.now();
    const out = await call(k);
    ms.push(performance.now() - t);
    expect(out.ok, `${what} #${k}: ${said(out as never)}`).toBe(true);
  }
  ms.sort((a, b) => a - b);
  const r = { p50: Math.round(percentile(ms, 50)), p95: Math.round(percentile(ms, 95)) };
  console.log(`speed ${what}: p50 ${r.p50} ms, p95 ${r.p95} ms over ${SAMPLES} calls with ${N} Sub-accounts`);
  return r;
}

const inSub = (who: string, i: number): Driver => rest(h, who, label(i));
const pick = (k: number) => (k * 7919) % N;

beforeAll(async () => {
  h = await boot();
  bootedAt = await bootTime(h);
  const harbor = h.world.account('Harbor');
  const started = performance.now();
  await lanes(N, 16, async (i) => {
    const made = ok<{ id: string; brandId: string }>(await rest(h, OWNER).call('clients.create', { name: label(i), timeZone: 'Europe/London' }), `creating ${label(i)}`);
    ids[i] = made.id;
    h.world.subAccounts.push({ id: made.id, name: label(i), accountId: harbor.id, brandId: made.brandId });
  });
  await lanes(N, 16, async (i) => {
    ok(await inSub(OWNER, i).call('contacts.create', { firstName: `Contact of ${label(i)}` }), `a Contact in ${label(i)}`);
  });
  console.log(`setup: ${N} Sub-accounts and ${N} Contacts in ${Math.round((performance.now() - started) / 1000)} s`);
}, 1_800_000);

afterAll(async () => {
  await h?.close();
});

describe(`an agency with ${N} Sub-accounts`, () => {
  it('switches into any Sub-account and opens its Contacts within the budget', async () => {
    const r = await timed('contacts.list in any Sub-account', (k) => inSub(OWNER, pick(k)).call('contacts.list', { limit: 50 }));
    const listed = ok<{ count: number }>(await rest(h, OWNER).call('clients.list', { limit: 1 }), 'counting clients');
    expect(listed.count).toBeGreaterThanOrEqual(N);
    expect(r.p95).toBeLessThan(BUDGET_P95_MS);
  });

  it("regression: the Owner's client list takes longer with every Sub-account, past the budget at 1,000 even for a search that finds one", async () => {
    const results = [
      await timed('clients.list, first page', () => rest(h, OWNER).call('clients.list', { limit: 50 })),
      await timed('clients.list, a name search', (k) => rest(h, OWNER).call('clients.list', { q: label(pick(k)), limit: 50 })),
    ];
    for (const r of results) expect(r.p95).toBeLessThan(BUDGET_P95_MS);
  });

  it('a User reaching 500 of them lists and opens them within the budget', async () => {
    const lee = h.world.user('Lee').id;
    const half = ids.slice(0, Math.ceil(N / 2));
    ok(await rest(h, OWNER).call('users.reach.set', { userId: lee, reach: { subAccountIds: half } }), 'Lee reaches half');
    const listed = ok<{ count: number }>(await rest(h, 'Lee').call('clients.list', { limit: 1 }), 'Lee counting clients');
    expect(listed.count).toBe(half.length);
    const r = [
      await timed('clients.list for a User reaching half', () => rest(h, 'Lee').call('clients.list', { limit: 50 })),
      await timed('contacts.list for a User reaching half', (k) => inSub('Lee', pick(k) % half.length).call('contacts.list', { limit: 50 })),
    ];
    for (const x of r) expect(x.p95).toBeLessThan(BUDGET_P95_MS);
  });

  it('each Sub-account sees only its own Contact', async () => {
    for (let k = 0; k < 100; k++) {
      const i = pick(k);
      const page = ok<{ count: number; contacts: { firstName: string }[] }>(await inSub(OWNER, i).call('contacts.list', { limit: 500 }), `listing ${label(i)}`);
      expect(page.contacts.map((c) => c.firstName), label(i)).toEqual([`Contact of ${label(i)}`]);
      expect(page.count).toBe(1);
    }
  });

  it('a User reaching one sees one, and is refused in the other 999', async () => {
    const lee = h.world.user('Lee').id;
    const mine = pick(1);
    ok(await rest(h, OWNER).call('users.reach.set', { userId: lee, reach: { subAccountIds: [ids[mine] ?? ''] } }), 'Lee reaches one');
    const listed = ok<{ count: number; clients: { id: string }[] }>(await rest(h, 'Lee').call('clients.list', { limit: 50 }), 'Lee listing clients');
    expect(listed.clients.map((c) => c.id)).toEqual([ids[mine]]);
    ok(await inSub('Lee', mine).call('contacts.list', { limit: 1 }), 'Lee in his one Sub-account');
    for (let k = 2; k < 102; k++) {
      const i = pick(k);
      if (i === mine) continue;
      expect(['not_found', 'forbidden'], `Lee in ${label(i)}`).toContain(code(await inSub('Lee', i).call('contacts.list', { limit: 1 })));
    }
  });

  it("another Sub-account's staff and another Account see none of them", async () => {
    for (let k = 0; k < 100; k++) {
      const i = pick(k);
      expect(['not_found', 'forbidden'], `Acme's Admin in ${label(i)}`).toContain(code(await inSub('Acme Admin', i).call('contacts.list', { limit: 1 })));
      expect(['not_found', 'forbidden'], `Juniper's Owner in ${label(i)}`).toContain(code(await inSub(JUNIPER, i).call('contacts.list', { limit: 1 })));
    }
    const theirs = ok<{ clients: { id: string }[]; count: number }>(await rest(h, JUNIPER).call('clients.list', { limit: 100 }), "Juniper's clients");
    const harborIds = new Set(ids);
    expect(theirs.clients.filter((c) => harborIds.has(c.id))).toEqual([]);
    expect(theirs.count).toBeLessThan(10);
  });
});
