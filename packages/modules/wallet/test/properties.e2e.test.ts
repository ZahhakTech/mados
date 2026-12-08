// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Wallet, defaultConfig, formatMinor, roundDownToMinor, type Pool } from '../src/index.ts';
import { PB1, World, makeWorld, migratorPool, owner } from './support/world.ts';

let pool: Pool;
beforeAll(() => {
  pool = migratorPool(4);
});
afterAll(async () => {
  await pool.end();
});

const seed = process.env['E2E_SEED'] ? Number(process.env['E2E_SEED']) : undefined;
const RUNS = Number(process.env['E2E_RUNS'] ?? '12');

type Item = 'sms.out' | 'voice.out';
const PRICE: Record<Item, bigint> = { 'sms.out': PB1['sms.out'].price, 'voice.out': PB1['voice.out'].price };

type Cmd =
  | { k: 'topup'; cents: number }
  | { k: 'reserve'; sub: number; item: Item; units: number; attempt: boolean }
  | { k: 'batch'; sub: number; units: number }
  | { k: 'settle'; pick: number; used: number }
  | { k: 'extend'; pick: number }
  | { k: 'replayReserve'; pick: number }
  | { k: 'replaySettle'; pick: number }
  | { k: 'sweep' }
  | { k: 'close' }
  | { k: 'advance'; minutes: number };

