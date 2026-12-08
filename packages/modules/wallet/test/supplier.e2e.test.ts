// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPlatformJobs, type Pool, type SupplierPricing, type SupplierRate, type SupplierRates, type SupplierRead, type Wallet } from '../src/index.ts';
import { World, makeWorld, migratorPool } from './support/world.ts';

let pool: Pool;
let W: World;

beforeAll(() => {
  pool = migratorPool(4);
});
afterEach(async () => {
  await W.close();
});
afterAll(async () => {
  await pool.end();
});

const DAY = 86_400_000;
const PRICING: SupplierPricing = { marginBps: { usage: 3_000, fees: 0 }, freshForMs: 7 * DAY, everyMs: 6 * 3_600_000 };

function rate(item: string, cost: bigint, o: Partial<SupplierRate> = {}): SupplierRate {
  return {
    item,
    cost,
    margin: item.startsWith('a2p.') ? 'fees' : 'usage',
    unit: item.startsWith('voice.') ? 'minute' : item.startsWith('number.') || item.startsWith('a2p.') ? 'month' : 'segment',
    currency: 'USD',
    label: `The route ${item}`,
    scope: item.startsWith('voice.') ? 'voice:US' : 'messaging:US',
    parts: [{ amount: cost, what: 'the price list', source: 'https://pricing.example/list', at: '2026-11-29T09:00:00.000Z' }],
    ...o,
  };
}

function read(rates: SupplierRate[], o: Partial<SupplierRead> = {}): SupplierRead {
  return { provider: 'twilio', readAt: W.clock(), rates, complete: ['messaging:US', 'voice:US'], unpriced: [], failed: [], ...o };
}

async function world(start = '2026-11-29T10:00:00Z'): Promise<{ w: Wallet; S: string }> {
  W = await makeWorld(pool, start);
  const w = W.wallet();
  await World.prices(w);
  W.declare('A1', 'S1');
  await w.openAccount({ accountId: W.id('A1') });
  await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1') });
  await W.open(w, { 'A1/S1:slice': 5_000_000n });
  return { w, S: W.id('S1') };
}

describe('a hold settled by usage of another item', () => {
  it('charges the item the usage names (a call found to go to Alaska once it went), at the hold’s version, and records that item', async () => {
    const { w, S } = await world();
    await w.publishPrices(2, new Date('2026-11-01T00:00:00Z'), { 'voice.out.us.alaska': { price: 122_850n, cost: 94_500n, provider: 'twilio' } });
    const r = await w.reserve({ subAccountId: S, opId: 'call-1', item: 'voice.out', units: 5n });
    if (r.status !== 'reserved') throw new Error('not reserved');
    expect(r.amount).toBe(100_000n);
    expect(await w.settle({ subAccountId: S, opId: 'call-1', provider: 'twilio', providerRef: 'CA1', reservationId: r.reservationId, item: 'voice.out.us.alaska', quantity: 2n })).toBe('settled');
    const b = await W.balances();
    expect(b['ours:usage:voice.out.us.alaska @USD']).toBe(245_700n);
    expect(b['ours:usage:voice.out @USD']).toBeUndefined();
    expect(b['owed:twilio @USD']).toBe(189_000n);
    const used = await pool.query<{ item: string }>(`select item from wallet.usage_event where op_id = 'call-1'`);
    expect(used.rows.map((x) => x.item)).toEqual(['voice.out.us.alaska']);
    expect(await W.row('A1/S1:slice')).toEqual([5_000_000n - 245_700n, 0n]);
    await W.invariants();
  });
});

