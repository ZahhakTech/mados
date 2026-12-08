// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LockOrderError, withTx, type Pool, type Tx, type Wallet } from '../src/index.ts';
import { PB1, World, makeWorld, migratorPool, owner } from './support/world.ts';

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

async function client(balances: Record<string, bigint>, batchMax = 1): Promise<{ w: Wallet; A: string; S: string }> {
  W = await makeWorld(pool, '2026-11-05T10:00:00Z');
  const w = W.wallet({ batchMax });
  await World.prices(w);
  W.declare('A1', 'S1', 'S2');
  await w.openAccount({ accountId: W.id('A1') });
  await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1') });
  await W.open(w, balances);
  return { w, A: W.id('A1'), S: W.id('S1') };
}

async function sqlState(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return typeof e === 'object' && e !== null && 'code' in e ? String(e.code) : String(e);
  }
}

describe('the database refuses what the Wallet must never do', () => {
  it('refuses a slice past its inbound limit, an unpaused Account row below zero, and negative reserved, whatever the code says', async () => {
    await client({ 'A1:wallet': 1_000_000n, 'A1/S1:slice': 0n });
    expect(await sqlState(pool.query(`update wallet.balance_row set available = -2000001, cause = 'x' where kind = 'slice'`))).toBe('23514');
    expect(await sqlState(pool.query(`update wallet.balance_row set available = -1, cause = 'x' where kind = 'account'`))).toBe('23514');
    expect(await sqlState(pool.query(`update wallet.balance_row set reserved = -1, cause = 'x' where kind = 'slice'`))).toBe('23514');
  });

  it('decides a conditional move in the database: apply_moves refuses the whole group past its limit', async () => {
    await client({ 'A1/S1:slice': 10_000n });
    const row = (await pool.query<{ id: string }>(`select id from wallet.balance_row where kind = 'slice'`)).rows[0]?.id ?? '';
    const r = await withTx(pool, (tx: Tx) =>
      tx.q<{ ok: boolean }>(`select ok from wallet.apply_moves(array[0, 0], array[$1, $1]::uuid[], array[-5000, -6000]::bigint[], array[5000, 6000]::bigint[], array[0, 0]::bigint[], array['reserve', 'reserve'], now())`, [row]),
    );
    expect(r).toEqual([{ ok: false }]);
    expect(await W.row('A1/S1:slice')).toEqual([10_000n, 0n]);
  });

  it('keeps postings, lines, usage events and the row journal append-only, and refuses a posting across ledgers', async () => {
    const { w, S } = await client({ 'A1/S1:slice': 100_000n });
    await w.charge({ subAccountId: S, opId: 'in-1', provider: 'twilio', providerRef: 'SM1', item: 'sms.in', quantity: 1n });
    for (const t of ['transfer', 'line', 'usage_event', 'row_change']) {
      expect(await sqlState(pool.query(`delete from wallet.${t}`)), t).toBe('P0001');
      expect(await sqlState(pool.query(`update wallet.${t} set ${t === 'row_change' ? 'cause' : t === 'usage_event' ? 'item' : 'kind'} = 'x'`)), t).toBe('P0001');
    }
    await w.openAccount({ accountId: W.id('A2'), agencyCurrency: 'EUR' });
    const usd = (await pool.query<{ id: string }>(`select id from wallet.ledger_account where ledger = 'USD' limit 1`)).rows[0]?.id;
    const eur = (await pool.query<{ id: string }>(`select id from wallet.ledger_account where ledger <> 'USD' and ledger <> 'PROMO' limit 1`)).rows[0]?.id;
    const cross = pool.query(
      `insert into wallet.transfer (id, op_key, ledger, kind, debit_account_id, credit_account_id, amount, created_at) values (gen_random_uuid(), 'cross', 'USD', 'x', $1, $2, 1, now())`,
      [usd, eur],
    );
    expect(await sqlState(cross)).toBe('23503');
  });
});

