// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { newId } from '@mados/shared';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { JUNIPER, KESTREL, OWNER, ok, rest } from './attack-account.ts';

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const why = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);

interface Money {
  amountMicros: number;
  currency: string;
}
interface Row {
  key: string;
  units: string;
  charge: Money | null;
  clientCharge: Money | null;
}
interface Summary {
  by: string;
  rows: Row[];
  total: Money | null;
}
interface Listed {
  usage: { subAccountId: string; happenedAt: string }[];
  totals: { count: number; charge: Money | null };
}

const BY = ['sub-account', 'item', 'month'] as const;
let from = '';
let to = '';

async function charge(account: string, subAccount: string, item: string, units: bigint): Promise<void> {
  const w = new Wallet(h.pools.migrator, defaultConfig());
  const accountId = h.world.account(account).id;
  const subAccountId = sub(subAccount);
  await w.openAccount({ accountId });
  await w.openSubAccount({ accountId, subAccountId });
  await w.reloadPrices();
  const opId = `op-${randomUUID()}`;
  const providerRef = `SM${randomUUID().replace(/-/g, '')}`;
  const reserved = await w.reserve({ subAccountId, opId, item, units });
  if (reserved.status === 'refused') throw new Error(`reserving ${item} in ${subAccount}: ${JSON.stringify(reserved, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
  await w.markAttempted(subAccountId, opId);
  await w.saveProviderRef(subAccountId, opId, providerRef);
  await w.settle({ subAccountId, opId, provider: 'twilio', providerRef, reservationId: reserved.reservationId, item, quantity: units, quantityOut: 0n, direction: 'outbound' });
}

const summary = async (d: Driver, input: Record<string, unknown>, what: string): Promise<Summary> => ok<Summary>(await d.call('wallet.usage.summary', { from, to, ...input }), what);
const listed = async (d: Driver, input: Record<string, unknown>, what: string): Promise<Listed> => ok<Listed>(await d.call('wallet.usage.list', { from, to, limit: 200, ...input }), what);
const sumOf = (rows: Row[]): number => rows.reduce((n, r) => n + (r.charge?.amountMicros ?? 0), 0);
const unitsOf = (rows: Row[]): number => rows.reduce((n, r) => n + Number(r.units), 0);
const day = (iso: string): string => iso.slice(0, 10);

beforeAll(async () => {
  h = await boot();
  for (const [who, amountMicros] of [
    [OWNER, 50_000_000],
    [JUNIPER, 20_000_000],
  ] as const) {
    ok(await rest(h, who).call('wallet.topups.create', { amount: { amountMicros, currency: 'USD' } }), `${who} tops up`);
  }
  for (let i = 0; i < 3; i++) await charge('Harbor', 'Acme', 'sms.out', 1n);
  for (let i = 0; i < 2; i++) await charge('Harbor', 'Birch', 'sms.out', 1n);
  await charge('Harbor', 'Birch', 'voice.out', 2n);
  await charge('Harbor', 'Birch', 'prospects.search', 1n);
  await charge('Juniper', 'Juniper', 'sms.out', 1n);
  const all = ok<Listed>(await rest(h, OWNER).call('wallet.usage.list', { limit: 200 }), "Harbor's usage");
  const days = all.usage.map((u) => day(u.happenedAt)).sort();
  from = days[0] ?? '';
  to = days.at(-1) ?? '';
  if (!from) throw new Error('no usage was charged');
  const bookkeeper = ok<{ id: string }>(await rest(h, OWNER).call('roles.create', { name: 'Bookkeeper', rights: { billing: ['view'], contacts: ['view'] } }), 'the Bookkeeper Role').id;
  ok(await rest(h, OWNER).call('users.role.set', { userId: h.world.user('Sam').id, role: { roleId: bookkeeper } }), 'Sam on Bookkeeper');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("Harbor's Owner at Account scope", () => {
  it('the rows of each grouping add up to the total, and the total is what wallet.usage.list totals for the same range', async () => {
    const owner = rest(h, OWNER);
    const list = await listed(owner, {}, "Harbor's usage list");
    expect(list.totals.charge?.amountMicros ?? 0, 'something was charged').toBeGreaterThan(0);
    for (const by of BY) {
      const s = await summary(owner, { by }, `by ${by}`);
      expect(s.total, `by ${by}: the total`).toEqual(list.totals.charge);
      expect(sumOf(s.rows), `by ${by}: the rows add up to the total`).toBe(s.total?.amountMicros);
      expect(s.rows.every((r) => r.charge !== null && r.charge.currency === 'USD'), `by ${by}: each row has our charge`).toBe(true);
    }
  });

  it('by Sub-account it names Acme (3 units) and Birch (5 units), each with what its own usage list totals, and none of Juniper', async () => {
    const owner = rest(h, OWNER);
    const s = await summary(owner, { by: 'sub-account' }, 'by Sub-account');
    expect(Object.fromEntries(s.rows.map((r) => [r.key, r.units]))).toEqual({ [sub('Acme')]: '3', [sub('Birch')]: '5' });
    for (const place of ['Acme', 'Birch']) {
      const own = await listed(owner, { subAccountId: sub(place) }, `${place}'s usage list`);
      expect(s.rows.find((r) => r.key === sub(place))?.charge, `${place}'s row`).toEqual(own.totals.charge);
      const one = await summary(owner, { by: 'item', subAccountId: sub(place) }, `${place} by kind`);
      expect(one.total, `${place} summed alone`).toEqual(own.totals.charge);
    }
  });

  it('by kind of usage it names texts (5 units), calls (2) and other (the prospect search), and by month the one month', async () => {
    const owner = rest(h, OWNER);
    const byItem = await summary(owner, { by: 'item' }, 'by kind');
    expect(Object.fromEntries(byItem.rows.map((r) => [r.key, r.units]))).toEqual({ texts: '5', calls: '2', other: '1' });
    const byMonth = await summary(owner, { by: 'month' }, 'by month');
    expect(byMonth.rows.map((r) => r.key)).toEqual([...new Set([from.slice(0, 7), to.slice(0, 7)])]);
    expect(unitsOf(byMonth.rows)).toBe(8);
  });
});

