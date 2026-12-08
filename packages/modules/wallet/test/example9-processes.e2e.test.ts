// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../src/index.ts';
import { testUrls } from './db.ts';
import { World, makeWorld, migratorPool } from './support/world.ts';

const WORKER = fileURLToPath(new URL('./support/agency-worker.ts', import.meta.url));

let pool: Pool;
let W: World;

beforeAll(() => {
  pool = migratorPool(4);
});
afterAll(async () => {
  await W.close();
  await pool.end();
});

type Stats = { reserved: number; refused: number; refusals: Record<string, number>; settled: number; batches: number; units: number; errors: number; firstError: string; ms: number };
type Run = { code: number | null; out: string; err: string; done: Promise<void>; stop: () => void };

function worker(mode: string, args: Record<string, unknown>): Run {
  const p = spawn(process.execPath, [WORKER, mode, JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const run: Run = { code: null, out: '', err: '', done: Promise.resolve(), stop: () => p.kill('SIGTERM') };
  p.stdout.on('data', (d: Buffer) => (run.out += d.toString()));
  p.stderr.on('data', (d: Buffer) => (run.err += d.toString()));
  run.done = new Promise((resolve) => p.on('exit', (code) => ((run.code = code), resolve())));
  return run;
}

const stats = (r: Run): Stats => {
  expect(r.code, r.err.split('\n').slice(0, 5).join('\n')).toBe(0);
  return JSON.parse(r.out) as Stats;
};

const name = (n: number): string => `S${String(n).padStart(3, '0')}`;

describe('Example 9 across processes: 300 clients and one very busy client', () => {
  it('holds the hard limit, fails no operation on a deadlock, and keeps every reservation within its limit', async () => {
    const now = new Date();
    W = await makeWorld(pool, now.toISOString());
    const setup = W.wallet({ batchMax: 200 });
    await World.prices(setup);
    const all = Array.from({ length: 300 }, (_, i) => name(i + 1));
    W.declare('A9', ...all);
    const A9 = W.id('A9');
    const normal = all.slice(0, 250).filter((s) => s !== 'S017');
    const idle = all.slice(250);
    await setup.openAccount({ accountId: A9, agencyCurrency: 'USD' });
    for (const s of all) await setup.openSubAccount({ accountId: A9, subAccountId: W.id(s), rebillCurrency: 'USD' });
    await W.agencyPrices(setup, 'A9', 'USD', { 'sms.out': 20_000n, 'voice.out': 40_000n, 'ai.in': 1_000n, 'ai.out': 4_000n });
    await W.open(setup, { 'A9:wallet': 200_000_000n });
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    for (const s of all) {
      await W.open(setup, { [`A9/${s}:slice`]: 1_000_000n, [`A9/${s}:cw`]: s === 'S017' ? 1_000_000_000n : 20_000_000n }, { [`A9/${s}:cw`]: 'A9-USD' }, { [`A9/${s}:slice`]: idle.includes(s) ? hourAgo : now.toISOString() });
    }
    const funded = 500_000_000n;
    expect((await setup.balance(A9)).total).toBe(funded);
    const deadlocksBefore = await W.deadlocks();

    const url = testUrls().migrator;
    const jobs = worker('jobs', { url, accountId: A9 });
    const busy = worker('busy', { url, sub: W.id('S017'), units: 1000 });
    const thirds = [0, 1, 2].map((k) => normal.filter((_, i) => i % 3 === k).map((s) => W.id(s)));
    const normals = thirds.map((subs) => worker('normal', { url, subs, lanes: 8 }));
    await Promise.all([busy.done, ...normals.map((r) => r.done)]);
    jobs.stop();
    await jobs.done;

    const b = stats(busy);
    const n = normals.map(stats);
    const j = stats(jobs);
    const deadlocks = (await W.deadlocks()) - deadlocksBefore;
    const after = await setup.balance(A9);
    const account = await W.row('A9:wallet');
    console.log(JSON.stringify({ busy: b, normal: n.map((x) => ({ reserved: x.reserved, refused: x.refused, errors: x.errors, ms: x.ms })), jobs: j, deadlocks, after: { ...after, total: String(after.total), accountRow: String(after.accountRow), slicesAvailable: String(after.slicesAvailable), reserved: String(after.reserved) } }));

    for (const x of [b, ...n, j]) expect(x.errors, x.firstError).toBe(0);
    for (const x of n) expect(x.refusals).toEqual({});
    expect(n.reduce((t, x) => t + x.reserved, 0)).toBe(249 * 51);
    for (const s of normal) expect(await W.row(`A9/${s}:slice`), s).toEqual([400_000n, 0n]);
    expect(b.refusals).toEqual({ wallet_empty: 1 });
    expect(b.units).toBeGreaterThan(0);
    const normalSpend = 249n * (30n * 10_000n + 10n * 20_000n + 20n * (6n * 500n + 2_000n));
    expect(after.reserved).toBe(0n);
    expect(after.total, 'the Account holds what it was funded with less what was spent').toBe(funded - normalSpend - BigInt(b.units) * 10_000n);
    expect(after.total).toBeGreaterThanOrEqual(0n);
    expect(account[0]).toBeLessThan(10_000_000n);
    for (const s of idle) expect((await W.row(`A9/${s}:slice`))[0], `${s} idle slice not taken back`).toBe(0n);

    await setup.hourCloseAll(A9);
    const low = await W.lowestEver();
    expect(low.belowZero, 'no Wallet row ever went below zero').toEqual([]);
    expect(low.reservedBelowZero).toBe(0);
    expect(low.lostUpdates).toBe(0);
    await W.invariants();
  });
});