describe('charges for usage that already happened', () => {
  it('past the inbound limit wait as deferred charges, never refused, and a top-up applies them', async () => {
    const { w, A, S } = await client({});
    const texts = (from: number, n: number) =>
      Promise.all(Array.from({ length: n }, (_, i) => w.charge({ subAccountId: S, opId: `in-${from + i}`, provider: 'twilio', providerRef: `SM${from + i}`, item: 'sms.in', quantity: 1n })));
    expect((await texts(0, 200)).every((r) => r === 'charged')).toBe(true);
    expect(await W.row('A1/S1:slice')).toEqual([-2_000_000n, 0n]);
    expect(await texts(200, 3)).toEqual(['deferred', 'deferred', 'deferred']);
    expect(await W.row('A1/S1:slice')).toEqual([-2_000_000n, 0n]);
    const d = await pool.query<{ n: number }>(`select count(*)::int as n from wallet.deferred_charge where applied_at is null`);
    expect(d.rows[0]?.n).toBe(3);
    expect(await w.charge({ subAccountId: S, opId: 'in-200', provider: 'twilio', providerRef: 'SM200', item: 'sms.in', quantity: 1n })).toBe('replay');
    await w.topUp({ accountId: A, amount: 5_000_000n, opId: 'tu', paymentRef: 'pi_1', actor: owner });
    const left = await pool.query<{ n: number }>(`select count(*)::int as n from wallet.deferred_charge where applied_at is null`);
    expect(left.rows[0]?.n).toBe(0);
    const b = await W.balances();
    expect(b['ours:usage:sms.in @USD']).toBe(2_030_000n);
    expect((await w.balance(A)).total).toBe(5_000_000n - 2_030_000n);
    const low = await W.lowestEver();
    expect(low.belowZero.filter((x) => BigInt(x.split(' ').pop() ?? '0') < -2_000_000n)).toEqual([]);
    await W.invariants();
  });

  it('many inbound texts at once from several processes all land, each once', async () => {
    const { w, S } = await client({ 'A1/S1:slice': 500_000n }, 50);
    const w2 = W.wallet({ batchMax: 50 });
    await w2.reloadPrices();
    const all = await Promise.all(
      Array.from({ length: 300 }, (_, i) => (i % 2 ? w : w2).charge({ subAccountId: S, opId: `in-${i % 150}`, provider: 'twilio', providerRef: `SM${i % 150}`, item: 'sms.in', quantity: 1n })),
    );
    expect(all.filter((r) => r === 'charged')).toHaveLength(150);
    expect(await W.row('A1/S1:slice')).toEqual([500_000n - 1_500_000n, 0n]);
    await W.invariants();
  });
});