describe('publishing a provider’s rates', () => {
  it('publishes each rate at its margin over cost (usage 30% here, fees passed on at cost), rounded up, as one version in force from now, never below cost', async () => {
    const { w } = await world();
    const out = await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 14_000n), rate('a2p.brand.standard', 46_000_000n), rate('sms.out.tollfree', 13_301n)]), PRICING);
    expect(out).toMatchObject({ outcome: 'published', version: 1_000_000, published: 4, withdrawn: 0, confirmed: 4 });
    const v = w.prices.versionAt(W.clock());
    expect(v).toBe(1_000_000);
    expect(w.prices.line('sms.out', v).price).toBe(17_290n);
    expect(w.prices.line('voice.out', v).price).toBe(18_200n);
    expect(w.prices.line('a2p.brand.standard', v).price).toBe(46_000_000n);
    expect(w.prices.line('sms.out.tollfree', v).price).toBe(17_292n);
    expect(w.prices.cost('sms.out', 1n, v)).toBe(13_300n);
    expect(w.prices.line('sms.in', v).price).toBe(10_000n);
    const rows = await pool.query<{ n: number }>(`select count(*)::int as n from wallet.price_book where source = 'import' and price < cost`);
    expect(rows.rows[0]?.n).toBe(0);
  });

  it('publishes only what changed: the same read again confirms, and a new cost is a new version of that item alone', async () => {
    const { w } = await world();
    await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 14_000n)]), PRICING);
    W.at('16:00:00');
    expect(await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 14_000n)]), PRICING)).toMatchObject({ outcome: 'confirmed', version: null, published: 0, confirmed: 2 });
    W.at('22:00:00');
    expect(await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 15_000n)]), PRICING)).toMatchObject({ outcome: 'published', version: 1_000_001, published: 1 });
    const rows = await pool.query<{ version: number; item: string }>(`select version, item from wallet.price_book where source = 'import' order by version, item`);
    expect(rows.rows).toEqual([
      { version: 1_000_000, item: 'sms.out' },
      { version: 1_000_000, item: 'voice.out' },
      { version: 1_000_001, item: 'voice.out' },
    ]);
    expect(w.prices.line('voice.out', w.prices.versionAt(W.clock())).price).toBe(19_500n);
  });

  it('withdraws a route a complete read of its scope no longer prices, never one in a scope it could not read', async () => {
    const { w, S } = await world();
    await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 14_000n), rate('voice.out.us.alaska', 94_500n)]), PRICING);
    W.at('16:00:00');
    const partial = await w.publishSupplierRates(read([rate('sms.out', 13_300n)], { complete: ['messaging:US'], failed: [{ scope: 'voice:US', why: 'timed out' }] }), PRICING);
    expect(partial).toMatchObject({ outcome: 'confirmed', withdrawn: 0 });
    expect(w.holdable('voice.out.us.alaska')).toBe(true);
    W.at('22:00:00');
    const out = await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 14_000n)]), PRICING);
    expect(out).toMatchObject({ outcome: 'published', withdrawn: 1, published: 0 });
    expect(w.holdable('voice.out.us.alaska')).toBe(false);
    expect(w.holdable('voice.out')).toBe(true);
    expect(await w.reserve({ subAccountId: S, opId: 'ak', item: 'voice.out.us.alaska', units: 1n })).toMatchObject({ status: 'refused', reason: 'unpriced' });
    const withdrawn = await pool.query<{ item: string }>(`select item from wallet.price_withdrawal`);
    expect(withdrawn.rows).toEqual([{ item: 'voice.out.us.alaska' }]);
    W.at('23:00:00');
    await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out', 14_000n), rate('voice.out.us.alaska', 94_500n)]), PRICING);
    expect(w.holdable('voice.out.us.alaska')).toBe(true);
  });

  it('refuses a read with any fault whole: nothing is published, the run is kept, and our Operators are alerted', async () => {
    const { w } = await world();
    const bad = [rate('sms.out', 13_300n), rate('mms.out', 0n), rate('voice.out', 14_000n, { currency: 'EUR' }), rate('sms.out', 13_300n)];
    const out = await w.publishSupplierRates(read(bad), PRICING);
    expect(out.outcome).toBe('refused');
    expect(out.why).toContain('mms.out: costs 0');
    expect(out.why).toContain('voice.out: priced in EUR');
    expect(out.why).toContain('sms.out: priced twice');
    expect((await pool.query(`select 1 from wallet.price_book where source = 'import'`)).rowCount).toBe(0);
    expect((await pool.query(`select outcome from wallet.price_import`)).rows).toEqual([{ outcome: 'refused' }]);
    expect((await pool.query(`select kind from wallet.internal_alert`)).rows).toEqual([{ kind: 'price_import_refused' }]);
    const parts = rate('sms.out', 13_300n, { parts: [{ amount: 8_300n, what: 'base', source: 'list', at: 'now' }] });
    expect((await w.publishSupplierRates(read([parts]), PRICING)).why).toContain('its parts add up to 8300, not its cost 13300');
  });

  it('publishes nothing when a read would withdraw most of what was imported at once', async () => {
    const { w } = await world();
    const many = Array.from({ length: 12 }, (_, i) => rate(`sms.out.c${i}`, 50_000n));
    await w.publishSupplierRates(read(many), PRICING);
    W.at('16:00:00');
    const out = await w.publishSupplierRates(read(many.slice(0, 5)), PRICING);
    expect(out).toMatchObject({ outcome: 'refused', why: 'the read would withdraw 7 of 12 imported prices at once' });
    expect(w.holdable('sms.out.c11')).toBe(true);
  });

  it('publishes once when two processes import the same read at once', async () => {
    const { w } = await world();
    const w2 = W.wallet();
    const rates = [rate('sms.out', 13_300n), rate('voice.out', 14_000n)];
    const outs = await Promise.all([w.publishSupplierRates(read(rates), PRICING), w2.publishSupplierRates(read(rates), PRICING)]);
    expect(outs.map((o) => o.outcome).sort()).toEqual(['confirmed', 'published']);
    expect((await pool.query(`select distinct version from wallet.price_book where source = 'import'`)).rowCount).toBe(1);
  });
});

