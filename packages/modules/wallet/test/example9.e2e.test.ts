// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Wallet, type Pool } from '../src/index.ts';
import { World, makeWorld, migratorPool } from './support/world.ts';

let pool: Pool;
let W: World;

beforeAll(() => {
  pool = migratorPool(4);
});
afterAll(async () => {
  await W.close();
  await pool.end();
});

const name = (n: number): string => `S${String(n).padStart(3, '0')}`;
const at = (t: string): Date => new Date(`2026-11-05T${t}Z`);

async function lanes<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const x = items[i++];
        if (x !== undefined) await fn(x);
      }
    }),
  );
}

describe('Example 9: 300 clients and one very busy client', () => {
  it('holds the hard limit under contention and ends exactly at the contract table', async () => {
    W = await makeWorld(pool, '2026-11-05T09:00:00Z');
    const setup = W.wallet({ batchMax: 200 });
    await World.prices(setup);
    W.declare('A9', ...Array.from({ length: 300 }, (_, i) => name(i + 1)));
    const A9 = W.id('A9');
    const all = Array.from({ length: 300 }, (_, i) => name(i + 1));
    const normal = all.slice(0, 250).filter((s) => s !== 'S017');
    const idle = all.slice(250);
    await setup.openAccount({ accountId: A9, agencyCurrency: 'USD' });
    for (const s of all) await setup.openSubAccount({ accountId: A9, subAccountId: W.id(s), rebillCurrency: 'USD', ...(s === 'S017' ? { refillChunk: 10_000_000n } : {}) });
    await W.agencyPrices(setup, 'A9', 'USD', { 'sms.out': 20_000n, 'voice.out': 40_000n, 'ai.in': 1_000n, 'ai.out': 4_000n });
    await W.open(setup, { 'A9:wallet': 200_000_000n });
    for (const s of all) {
      const last = idle.includes(s) ? `09:2${5 + (Number(s.slice(1)) % 5)}:00` : '09:45:00';
      await W.open(setup, { [`A9/${s}:slice`]: 1_000_000n, [`A9/${s}:cw`]: s === 'S017' ? 1_000_000_000n : 20_000_000n }, { [`A9/${s}:cw`]: 'A9-USD' }, { [`A9/${s}:slice`]: last });
    }
    expect((await setup.balance(A9)).total).toBe(500_000_000n);

    let busyNow = at('10:00:00');
    const busy = W.wallet({ batchMax: 200, clock: () => new Date(busyNow) }, 6);
    const others = W.wallet({ batchMax: 200, clock: () => at('10:30:00') }, 10);
    await busy.reloadPrices();
    await others.reloadPrices();
    const S017 = W.id('S017');
    const batches: string[] = [];
    const batchUnits: bigint[] = [];
    const settleBatch = async (k: number): Promise<void> => {
      const res = await Promise.all(
        Array.from({ length: Number(batchUnits[k - 1] ?? 0n) }, (_, m) =>
          busy.settle({ subAccountId: S017, opId: Wallet.memberOpId(`cmp-9:batch-${k}`, m + 1), provider: 'twilio', providerRef: `SM9-${k}-${m + 1}`, reservationId: batches[k - 1] ?? '', item: 'sms.out', quantity: 1n }),
        ),
      );
      expect(res.every((x) => x === 'settled')).toBe(true);
    };
    const batch = async (k: number, t: string) => {
      busyNow = at(t);
      const r = await busy.reserveBatch({ subAccountId: S017, opId: `cmp-9:batch-${k}`, item: 'sms.out', units: 1000n });
      if (r.status === 'reserved') {
        batches.push(r.reservationId);
        batchUnits.push(r.units);
      }
      return r;
    };
    const clock = (k: number) => new Date(at('10:00:00').getTime() + (k - 1) * 100_000).toISOString().slice(11, 19);

    const campaign = (async () => {
      for (let k = 1; k <= 20; k++) {
        expect(await batch(k, clock(k))).toMatchObject({ status: 'reserved', units: 1000n, refills: 1 });
        expect((await W.row('A9/S017:slice'))[0]).toBe(1_000_000n);
        if (k > 1) await settleBatch(k - 1);
      }
    })();
    const normalHour = lanes(normal, 25, async (s) => {
      const sub = W.id(s);
      const sms = await Promise.all(Array.from({ length: 30 }, (_, i) => others.reserve({ subAccountId: sub, opId: `${s}-sms-${i}`, item: 'sms.out', units: 1n })));
      await Promise.all(
        sms.map((r, i) =>
          r.status === 'reserved'
            ? others.settle({ subAccountId: sub, opId: `${s}-sms-${i}`, provider: 'twilio', providerRef: `SM${s}-${i}`, reservationId: r.reservationId, item: 'sms.out', quantity: 1n })
            : Promise.reject(new Error(`${s} text refused`)),
        ),
      );
      const call = await others.reserve({ subAccountId: sub, opId: `${s}-call`, item: 'voice.out', units: 5n });
      if (call.status !== 'reserved') throw new Error(`${s} call refused`);
      expect(await others.extend({ subAccountId: sub, reservationId: call.reservationId, n: 1, units: 5n })).toBe('extended');
      await others.settle({ subAccountId: sub, opId: `${s}-call`, provider: 'twilio', providerRef: `CA${s}`, reservationId: call.reservationId, item: 'voice.out', quantity: 10n });
      const ai = await Promise.all(Array.from({ length: 20 }, (_, i) => others.reserve({ subAccountId: sub, opId: `${s}-ai-${i}`, item: 'ai', units: 1n })));
      await Promise.all(
        ai.map((r, i) =>
          r.status === 'reserved'
            ? others.settle({ subAccountId: sub, opId: `${s}-ai-${i}`, provider: 'vertex', providerRef: null, reservationId: r.reservationId, item: 'ai', quantity: 6_000n, quantityOut: 1_000n })
            : Promise.reject(new Error(`${s} AI refused`)),
        ),
      );
    });
    await Promise.all([campaign, normalHour]);
    expect(await W.row('A9:wallet')).toEqual([0n, 0n]);

    const before = await W.countPostings();
    expect(await batch(21, '10:33:20')).toMatchObject({ status: 'reserved', units: 1000n });
    const returns = (await W.postings({ since: before })).filter((p) => p.includes(' return '));
    expect(returns).toHaveLength(50);
    expect(returns.every((p) => p.endsWith(' 1000000'))).toBe(true);
    expect(await W.row('A9:wallet')).toEqual([40_000_000n, 0n]);
    await settleBatch(20);
    for (const [k, t] of [[22, '10:35:00'], [23, '10:36:40'], [24, '10:38:20'], [25, '10:40:00']] as const) {
      expect(await batch(k, t)).toMatchObject({ status: 'reserved', units: 1000n, refills: 1 });
      await settleBatch(k - 1);
    }
    expect(await W.row('A9:wallet')).toEqual([0n, 0n]);
    expect(await batch(26, '10:41:40')).toMatchObject({ status: 'reserved', units: 100n, amount: 1_000_000n, subAmount: 2_000_000n, refills: 0 });
    expect(await batch(27, '10:41:50')).toMatchObject({ status: 'refused', reason: 'wallet_empty' });
    await settleBatch(25);
    await settleBatch(26);
    for (const s of normal) expect(await W.row(`A9/${s}:slice`), s).toEqual([400_000n, 0n]);
    busyNow = at('10:50:00');
    expect(await busy.returnIdle(A9)).toBe(0n);

    busyNow = at('11:00:00');
    await busy.hourCloseAll();
    const s017 = (await W.postings()).filter((p) => p.includes('S017') && !p.includes('refill') && !p.includes('reserve'));
    expect(s017.sort()).toEqual(['A9-USD settle sms.out A9/S017:cw-held -> A9:rebill:sms.out 502000000', 'USD settle sms.out A9/S017:held -> ours:usage:sms.out 251000000']);
    const b = await W.balances({ postedOnly: true });
    const expected: Record<string, bigint> = {
      'fixture:opening @USD': -500_000_000n,
      'ours:usage:sms.out @USD': 325_700_000n,
      'ours:usage:voice.out @USD': 49_800_000n,
      'ours:usage:ai.in @USD': 14_940_000n,
      'ours:usage:ai.out @USD': 9_960_000n,
      'ours:cost:twilio @USD': -295_420_000n,
      'owed:twilio @USD': 295_420_000n,
      'ours:cost:vertex @USD': -14_940_000n,
      'owed:vertex @USD': 14_940_000n,
      'fixture:opening:A9-USD @A9-USD': -6_980_000_000n,
      'A9/S017:cw @A9-USD': 498_000_000n,
      'A9:rebill:sms.out @A9-USD': 651_400_000n,
      'A9:rebill:voice.out @A9-USD': 99_600_000n,
      'A9:rebill:ai.in @A9-USD': 29_880_000n,
      'A9:rebill:ai.out @A9-USD': 19_920_000n,
    };
    for (const s of normal) {
      expected[`A9/${s}:slice @USD`] = 400_000n;
      expected[`A9/${s}:cw @A9-USD`] = 18_800_000n;
    }
    for (const s of idle) expected[`A9/${s}:cw @A9-USD`] = 20_000_000n;
    expect(b).toEqual(expected);
    expect((await busy.balance(A9)).total).toBe(99_600_000n);

    const accountChanges = await pool.query<{ cause: string; n: number }>(
      `select rc.cause, count(*)::int as n from wallet.row_change rc join wallet.balance_row b on b.id = rc.row_id where b.kind = 'account' and rc.cause not in ('open', 'opening') group by 1 order by 1`,
    );
    expect(accountChanges.rows).toEqual([
      { cause: 'refill', n: 25 },
      { cause: 'return', n: 50 },
    ]);
    const low = await W.lowestEver();
    expect(low.belowZero).toEqual([]);
    expect(low.lostUpdates).toBe(0);
    await W.invariants();
  });
});