describe('prices', () => {
  it('follow the book in force when the usage happened', async () => {
    const { w, S } = await client({ 'A1/S1:slice': 1_000_000n });
    W.at('23:59:00');
    const r = await w.reserve({ subAccountId: S, opId: 'before', item: 'sms.out', units: 1n });
    expect(r).toMatchObject({ status: 'reserved', amount: 10_000n });
    await w.publishPrices(2, new Date('2026-11-06T00:00:00Z'), { ...PB1, 'sms.out': { price: 11_000n, cost: 8_800n, provider: 'twilio' } });
    W.at('2026-11-06T00:01:00Z');
    if (r.status !== 'reserved') throw new Error('not reserved');
    await w.settle({ subAccountId: S, opId: 'before', provider: 'twilio', providerRef: 'SMB', reservationId: r.reservationId, item: 'sms.out', quantity: 1n, happenedAt: new Date('2026-11-05T23:59:30Z') });
    expect(await w.reserve({ subAccountId: S, opId: 'after', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved', amount: 11_000n });
    expect(await w.charge({ subAccountId: S, opId: 'in-late', provider: 'twilio', providerRef: 'SMI', item: 'sms.out', quantity: 1n, happenedAt: new Date('2026-11-05T22:00:00Z') })).toBe('charged');
    const b = await W.balances();
    expect(b['ours:usage:sms.out @USD']).toBe(20_000n);
    expect(b['owed:twilio @USD']).toBe(16_000n);
    const ai = await w.reserve({ subAccountId: S, opId: 'ai', item: 'ai', units: 1n });
    if (ai.status !== 'reserved') throw new Error('not reserved');
    await w.settle({ subAccountId: S, opId: 'ai', provider: 'vertex', providerRef: null, reservationId: ai.reservationId, item: 'ai', quantity: 1n, quantityOut: 1n });
    const b2 = await W.balances();
    expect([b2['ours:usage:ai.in @USD'], b2['ours:usage:ai.out @USD']]).toEqual([1n, 2n]);
    await W.invariants();
  });
});

describe('agency prices', () => {
  it('a reservation keeps the rebilling price it was made at, and later ones use the new price', async () => {
    W = await makeWorld(pool, '2026-11-05T10:00:00Z');
    const w = W.wallet();
    await World.prices(w);
    await w.openAccount({ accountId: W.id('A1'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1'), rebillCurrency: 'USD' });
    await W.agencyPrices(w, 'A1', 'USD');
    await W.open(w, { 'A1/S1:slice': 1_000_000n, 'A1/S1:cw': 1_000_000n }, { 'A1/S1:cw': 'A1-USD' });
    const S = W.id('S1');
    const r = await w.reserve({ subAccountId: S, opId: 'before', item: 'sms.out', units: 1n });
    await W.rebill('A1', 'USD', { 'sms.out': 30_000n });
    W.at('11:00:01');
    expect(await w.reserve({ subAccountId: S, opId: 'after', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved', subAmount: 30_000n });
    if (r.status !== 'reserved') throw new Error('not reserved');
    await w.settle({ subAccountId: S, opId: 'before', provider: 'twilio', providerRef: 'SMB', reservationId: r.reservationId, item: 'sms.out', quantity: 1n });
    expect(await W.row('A1/S1:cw')).toEqual([1_000_000n - 20_000n - 30_000n, 30_000n]);
    await W.invariants();
  });
});

describe('the term rule', () => {
  async function textsOnly(): Promise<{ w: Wallet; S: string }> {
    W = await makeWorld(pool, '2026-11-05T10:00:00Z');
    const w = W.wallet();
    await World.prices(w);
    await w.openAccount({ accountId: W.id('A1'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1'), rebillCurrency: 'USD' });
    await W.rebill('A1', 'USD', { 'sms.out': 20_000n });
    for (const item of ['ai.in', 'ai.out'] as const) await w.setAgencyPrice(W.id('A1'), 'USD', item, PB1[item].price * 2n, new Date('2026-01-01T00:00:00Z'));
    await W.open(w, { 'A1/S1:slice': 1_000_000n, 'A1/S1:cw': 1_000_000n }, { 'A1/S1:cw': 'A1-USD' });
    return { w, S: W.id('S1') };
  }
  const setting = (S: string, item: string, rebill: boolean, markupBps: number | null, target: 'sub-account' | 'brand' = 'sub-account', targetId = S) =>
    pool.query(
      `insert into rebilling_settings (account_id, id, target_kind, target_id, item, rebill, markup_bps) values ($1, gen_random_uuid(), $2, $3, $4, $5, $6)
       on conflict (account_id, target_kind, target_id, item) do update set rebill = excluded.rebill, markup_bps = excluded.markup_bps`,
      [W.id('A1'), target, targetId, item, rebill, markupBps],
    );

  it('regression: a client rebilled for texts only: its AI usage is held in the Budget slice at our price, and its Sub-account Wallet is untouched', async () => {
    const { w, S } = await textsOnly();
    const r = await w.reserve({ subAccountId: S, opId: 'ai', item: 'ai', units: 1n });
    expect({ status: r.status, client: r.status === 'reserved' ? r.subAmount : null, cw: await W.row('A1/S1:cw') }).toEqual({ status: 'reserved', client: 0n, cw: [1_000_000n, 0n] });
  });

  it('a kind its own setting switched off (rebill: false) is held in the Budget slice too, the Sub-account Wallet untouched', async () => {
    const { w, S } = await textsOnly();
    await setting(S, 'ai', false, null);
    const r = await w.reserve({ subAccountId: S, opId: 'ai-off', item: 'ai', units: 1n });
    expect({ status: r.status, client: r.status === 'reserved' ? r.subAmount : null, cw: await W.row('A1/S1:cw') }).toEqual({ status: 'reserved', client: 0n, cw: [1_000_000n, 0n] });
  });

  it('a client switched off entirely, its Sub-account Wallet left open: new texts charge the client nothing', async () => {
    const { w, S } = await textsOnly();
    await setting(S, 'texts', false, null);
    const r = await w.reserve({ subAccountId: S, opId: 'text-off', item: 'sms.out', units: 1n });
    expect({ status: r.status, client: r.status === 'reserved' ? r.subAmount : null, cw: await W.row('A1/S1:cw') }).toEqual({ status: 'reserved', client: 0n, cw: [1_000_000n, 0n] });
  });

  it("a Brand's setting still rebills its clients at its markup: S1's calls at three times ours", async () => {
    const { w, S } = await textsOnly();
    const { rows } = await pool.query<{ brand_id: string }>('select brand_id::text from sub_accounts where id = $1', [S]);
    await setting(S, 'calls', true, 30_000, 'brand', rows[0]?.brand_id ?? '');
    const r = await w.reserve({ subAccountId: S, opId: 'call', item: 'voice.out', units: 1n });
    expect({ status: r.status, client: r.status === 'reserved' ? r.subAmount : null }).toEqual({ status: 'reserved', client: PB1['voice.out'].price * 3n });
  });
});

describe('price book versions', () => {
  it('regression: a version that changes one item leaves every other item unpriced, so AI and calls stop working', async () => {
    const { w, S } = await client({ 'A1/S1:slice': 1_000_000n });
    await w.publishPrices(2, new Date('2026-11-05T11:00:00Z'), { 'sms.out': { price: 11_000n, cost: 8_800n, provider: 'twilio' } });
    W.at('11:30:00');
    expect(await w.reserve({ subAccountId: S, opId: 'ai', item: 'ai', units: 1n })).toMatchObject({ status: 'reserved', amount: 18_000n });
  });
});

describe('per-slice batching', () => {
  it('a batch whose transaction fails fails each of its operations, applies none, and the next batch carries on', async () => {
    const { w, S } = await client({ 'A1/S1:slice': 1_000_000n }, 50);
    await w.estimate(S, 'sms.out', 1n);
    let failures = 2;
    w.faults.afterSliceMoves = () => (failures-- > 0 ? Promise.reject(new Error('the batch transaction failed')) : Promise.resolve());
    const first = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => w.reserve({ subAccountId: S, opId: `a-${i}`, item: 'sms.out', units: 1n })));
    expect(first.every((x) => x.status === 'rejected')).toBe(true);
    expect(await W.row('A1/S1:slice')).toEqual([1_000_000n, 0n]);
    const next = await Promise.all(Array.from({ length: 10 }, (_, i) => w.reserve({ subAccountId: S, opId: `a-${i}`, item: 'sms.out', units: 1n })));
    expect(next.every((x) => x.status === 'reserved')).toBe(true);
    expect(await W.row('A1/S1:slice')).toEqual([900_000n, 100_000n]);
    expect(w.batchStats.largest).toBeGreaterThan(1);
    await W.invariants();
  });
});

describe('the lock-order guard', () => {
  it('allows operations, the Account row, slices and Sub-account Wallets in id order, and refuses slices out of id order', async () => {
    await client({});
    const [a, s1, s2] = [W.id('A1'), W.id('S1'), W.id('S2')];
    await withTx(pool, (tx: Tx) => {
      tx.touch('operation', 'r1');
      tx.touch('operation', 'r2');
      tx.touch('account', a);
      tx.touch('slice', s1);
      tx.touch('slice', s2);
      tx.touch('slice', s1);
      tx.touch('sub_wallet', s1);
      tx.touch('sub_wallet', s2);
      return Promise.resolve();
    });
    await expect(
      withTx(pool, (tx: Tx) => {
        tx.touch('slice', s2);
        tx.touch('slice', s1);
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(LockOrderError);
    await expect(
      withTx(pool, (tx: Tx) => {
        tx.touch('account', a);
        tx.touch('operation', 'r1');
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(LockOrderError);
  });
});