describe('the rate list', () => {
  it('lists each imported rate in force with its price, effective date, freshness and route; never a withdrawn or stale one', async () => {
    const { w } = await world();
    const route = { service: 'voice.out', destinationPrefixes: ['1907'], originationPrefixes: ['ALL'] };
    await w.publishSupplierRates(read([rate('sms.out', 13_300n), rate('voice.out.us.alaska', 94_500n, { route })]), PRICING);
    W.at('12:00:00');
    await w.publishSupplierRates(read([rate('sms.out', 14_000n)], { complete: ['messaging:US'] }), PRICING);
    const rates = await w.rates();
    expect(rates.map((r) => ({ item: r.item, price: r.price, from: r.validFrom.toISOString(), until: r.freshUntil?.toISOString(), route: r.detail.route ?? null }))).toEqual([
      { item: 'sms.out', price: 18_200n, from: '2026-11-29T12:00:00.000Z', until: '2026-12-06T12:00:00.000Z', route: null },
      { item: 'voice.out.us.alaska', price: 122_850n, from: '2026-11-29T10:00:00.000Z', until: '2026-12-06T10:00:00.000Z', route },
    ]);
    W.at('2026-12-06T11:00:00Z');
    expect((await w.rates()).map((r) => r.item)).toEqual(['sms.out']);
  });
});

describe('the import on the Wallet’s job pass', () => {
  it('reads each provider when its last import is older than everyMs: publishes, then waits; a read that throws publishes nothing, is kept as failed and alerts', async () => {
    const { w } = await world();
    let reads = 0;
    let fail: string | null = null;
    const source: SupplierRates = {
      provider: 'twilio',
      read: () => {
        reads++;
        if (fail !== null) return Promise.reject(new Error(fail));
        return Promise.resolve(read([rate('sms.out', 13_300n)], { failed: reads === 1 ? [] : [{ scope: 'voice:DE', why: 'timed out' }] }));
      },
    };
    const jobs = createPlatformJobs({ migrator: pool, service: () => w, now: () => W.clock().getTime(), billing: null, supplier: { rates: () => [source], pricing: PRICING } });
    await jobs.run();
    expect(reads).toBe(1);
    expect(w.holdable('sms.out')).toBe(true);
    W.at('11:00:00');
    await jobs.run();
    expect(reads).toBe(1);
    W.at('16:00:00');
    await jobs.run();
    expect(reads).toBe(2);
    expect((await pool.query(`select kind from wallet.internal_alert order by created_at`)).rows).toEqual([{ kind: 'price_import_partial' }]);
    W.at('22:00:00');
    fail = 'getaddrinfo ENOTFOUND pricing.twilio.com';
    await jobs.run();
    W.at('23:00:00');
    await jobs.run();
    expect(reads).toBe(4);
    const runs = await pool.query<{ outcome: string; why: string | null }>(`select outcome, why from wallet.price_import order by started_at`);
    expect(runs.rows.map((r) => r.outcome)).toEqual(['published', 'confirmed', 'failed', 'failed']);
    expect(runs.rows[3]?.why).toBe('getaddrinfo ENOTFOUND pricing.twilio.com');
    expect((await pool.query(`select count(*)::int as n from wallet.internal_alert where kind = 'price_import_failed'`)).rows[0]).toEqual({ n: 2 });
    expect(w.holdable('sms.out')).toBe(true);
  });
});

