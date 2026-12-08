// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, Wallet } from '../src/index.ts';
import { testUrls } from './db.ts';
import { World, makeWorld, migratorPool, owner } from './support/world.ts';

const WORKER = fileURLToPath(new URL('./support/worker.ts', import.meta.url));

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

type Run = { code: number | null; signal: string | null; out: string; err: string; kill: () => void; done: Promise<void> };

function worker(mode: string, args: Record<string, unknown>): Run {
  const p = spawn(process.execPath, [WORKER, mode, JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const run: Run = { code: null, signal: null, out: '', err: '', kill: () => p.kill('SIGKILL'), done: Promise.resolve() };
  p.stdout.on('data', (d: Buffer) => (run.out += d.toString()));
  p.stderr.on('data', (d: Buffer) => (run.err += d.toString()));
  run.done = new Promise((resolve) =>
    p.on('exit', (code, signal) => {
      run.code = code;
      run.signal = signal;
      resolve();
    }),
  );
  return run;
}

async function smallAccount(amount: bigint): Promise<{ w: Wallet; A: string; subs: string[] }> {
  W = await makeWorld(pool, new Date().toISOString());
  const w = W.wallet();
  await World.prices(w);
  W.declare('A1', 'S1', 'S2', 'S3', 'S4', 'S5');
  const A = W.id('A1');
  await w.openAccount({ accountId: A });
  const subs = ['S1', 'S2', 'S3', 'S4', 'S5'].map((s) => W.id(s));
  for (const s of subs) await w.openSubAccount({ accountId: A, subAccountId: s });
  await w.topUp({ accountId: A, amount, opId: 'tu-load', paymentRef: 'pi_load', actor: owner });
  return { w, A, subs };
}

async function clean(): Promise<void> {
  const low = await W.lowestEver();
  expect(low.belowZero, 'no Wallet row ever went below zero').toEqual([]);
  expect(low.reservedBelowZero).toBe(0);
  expect(low.lostUpdates).toBe(0);
  await W.invariants();
}

describe('several app processes on one small Account', () => {
  it('drain it with jobs and refunds running, never overspend, and never deadlock', async () => {
    const { A, subs } = await smallAccount(3_000_000n);
    const deadlocks = await W.deadlocks();
    const url = testUrls().migrator;
    const runs = [1, 2, 3].map((seed) => worker('spend', { url, subs, ops: 500, lanes: 10, seed }));
    runs.push(worker('jobs', { url, accountId: A, subs, ms: 2500, operator: true }));
    await Promise.all(runs.map((r) => r.done));
    for (const r of runs) {
      expect(r.code, r.err).toBe(0);
      const stats = JSON.parse(r.out) as { errors: number; firstError: string };
      expect(stats.errors, stats.firstError).toBe(0);
    }
    const spent = runs.slice(0, 3).map((r) => JSON.parse(r.out) as { reserved: number; refused: number });
    expect(spent.reduce((t, s) => t + s.refused, 0), 'the Wallet ran dry, so the limit was reached').toBeGreaterThan(0);
    expect(await W.deadlocks()).toBe(deadlocks);
    await clean();
    const b = await W.wallets[0]?.balance(A);
    expect(b?.total).toBeGreaterThanOrEqual(0n);
  });

  it('a spender killed mid-run with SIGKILL leaves nothing half applied, and its open reservations stay counted', async () => {
    const { subs } = await smallAccount(2_000_000n);
    const url = testUrls().migrator;
    const runs = [11, 12, 13].map((seed) => worker('spend', { url, subs, ops: 800, lanes: 10, seed }));
    await new Promise((r) => setTimeout(r, 700));
    runs[1]?.kill();
    await Promise.all(runs.map((r) => r.done));
    expect(runs[1]?.signal).toBe('SIGKILL');
    for (const r of [runs[0], runs[2]]) expect(r?.code, r?.err).toBe(0);
    await clean();
  });

  it('regression: a database connection killed inside a Wallet transaction crashes the whole app process', async () => {
    W = await makeWorld(pool, new Date().toISOString());
    const w = W.wallet();
    await World.prices(w);
    W.declare('A1', 'S1');
    await w.openAccount({ accountId: W.id('A1') });
    await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1') });
    await W.open(w, { 'A1/S1:slice': 1_000_000n });
    const r = worker('kill-own-connection', { url: testUrls().migrator, admin: testUrls().admin, sub: W.id('S1') });
    await r.done;
    expect(r.code, r.err.split('\n').slice(0, 3).join('\n')).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ threw: true, again: 'reserved' });
  });
});