describe("a Sub-account's session", () => {
  it('sums its own usage alone and never shows our charge, over REST and MCP', async () => {
    const acmeList = await listed(rest(h, OWNER), { subAccountId: sub('Acme') }, "Acme's usage list as the Owner reads it");
    expect(acmeList.usage.length).toBe(3);
    for (const [what, d] of [
      ['REST', rest(h, OWNER, 'Acme')],
      ['MCP', h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')],
    ] as const) {
      for (const by of BY) {
        const s = await summary(d, { by }, `${what} in Acme by ${by}`);
        expect(s.total, `${what} by ${by}: no total of our charge`).toBeNull();
        expect(s.rows.map((r) => r.charge), `${what} by ${by}: no row shows our charge`).toEqual(s.rows.map(() => null));
        expect(unitsOf(s.rows), `${what} by ${by}: Acme's 3 texts alone`).toBe(3);
      }
      const bySub = await summary(d, { by: 'sub-account' }, `${what} in Acme by Sub-account`);
      expect(bySub.rows.map((r) => r.key), `${what}: only Acme`).toEqual([sub('Acme')]);
      const byItem = await summary(d, { by: 'item' }, `${what} in Acme by kind`);
      expect(byItem.rows.map((r) => r.key), `${what}: Acme's texts alone, no calls`).toEqual(['texts']);
    }
  });

  it("names Birch, or an id that names nothing, alike: not found", async () => {
    const d = rest(h, OWNER, 'Acme');
    const birch = why(await d.call('wallet.usage.summary', { from, to, by: 'item', subAccountId: sub('Birch') }));
    expect(birch).toBe(why(await d.call('wallet.usage.summary', { from, to, by: 'item', subAccountId: newId() })));
    expect(birch).toMatch(/^not_found/);
  });
});

describe('a User reaching Acme alone', () => {
  it("sums Acme's usage alone at Account scope in every grouping, while Harbor's Owner sees Birch's too", async () => {
    const sam = rest(h, 'Sam');
    const acme = (await listed(rest(h, OWNER), { subAccountId: sub('Acme') }, "Acme's usage list")).totals.charge;
    const whole = await summary(rest(h, OWNER), { by: 'sub-account' }, "the Owner's summary");
    expect(whole.rows.map((r) => r.key).sort(), 'the Owner sees Acme and Birch').toEqual([sub('Acme'), sub('Birch')].sort());
    for (const by of BY) {
      const s = await summary(sam, { by }, `Sam by ${by}`);
      expect(s.total, `Sam by ${by}: Acme's total alone`).toEqual(acme);
      expect(unitsOf(s.rows), `Sam by ${by}: Acme's 3 units alone`).toBe(3);
    }
    expect((await summary(sam, { by: 'sub-account' }, 'Sam by Sub-account')).rows.map((r) => r.key)).toEqual([sub('Acme')]);
    expect((await summary(sam, { by: 'item' }, 'Sam by kind')).rows.map((r) => r.key)).toEqual(['texts']);
  });

  it('finds Birch as an id that names nothing, also over a range too long to sum', async () => {
    const sam = rest(h, 'Sam');
    for (const range of [
      { from, to },
      { from: '2024-01-01', to: '2026-06-30' },
    ]) {
      const birch = why(await sam.call('wallet.usage.summary', { ...range, by: 'month', subAccountId: sub('Birch') }));
      expect(birch, JSON.stringify(range)).toBe(why(await sam.call('wallet.usage.summary', { ...range, by: 'month', subAccountId: newId() })));
      expect(birch, JSON.stringify(range)).toMatch(/^not_found/);
    }
  });
});

describe('the range', () => {
  const pathsOf = (outcome: Outcome): string[] => (outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path));

  it('covers 13 months at most: the last day of the 13th month is taken, the next day refused at `to`', async () => {
    const owner = rest(h, OWNER);
    for (const [start, last, first] of [
      ['2025-11-01', '2026-11-30', '2026-12-01'],
      ['2025-11-15', '2026-12-14', '2026-12-15'],
    ] as const) {
      const taken = await owner.call('wallet.usage.summary', { from: start, to: last, by: 'month' });
      expect(why(taken), `${start} to ${last}`).toBe('ok');
      if (taken.ok) expect((taken.data as Summary).rows.length, `${start} to ${last}: at most 13 months`).toBeLessThanOrEqual(13);
      const refused = await owner.call('wallet.usage.summary', { from: start, to: first, by: 'month' });
      expect(refused.ok ? 'ok' : refused.error.code, `${start} to ${first}`).toBe('invalid_input');
      expect(pathsOf(refused), `${start} to ${first}`).toEqual(['to']);
    }
  });

  it('a range ending before it starts is refused at `to`', async () => {
    const refused = await rest(h, OWNER).call('wallet.usage.summary', { from: '2026-11-10', to: '2026-11-09', by: 'item' });
    expect(refused.ok ? 'ok' : refused.error.code).toBe('invalid_input');
    expect(pathsOf(refused)).toEqual(['to']);
  });
});