describe('an imported price’s freshness', () => {
  it('holds new usage only within its limit from its last confirming read; a hold made before still settles at its price', async () => {
    const { w, S } = await world();
    await w.publishSupplierRates(read([rate('sms.out', 13_300n)]), PRICING);
    W.at('2026-12-06T09:59:00Z');
    const r = await w.reserve({ subAccountId: S, opId: 'late', item: 'sms.out', units: 1n });
    expect(r).toMatchObject({ status: 'reserved', amount: 17_290n });
    W.at('2026-12-06T10:00:00Z');
    expect(w.holdable('sms.out')).toBe(false);
    expect(await w.reserve({ subAccountId: S, opId: 'stale', item: 'sms.out', units: 1n })).toMatchObject({ status: 'refused', reason: 'unpriced' });
    if (r.status !== 'reserved') throw new Error('not reserved');
    expect(await w.settle({ subAccountId: S, opId: 'late', provider: 'twilio', providerRef: 'SM1', reservationId: r.reservationId, item: 'sms.out', quantity: 1n })).toBe('settled');
    await w.publishSupplierRates(read([rate('sms.out', 13_300n)]), PRICING);
    expect(w.holdable('sms.out')).toBe(true);
    expect(await w.reserve({ subAccountId: S, opId: 'fresh', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved', amount: 17_290n });
    await W.invariants();
  });
});

describe('a version written by hand after an import', () => {
  it('never sets an imported item again, while it still sets items the import does not price', async () => {
    const { w } = await world();
    await w.publishSupplierRates(read([rate('sms.out', 13_300n)]), PRICING);
    await w.publishPrices(9, new Date('2026-11-29T11:00:00Z'), { 'sms.out': { price: 9_500n, cost: 6_000n, provider: 'twilio' }, 'email.out': { price: 600n, cost: 300n, provider: 'ses' } });
    W.at('12:00:00');
    const v = w.prices.versionAt(W.clock());
    expect(v).toBe(9);
    expect(w.prices.line('sms.out', v).price).toBe(17_290n);
    expect(w.prices.line('email.out', v).price).toBe(600n);
  });
});

describe('a call’s route', () => {
  it('is the longest destination prefix of the number called, then the caller’s own prefix, else the route for any caller', async () => {
    const { w } = await world();
    const voice = (item: string, cost: bigint, destinationPrefixes: string[], originationPrefixes = ['ALL']) =>
      rate(item, cost, { route: { service: 'voice.out', destinationPrefixes, originationPrefixes }, scope: `voice:${(/^voice\.out\.([a-z]{2})(?:\.|$)/.exec(item)?.[1] ?? 'us').toUpperCase()}` });
    await w.publishSupplierRates(
      read([
        voice('voice.out', 14_000n, ['1']),
        voice('voice.out.us.alaska', 94_500n, ['1907']),
        voice('voice.out.de', 30_000n, ['49']),
        voice('voice.out.de.mobile', 200_000n, ['4915', '4916', '4917']),
        voice('voice.out.de.mobile.o49', 80_000n, ['4915', '4916', '4917'], ['49']),
        voice('voice.out.fr.mobile.o33', 70_000n, ['336'], ['33']),
      ]),
      PRICING,
    );
    const at = W.clock();
    expect(w.prices.routeItem('voice.out', '+12025550100', '+14155550100', at)).toBe('voice.out');
    expect(w.prices.routeItem('voice.out', '+19075550100', '+14155550100', at)).toBe('voice.out.us.alaska');
    expect(w.prices.routeItem('voice.out', '+4930123456', '+14155550100', at)).toBe('voice.out.de');
    expect(w.prices.routeItem('voice.out', '+4915123456789', '+14155550100', at)).toBe('voice.out.de.mobile');
    expect(w.prices.routeItem('voice.out', '+4915123456789', '+4930999999', at)).toBe('voice.out.de.mobile.o49');
    expect(w.prices.routeItem('voice.out', '+33612345678', '+14155550100', at)).toBeNull();
    expect(w.prices.routeItem('voice.out', '+33612345678', '+33123456789', at)).toBe('voice.out.fr.mobile.o33');
    expect(w.prices.routeItem('voice.out', '+81312345678', '+14155550100', at)).toBeNull();
  });
});