describe('Example 9 contention traces', () => {
  async function busy(slice: bigint, accountRow: bigint, idle: bigint): Promise<{ w1: Wallet; w2: Wallet; S042: string; S017: string; A9: string }> {
    W = await makeWorld(pool, '2026-11-05T10:00:00Z');
    const w1 = W.wallet();
    await World.prices(w1);
    W.declare('A9', 'S017', 'S042', 'S251');
    const A9 = W.id('A9');
    await w1.openAccount({ accountId: A9, agencyCurrency: 'USD' });
    for (const s of ['S017', 'S042', 'S251']) await w1.openSubAccount({ accountId: A9, subAccountId: W.id(s), rebillCurrency: 'USD', ...(s === 'S017' ? { refillChunk: 10_000_000n } : {}) });
    await W.agencyPrices(w1, 'A9', 'USD');
    await W.open(
      w1,
      { 'A9:wallet': accountRow, 'A9/S042:slice': slice, 'A9/S017:slice': 1_000_000n, 'A9/S251:slice': idle, 'A9/S042:cw': 20_000_000n, 'A9/S017:cw': 1_000_000_000n, 'A9/S251:cw': 20_000_000n },
      { 'A9/S042:cw': 'A9-USD', 'A9/S017:cw': 'A9-USD', 'A9/S251:cw': 'A9-USD' },
      { 'A9/S251:slice': '09:25:00', 'A9/S042:slice': '09:59:00', 'A9/S017:slice': '10:33:00' },
    );
    const w2 = W.wallet();
    await w2.reloadPrices();
    return { w1, w2, S042: W.id('S042'), S017: W.id('S017'), A9 };
  }

  it('Trace 1, the last dollar: two workers reserve the last 15_000 at once and only one gets it', async () => {
    const { w1, w2, S042 } = await busy(15_000n, 0n, 0n);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    w1.faults.afterSliceMoves = async () => {
      w1.faults = {};
      await held;
    };
    const a = w1.reserve({ subAccountId: S042, opId: 'w1', item: 'sms.out', units: 1n });
    await new Promise((r) => setTimeout(r, 100));
    const b = w2.reserve({ subAccountId: S042, opId: 'w2', item: 'sms.out', units: 1n });
    await new Promise((r) => setTimeout(r, 100));
    release();
    const res = await Promise.all([a, b]);
    expect(res.map((x) => x.status)).toEqual(['reserved', 'refused']);
    expect(await W.row('A9/S042:slice')).toEqual([5_000n, 10_000n]);
    await clean();
  });

  it('Trace 2: a refill waits for a reservation holding the slice, and other clients are not delayed by the refill', async () => {
    const { w1, w2, S017, S042, A9 } = await busy(1_000_000n, 50_000_000n, 1_000_000n);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    w1.faults.afterSliceMoves = async (sub) => {
      if (sub !== S017) return;
      w1.faults = {};
      await held;
    };
    const w3 = W.wallet();
    await w3.reloadPrices();
    const batch = w1.reserve({ subAccountId: S017, opId: 'w3', item: 'sms.out', units: 1n });
    await new Promise((r) => setTimeout(r, 100));
    let refilled = false;
    const refill = w2.refill(A9, S017, null).then((x) => {
      refilled = true;
      return x;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(await w3.reserve({ subAccountId: S042, opId: 'other', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved' });
    expect(refilled).toBe(false);
    release();
    expect((await refill).moved).toBe(10_000_000n);
    expect((await batch).status).toBe('reserved');
    await clean();
  });

  it('Trace 3: a take-back and another refill want the Account row at once; both finish, no deadlock', async () => {
    const { w1, w2, S017, S042, A9 } = await busy(0n, 0n, 12_000_000n);
    const deadlocks = await W.deadlocks();
    W.at('10:33:20');
    await Promise.all([w1.refill(A9, S017, 10_000_000n), w2.refill(A9, S042, 10_000n)]);
    expect(await W.row('A9/S017:slice')).toEqual([11_000_000n, 0n]);
    expect(await W.row('A9/S042:slice')).toEqual([2_000_000n, 0n]);
    expect(await W.row('A9/S251:slice')).toEqual([0n, 0n]);
    expect(await W.row('A9:wallet')).toEqual([0n, 0n]);
    expect(await W.deadlocks()).toBe(deadlocks);
    await clean();
  });
});

describe('a reservation never locks the Account row', () => {
  it('reservations, settlements and charges on every slice go through while another transaction holds the Account row', async () => {
    const { w } = await smallAccount(5_000_000n);
    for (const s of ['S1', 'S2', 'S3', 'S4', 'S5']) await W.open(w, { [`A1/${s}:slice`]: 100_000n });
    const subs = ['S1', 'S2', 'S3', 'S4', 'S5'].map((s) => W.id(s));
    const holder = new pg.Client({ connectionString: testUrls().migrator });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query(`select 1 from wallet.balance_row where kind = 'account' for update`);
      const w2 = W.wallet({ batchMax: 1 });
      await w2.reloadPrices();
      const done = await Promise.race([
        Promise.all(
          subs.map(async (s, i) => {
            const r = await w2.reserve({ subAccountId: s, opId: `r-${i}`, item: 'sms.out', units: 1n });
            if (r.status !== 'reserved') throw new Error('not reserved');
            await w2.settle({ subAccountId: s, opId: `r-${i}`, provider: 'twilio', providerRef: `SMR${i}`, reservationId: r.reservationId, item: 'sms.out', quantity: 1n });
            await w2.charge({ subAccountId: s, opId: `in-${i}`, provider: 'twilio', providerRef: `SMI${i}`, item: 'sms.in', quantity: 1n });
            await w2.hourClose(s);
          }),
        ).then(() => 'done'),
        new Promise((r) => setTimeout(() => r('blocked'), 3000)),
      ]);
      expect(done).toBe('done');
    } finally {
      await holder.query('rollback');
      await holder.end();
    }
    await W.invariants();
  });
});