describe('another Account', () => {
  it("sums only its own usage, and finds Harbor's Sub-accounts as ids that name nothing", async () => {
    const juniper = rest(h, JUNIPER);
    const own = await summary(juniper, { by: 'sub-account' }, "Juniper's summary");
    expect(own.rows.map((r) => r.key), "Juniper's own Sub-account alone").toEqual([sub('Juniper')]);
    expect(own.total, "Juniper's total is its own usage list's").toEqual((await listed(juniper, {}, "Juniper's usage list")).totals.charge);
    expect(unitsOf(own.rows)).toBe(1);
    const kestrel = await summary(rest(h, KESTREL), { by: 'item' }, "Kestrel's summary");
    expect([kestrel.rows, kestrel.total?.amountMicros ?? 0], 'Kestrel has no usage').toEqual([[], 0]);
    for (const [who, d] of [
      ['Juniper', juniper],
      ['Kestrel', rest(h, KESTREL)],
    ] as const) {
      for (const place of ['Acme', 'Birch']) {
        const theirs = why(await d.call('wallet.usage.summary', { from, to, by: 'item', subAccountId: sub(place) }));
        expect(theirs, `${who} naming ${place}`).toBe(why(await d.call('wallet.usage.summary', { from, to, by: 'item', subAccountId: newId() })));
        expect(theirs, `${who} naming ${place}`).toMatch(/^not_found/);
      }
    }
  });
});