const sub = fc.integer({ min: 0, max: 2 });
const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ k: fc.constant('topup' as const), cents: fc.integer({ min: 1, max: 400 }) }) },
  { weight: 6, arbitrary: fc.record({ k: fc.constant('reserve' as const), sub, item: fc.constantFrom<Item>('sms.out', 'voice.out'), units: fc.integer({ min: 1, max: 6 }), attempt: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('batch' as const), sub, units: fc.integer({ min: 1, max: 40 }) }) },
  { weight: 6, arbitrary: fc.record({ k: fc.constant('settle' as const), pick: fc.nat(), used: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('extend' as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('replayReserve' as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('replaySettle' as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('sweep' as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('close' as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('advance' as const), minutes: fc.integer({ min: 1, max: 40 }) }) },
);

type Open = { sub: string; opId: string; id: string; item: Item; units: bigint; batch: boolean; attempted: boolean; blocks: number };
type Settled = { sub: string; opId: string; id: string; item: Item; quantity: bigint; ref: string };

async function run(cmds: Cmd[]): Promise<void> {
  const W = await makeWorld(pool, '2026-11-05T09:00:00Z');
  try {
    const w: Wallet = W.wallet({ refill: defaultConfig().refill, idleMs: 500, batchMax: 1 });
    await World.prices(w);
    W.declare('A1', 'S1', 'S2', 'S3');
    const A = W.id('A1');
    const subs = [W.id('S1'), W.id('S2'), W.id('S3')];
    await w.openAccount({ accountId: A, agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: A, subAccountId: subs[0] ?? '', rebillCurrency: 'USD' });
    await w.openSubAccount({ accountId: A, subAccountId: subs[1] ?? '', rebillCurrency: 'USD' });
    await w.openSubAccount({ accountId: A, subAccountId: subs[2] ?? '' });
    await W.agencyPrices(w, 'A1', 'USD');
    await W.open(w, { 'A1/S1:cw': 3_000_000n, 'A1/S2:cw': 1_000_000n }, { 'A1/S1:cw': 'A1-USD', 'A1/S2:cw': 'A1-USD' });
    const cwCode: (string | null)[] = ['A1/S1:cw', 'A1/S2:cw', null];

    let funded = 0n;
    let spent = 0n;
    let clock = new Date('2026-11-05T09:00:00Z').getTime();
    let n = 0;
    const open: Open[] = [];
    const settled: Settled[] = [];
    const log: string[] = [];

    for (const c of cmds) {
      clock += 1_000;
      W.at(new Date(clock).toISOString());
      const before = await w.balance(A);
      log.push(JSON.stringify(c));
      const where = () => `after ${log.length} steps:\n${log.join('\n')}`;
      switch (c.k) {
        case 'topup': {
          const amount = BigInt(c.cents) * 10_000n;
          if (await w.topUp({ accountId: A, amount, opId: `tu-${n++}`, paymentRef: `pi_${n}`, actor: owner })) funded += amount;
          break;
        }
        case 'reserve':
        case 'batch': {
          const s = subs[c.sub] ?? '';
          const item: Item = c.k === 'batch' ? 'sms.out' : c.item;
          const units = BigInt(c.units);
          const opId = `${c.k}-${n++}`;
          const r = c.k === 'batch' ? await w.reserveBatch({ subAccountId: s, opId, item, units }) : await w.reserve({ subAccountId: s, opId, item, units });
          if (r.status === 'refused') {
            const cw = cwCode[c.sub];
            if (r.reason === 'wallet_empty') {
              expect(before.accountRow + before.slicesAvailable, `refused ${opId} with money there, ${where()}`).toBeLessThan(PRICE[item] * units);
            } else if (r.reason === 'client_wallet_empty' && cw) {
              const [avail] = await W.row(cw);
              expect(avail, `client Wallet refused ${opId} though it covers it, ${where()}`).toBeLessThan(PRICE[item] * 2n * (c.k === 'batch' ? 1n : units));
            } else {
              throw new Error(`unexpected refusal ${r.reason} for ${opId}, ${where()}`);
            }
            break;
          }
          expect(r.status, where()).toBe('reserved');
          if (c.k === 'batch') expect(r.units <= units && r.units > 0n, `batch of ${r.units} for ${units}, ${where()}`).toBe(true);
          else expect(r.units, where()).toBe(units);
          const attempted = c.k === 'batch' || c.attempt;
          if (c.k === 'reserve' && attempted) await w.markAttempted(s, opId);
          if (c.k === 'batch') for (let m = 1; m <= Number(r.units); m++) expect(await w.markAttempted(s, Wallet.memberOpId(opId, m)), where()).toBe(true);
          open.push({ sub: s, opId, id: r.reservationId, item, units: r.units, batch: c.k === 'batch', attempted, blocks: 1 });
          break;
        }
        case 'settle': {
          const pickable = open.filter((o) => o.attempted);
          const o = pickable[c.pick % Math.max(1, pickable.length)];
          if (!o) break;
          const units = o.units * BigInt(o.blocks);
          if (o.batch) {
            for (let m = 1n; m <= o.units; m++) {
              const quantity = BigInt((c.used + Number(m)) % 2);
              const res = await w.settle({ subAccountId: o.sub, opId: Wallet.memberOpId(o.opId, Number(m)), provider: 'twilio', providerRef: `SM${o.opId}-${m}`, reservationId: o.id, item: o.item, quantity });
              expect(['settled', 'released'], where()).toContain(res);
              spent += quantity * PRICE[o.item];
              settled.push({ sub: o.sub, opId: Wallet.memberOpId(o.opId, Number(m)), id: o.id, item: o.item, quantity, ref: `SM${o.opId}-${m}` });
            }
          } else {
            const quantity = BigInt(c.used) % (units + 1n);
            const res = await w.settle({ subAccountId: o.sub, opId: o.opId, provider: 'twilio', providerRef: `P${o.opId}`, reservationId: o.id, item: o.item, quantity });
            expect(['settled', 'released'], where()).toContain(res);
            spent += quantity * PRICE[o.item];
            settled.push({ sub: o.sub, opId: o.opId, id: o.id, item: o.item, quantity, ref: `P${o.opId}` });
          }
          open.splice(open.indexOf(o), 1);
          break;
        }
        case 'extend': {
          const calls = open.filter((o) => o.item === 'voice.out' && !o.batch && o.attempted);
          const o = calls[c.pick % Math.max(1, calls.length)];
          if (!o) break;
          const res = await w.extend({ subAccountId: o.sub, reservationId: o.id, n: o.blocks, units: o.units });
          if (res === 'extended') o.blocks++;
          break;
        }
        case 'replayReserve': {
          const singles = open.filter((x) => !x.batch);
          const o = singles[c.pick % Math.max(1, singles.length)];
          if (!o) break;
          const r = await w.reserve({ subAccountId: o.sub, opId: o.opId, item: o.item, units: o.units });
          expect(r.status === 'replay' && r.reservationId === o.id, `replaying ${o.opId} gave ${JSON.stringify(r, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}, ${where()}`).toBe(true);
          break;
        }
        case 'replaySettle': {
          const o = settled[c.pick % Math.max(1, settled.length)];
          if (!o) break;
          const res = await w.settle({ subAccountId: o.sub, opId: o.opId, provider: 'twilio', providerRef: o.ref, reservationId: o.id, item: o.item, quantity: o.quantity });
          expect(res, `a settled operation settled again, ${where()}`).toBe('replay');
          break;
        }
        case 'sweep':
          await w.returnIdle(A);
          break;
        case 'close':
          await w.hourCloseAll(A);
          break;
        case 'advance': {
          clock += c.minutes * 60_000;
          W.at(new Date(clock).toISOString());
          await w.expireDue();
          for (const o of [...open]) {
            if (!o.attempted && (await pool.query<{ state: string }>(`select state from wallet.reservation where id = $1`, [o.id])).rows[0]?.state !== 'held') open.splice(open.indexOf(o), 1);
          }
          break;
        }
      }
      const after = await w.balance(A);
      expect(after.total, `the Account holds what was paid in less what was spent, ${where()}`).toBe(funded - spent);
      expect(after.accountRow >= 0n && after.slicesAvailable >= 0n && after.reserved >= 0n, `a negative balance, ${where()}`).toBe(true);
      if (c.k === 'replayReserve' || c.k === 'replaySettle') expect(after, `a replay changed the balance, ${where()}`).toEqual(before);
    }

    await w.hourCloseAll(A);
    const low = await W.lowestEver();
    expect(low.belowZero, `a row went below zero, after:\n${log.join('\n')}`).toEqual([]);
    expect(low.reservedBelowZero).toBe(0);
    expect(low.lostUpdates).toBe(0);
    await W.invariants();
  } finally {
    await W.close();
  }
}

describe('the ledger under random operations', () => {
  it('stays balanced, never below zero, refuses only without money, and replays change nothing', async () => {
    await fc.assert(fc.asyncProperty(fc.array(cmd, { minLength: 10, maxLength: 60 }), run), { numRuns: RUNS, ...(seed === undefined ? {} : { seed }), endOnFailure: process.env["E2E_SHRINK"] !== "1", includeErrorInReport: true });
  });
});

describe('rounding to the minor unit', () => {
  const amount = fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n });
  const decimals = fc.integer({ min: 0, max: 6 });

  it('never rounds up what leaves, and keeps the remainder under one minor unit', () => {
    fc.assert(
      fc.property(amount, decimals, (x, d) => {
        const step = 10n ** BigInt(6 - d);
        const r = roundDownToMinor(x, d);
        return r <= x && x - r < step && r % step === 0n;
      }),
    );
  });

  it('shows no more than there is, to the minor unit', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), (x) => {
        const shown = formatMinor(x, 2);
        const [units, cents] = shown.slice(1).split('.');
        const back = BigInt(units ?? '0') * 1_000_000n + BigInt(cents ?? '0') * 10_000n;
        return back <= x && x - back < 10_000n;
      }),
    );
  });
});
