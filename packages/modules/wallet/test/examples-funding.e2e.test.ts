// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Wallet, WalletRefusal, type Pool } from '../src/index.ts';
import { World, makeWorld, migratorPool, operator, owner } from './support/world.ts';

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

async function start(day: string, batchMax: number): Promise<Wallet> {
  W = await makeWorld(pool, `${day}T09:00:00Z`);
  const w = W.wallet({ batchMax });
  await World.prices(w);
  return w;
}

function rid(r: Awaited<ReturnType<Wallet['reserve']>>): string {
  if (r.status !== 'reserved' && r.status !== 'replay') throw new Error(`not reserved: ${r.status}`);
  return r.reservationId;
}

async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string; detail: Record<string, string> }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof WalletRefusal) return { code: e.code, message: e.message, detail: e.detail };
    throw e;
  }
  throw new Error('expected a refusal');
}

async function texts(w: Wallet, sub: string, prefix: string, n: number, segments = 1n): Promise<void> {
  const wave = Math.max(1, w.cfg.batchMax);
  for (let i = 0; i < n; i += wave) {
    const ops = Array.from({ length: Math.min(wave, n - i) }, (_, k) => `${prefix}-${i + k}`);
    const rs = await Promise.all(ops.map((opId) => w.reserve({ subAccountId: sub, opId, item: 'sms.out', units: segments })));
    const st = await Promise.all(
      rs.map((r, k) => w.settle({ subAccountId: sub, opId: ops[k] ?? '', provider: 'twilio', providerRef: `SM-${ops[k] ?? ''}`, reservationId: rid(r), item: 'sms.out', quantity: segments })),
    );
    expect(st.every((x) => x === 'settled')).toBe(true);
  }
}

describe('Example 4: a campaign of 10,000 texts in batches', () => {
  it('reserves 10 batches, settles 995 of each 1,000, posts 36 times in all, and returns the idle slice', async () => {
    const w = await start('2026-11-05', 200);
    W.declare('A4', 'S4');
    await w.openAccount({ accountId: W.id('A4'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A4'), subAccountId: W.id('S4'), rebillCurrency: 'USD', refillChunk: 10_000_000n });
    await W.agencyPrices(w, 'A4', 'USD');
    await W.open(w, { 'A4:wallet': 150_000_000n, 'A4/S4:slice': 3_000_000n, 'A4/S4:cw': 250_000_000n }, { 'A4/S4:cw': 'A4-USD' });
    const S4 = W.id('S4');
    const table: [bigint, [bigint, bigint], [bigint, bigint], [bigint, bigint] | null, [bigint, bigint] | null][] = [
      [140_000_000n, [3_000_000n, 10_000_000n], [230_000_000n, 20_000_000n], null, null],
      [130_000_000n, [3_000_000n, 20_000_000n], [210_000_000n, 40_000_000n], [3_050_000n, 10_000_000n], [210_100_000n, 20_000_000n]],
      [120_000_000n, [3_050_000n, 20_000_000n], [190_100_000n, 40_000_000n], [3_100_000n, 10_000_000n], [190_200_000n, 20_000_000n]],
      [110_000_000n, [3_100_000n, 20_000_000n], [170_200_000n, 40_000_000n], [3_150_000n, 10_000_000n], [170_300_000n, 20_000_000n]],
      [100_000_000n, [3_150_000n, 20_000_000n], [150_300_000n, 40_000_000n], [3_200_000n, 10_000_000n], [150_400_000n, 20_000_000n]],
      [90_000_000n, [3_200_000n, 20_000_000n], [130_400_000n, 40_000_000n], [3_250_000n, 10_000_000n], [130_500_000n, 20_000_000n]],
      [80_000_000n, [3_250_000n, 20_000_000n], [110_500_000n, 40_000_000n], [3_300_000n, 10_000_000n], [110_600_000n, 20_000_000n]],
      [70_000_000n, [3_300_000n, 20_000_000n], [90_600_000n, 40_000_000n], [3_350_000n, 10_000_000n], [90_700_000n, 20_000_000n]],
      [60_000_000n, [3_350_000n, 20_000_000n], [70_700_000n, 40_000_000n], [3_400_000n, 10_000_000n], [70_800_000n, 20_000_000n]],
      [50_000_000n, [3_400_000n, 20_000_000n], [50_800_000n, 40_000_000n], [3_450_000n, 10_000_000n], [50_900_000n, 20_000_000n]],
    ];
    const batches: string[] = [];
    const settleBatch = async (k: number): Promise<void> => {
      const id = batches[k - 1] ?? '';
      const res = await Promise.all(
        Array.from({ length: 1000 }, (_, i) =>
          w.settle({
            subAccountId: S4, opId: Wallet.memberOpId(`cmp-4:batch-${k}`, i + 1), provider: 'twilio', providerRef: `SM4-${k}-${i + 1}`,
            reservationId: id, item: 'sms.out', quantity: i < 995 ? 1n : 0n,
          }),
        ),
      );
      expect(res.filter((x) => x === 'settled').length).toBe(995);
      expect(res.filter((x) => x === 'released').length).toBe(5);
    };
    for (let k = 1; k <= 10; k++) {
      const row = table[k - 1];
      if (!row) throw new Error('table');
      const t = new Date(Date.parse('2026-11-05T10:00:00Z') + (k - 1) * 200_000);
      W.at(t.toISOString());
      const r = await w.reserveBatch({ subAccountId: S4, opId: `cmp-4:batch-${k}`, item: 'sms.out', units: 1000n });
      expect(r).toMatchObject({ status: 'reserved', units: 1000n, amount: 10_000_000n, subAmount: 20_000_000n, refills: 1 });
      batches.push(rid(r));
      expect(await W.row('A4:wallet')).toEqual([row[0], 0n]);
      expect(await W.row('A4/S4:slice')).toEqual(row[1]);
      expect(await W.row('A4/S4:cw')).toEqual(row[2]);
      if (k > 1) {
        await settleBatch(k - 1);
        expect(await W.row('A4/S4:slice')).toEqual(row[3]);
        expect(await W.row('A4/S4:cw')).toEqual(row[4]);
      }
    }
    W.at('10:35:00');
    await settleBatch(10);
    expect(await W.row('A4/S4:slice')).toEqual([3_500_000n, 0n]);
    expect(await W.row('A4/S4:cw')).toEqual([51_000_000n, 0n]);
    expect(await W.countPostings()).toBe(30);

    W.at('11:00:00');
    expect(await w.hourCloseAll()).toBe(5);
    expect((await W.postings({ since: 30 })).sort()).toEqual(
      [
        'USD settle sms.out A4/S4:held -> ours:usage:sms.out 99500000',
        'USD release sms.out A4/S4:held -> A4/S4:slice 500000',
        'USD cost ours:cost:twilio -> owed:twilio 79600000',
        'A4-USD settle sms.out A4/S4:cw-held -> A4:rebill:sms.out 199000000',
        'A4-USD release sms.out A4/S4:cw-held -> A4/S4:cw 1000000',
      ].sort(),
    );
    W.at('11:50:00');
    expect(await w.returnIdle(W.id('A4'))).toBe(3_500_000n);
    expect(await W.countPostings()).toBe(36);
    await W.expectBalances(
      {
        'fixture:opening @USD': -153_000_000n,
        'A4:wallet @USD': 53_500_000n,
        'ours:usage:sms.out @USD': 99_500_000n,
        'ours:cost:twilio @USD': -79_600_000n,
        'owed:twilio @USD': 79_600_000n,
        'fixture:opening:A4-USD @A4-USD': -250_000_000n,
        'A4/S4:cw @A4-USD': 51_000_000n,
        'A4:rebill:sms.out @A4-USD': 199_000_000n,
      },
      { postedOnly: true },
    );
    const ue = await pool.query<{ n: number }>(`select count(*)::int as n from wallet.usage_event`);
    expect(ue.rows[0]?.n).toBe(10_000);
    await W.invariants();
  });
});

describe.each([1, 50])('disputes, batchMax %i', (batchMax) => {
  it('Example 7a: a disputed client top-up pauses only that client, and winning it resumes sending', async () => {
    const w = await start('2026-11-05', batchMax);
    W.declare('A7', 'S7a', 'S7b');
    await w.openAccount({ accountId: W.id('A7'), agencyCurrency: 'USD' });
    for (const s of ['S7a', 'S7b']) await w.openSubAccount({ accountId: W.id('A7'), subAccountId: W.id(s), rebillCurrency: 'USD' });
    await W.agencyPrices(w, 'A7', 'USD');
    await W.open(
      w,
      { 'A7:wallet': 100_000_000n, 'A7/S7a:slice': 2_000_000n, 'A7/S7b:slice': 2_000_000n, 'A7/S7b:cw': 40_000_000n },
      { 'A7/S7b:cw': 'A7-USD' },
    );
    const [S7a, S7b] = [W.id('S7a'), W.id('S7b')];

    W.onDay(1, '09:00:00');
    expect(await w.clientTopUp({ subAccountId: S7a, amount: 50_000_000n, opId: 'ct-7a', paymentRef: 'py_7a', actor: owner })).toBe(true);
    const funding = await pool.query<{ payment_account: string; liability_holder: string }>(`select payment_account, liability_holder from wallet.transfer where kind = 'client-topup'`);
    expect(funding.rows).toEqual([{ payment_account: `pa_${W.id('A7')}`, liability_holder: 'agency' }]);
    W.onDay(2, '10:00:00');
    await texts(w, S7a, '7a', 1900);
    W.onDay(7, '23:00:00');
    await w.hourCloseAll();
    expect(await W.postings({ kinds: ['refill'] })).toHaveLength(9);
    expect(await W.row('A7:wallet')).toEqual([82_000_000n, 0n]);
    expect(await W.row('A7/S7a:slice')).toEqual([1_000_000n, 0n]);
    expect(await W.row('A7/S7a:cw')).toEqual([12_000_000n, 0n]);

    W.onDay(8, '10:00:00');
    const usdBefore = (await W.postings()).filter((p) => p.startsWith('USD')).length;
    expect(await w.disputeByPayment({ paymentRef: 'py_7a', amount: 50_000_000n, fee: 15_000_000n, opId: 'dp-7a' })).toBe('client');
    expect(await W.row('A7/S7a:cw')).toEqual([-38_000_000n, 0n]);
    expect((await W.postings()).filter((p) => p.startsWith('USD')).length).toBe(usdBefore);

    W.onDay(8, '10:05:00');
    await texts(w, S7b, '7b', 1);
    expect(await W.row('A7/S7b:slice')).toEqual([1_990_000n, 0n]);
    expect(await W.row('A7/S7b:cw')).toEqual([39_980_000n, 0n]);
    W.onDay(8, '10:06:00');
    expect(await w.reserve({ subAccountId: S7a, opId: '7a-paused', item: 'sms.out', units: 1n })).toMatchObject({ status: 'refused', reason: 'client_wallet_empty' });
    expect(await W.row('A7/S7a:slice')).toEqual([1_000_000n, 0n]);
    W.onDay(8, '11:00:00');
    await w.hourCloseAll();
    await W.expectBalances(
      {
        'fixture:opening @USD': -104_000_000n,
        'A7:wallet @USD': 82_000_000n,
        'A7/S7a:slice @USD': 1_000_000n,
        'A7/S7b:slice @USD': 1_990_000n,
        'ours:usage:sms.out @USD': 19_010_000n,
        'ours:cost:twilio @USD': -15_208_000n,
        'owed:twilio @USD': 15_208_000n,
        'fixture:opening:A7-USD @A7-USD': -40_000_000n,
        'A7/S7a:cw @A7-USD': -38_000_000n,
        'A7/S7b:cw @A7-USD': 39_980_000n,
        'A7:rebill:sms.out @A7-USD': 38_020_000n,
      },
      { postedOnly: true },
    );
    await W.invariants();

    W.onDay(40, '09:00:00');
    expect(await w.disputeByPayment({ paymentRef: 'py_7a', amount: 50_000_000n, fee: 0n, opId: 'dp-7a-won', won: true })).toBe('client');
    const b = await W.balances();
    expect(b[`stripe:A7 @A7-USD`]).toBe(-50_000_000n);
    expect(await W.row('A7/S7a:cw')).toEqual([12_000_000n, 0n]);
    expect(await w.reserve({ subAccountId: S7a, opId: '7a-resumed', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved' });
    await W.invariants();
  });

  it('Example 7b: a disputed platform top-up returns slice money, pauses the Account, and lets a running call end in its block', async () => {
    const w = await start('2026-11-05', batchMax);
    W.declare('B7', 'S1', 'S2');
    await w.openAccount({ accountId: W.id('B7') });
    await w.openSubAccount({ accountId: W.id('B7'), subAccountId: W.id('S1'), refillChunk: 20_000_000n });
    await w.openSubAccount({ accountId: W.id('B7'), subAccountId: W.id('S2'), refillChunk: 10_000_000n });
    const [B7, S1, S2] = [W.id('B7'), W.id('S1'), W.id('S2')];

    W.onDay(1, '09:00:00');
    await w.topUp({ accountId: B7, amount: 100_000_000n, opId: 'tu-B7', paymentRef: 'pi_B7', actor: owner });
    const funding = await pool.query<{ payment_account: string; liability_holder: string }>(`select payment_account, liability_holder from wallet.transfer where kind = 'topup'`);
    expect(funding.rows).toEqual([{ payment_account: 'pa_ours', liability_holder: 'ours' }]);
    expect((await w.refill(B7, S1, null)).moved).toBe(20_000_000n);
    expect((await w.refill(B7, S2, null)).moved).toBe(10_000_000n);
    W.onDay(2, '10:00:00');
    await texts(w, S1, 'b7s1', 160, 10n);
    await texts(w, S2, 'b7s2', 90, 10n);
    W.onDay(9, '09:58:00');
    const call = await w.reserve({ subAccountId: S2, opId: 'b7-call', item: 'voice.out', units: 5n });
    expect(await W.row('B7:wallet')).toEqual([70_000_000n, 0n]);
    expect(await W.row('B7/S1:slice')).toEqual([4_000_000n, 0n]);
    expect(await W.row('B7/S2:slice')).toEqual([900_000n, 100_000n]);

    W.onDay(9, '10:00:30');
    const before = await W.countPostings();
    expect(await w.disputeByPayment({ paymentRef: 'pi_B7', amount: 100_000_000n, fee: 15_000_000n, opId: 'dp-B7' })).toBe('platform');
    expect((await W.postings({ since: before })).sort()).toEqual(
      [
        'USD dispute B7:wallet -> stripe:ours 100000000',
        'USD return B7/S1:slice -> B7:wallet 4000000',
        'USD return B7/S2:slice -> B7:wallet 900000',
        'USD dispute-fee ours:dispute-fees -> stripe:ours 15000000',
      ].sort(),
    );
    expect(await W.row('B7:wallet')).toEqual([-25_100_000n, 0n]);
    expect(await W.row('B7/S1:slice')).toEqual([0n, 0n]);
    expect(await W.row('B7/S2:slice')).toEqual([0n, 100_000n]);
    expect((await w.balance(B7)).paused).toBe(true);

    W.onDay(9, '10:02:00');
    expect(await w.extend({ subAccountId: S2, reservationId: rid(call), n: 1, units: 5n })).toBe('refused');
    W.onDay(9, '10:02:59');
    expect(await w.settle({ subAccountId: S2, opId: 'b7-call', provider: 'twilio', providerRef: 'CAB7', reservationId: rid(call), item: 'voice.out', quantity: 5n })).toBe('settled');
    expect(await W.row('B7/S2:slice')).toEqual([0n, 0n]);
    expect(await w.reserve({ subAccountId: S1, opId: 'b7-paused', item: 'sms.out', units: 1n })).toMatchObject({ status: 'refused', reason: 'account_paused' });
    W.onDay(9, '11:00:00');
    await w.hourCloseAll();
    await W.expectBalances(
      {
        'stripe:ours @USD': 15_000_000n,
        'B7:wallet @USD': -25_100_000n,
        'ours:usage:sms.out @USD': 25_000_000n,
        'ours:usage:voice.out @USD': 100_000n,
        'ours:cost:twilio @USD': -20_070_000n,
        'owed:twilio @USD': 20_070_000n,
        'ours:dispute-fees @USD': -15_000_000n,
      },
      { postedOnly: true },
    );
    expect((await w.balance(B7)).total).toBe(-25_100_000n);
    await W.invariants();

    W.onDay(10, '09:00:00');
    await w.topUp({ accountId: B7, amount: 30_000_000n, opId: 'tu-B7-2', paymentRef: 'pi_B7_2', actor: owner });
    expect((await w.balance(B7)).paused).toBe(false);
    expect(await w.reserve({ subAccountId: S1, opId: 'b7-resumed', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved', refills: 1 });
    await W.invariants();
  });
});

describe('Example 8: a toll-free call flood stopped at the hard limit', () => {
  it('reserves 60 first blocks, takes back idle slices once, sends 12 calls to voicemail in the floor, rejects 28', async () => {
    const w = await start('2026-11-05', 1);
    W.declare('A8', 'S8a', 'S8b', 'S8c');
    await w.openAccount({ accountId: W.id('A8') });
    for (const s of ['S8a', 'S8b', 'S8c']) await w.openSubAccount({ accountId: W.id('A8'), subAccountId: W.id(s) });
    await W.open(w, { 'A8:wallet': 10_000_000n, 'A8/S8a:slice': 1_000_000n }, {}, {});
    await W.open(w, { 'A8/S8b:slice': 600_000n, 'A8/S8c:slice': 400_000n }, {}, { 'A8/S8b:slice': '01:22:00', 'A8/S8c:slice': '01:27:00' });
    const S8a = W.id('S8a');
    const at = (call: number) => W.at(new Date(Date.parse('2026-11-05T02:00:00Z') + call * 500).toISOString());
    const outcome: string[] = [];
    const ids: string[] = [];
    const checkpoints: Record<number, [bigint, [bigint, bigint]]> = {
      5: [10_000_000n, [0n, 1_000_000n]],
      15: [8_000_000n, [0n, 3_000_000n]],
      25: [6_000_000n, [0n, 5_000_000n]],
      35: [4_000_000n, [0n, 7_000_000n]],
      45: [2_000_000n, [0n, 9_000_000n]],
      55: [0n, [0n, 11_000_000n]],
      60: [0n, [0n, 12_000_000n]],
      72: [0n, [-960_000n, 12_960_000n]],
      100: [0n, [-960_000n, 12_960_000n]],
    };
    for (let i = 1; i <= 100; i++) {
      at(i);
      const r = await w.reserve({ subAccountId: S8a, opId: `call-${i}`, item: 'voice.tollfree.in', units: 5n });
      if (r.status === 'reserved') {
        outcome.push('answered');
        ids.push(r.reservationId);
      } else {
        const vm = await w.reserve({ subAccountId: S8a, opId: `call-${i}-vm`, item: 'voice.tollfree.in', units: 2n, useFloor: true });
        if (vm.status === 'reserved') {
          outcome.push('voicemail');
          ids.push(vm.reservationId);
        } else {
          outcome.push('rejected');
          expect(await w.recordWithoutLines({ subAccountId: S8a, opId: `call-${i}`, provider: 'twilio', providerRef: `CA8-${i}`, item: 'voice.tollfree.in', quantity: 0n }, 'rejected')).toBe(true);
        }
      }
      const cp = checkpoints[i];
      if (cp) {
        expect(await W.row('A8:wallet'), `Account row after call ${i}`).toEqual([cp[0], 0n]);
        expect(await W.row('A8/S8a:slice'), `slice S8a after call ${i}`).toEqual(cp[1]);
      }
    }
    expect(outcome.filter((x) => x === 'answered')).toHaveLength(60);
    expect(outcome.slice(60, 72).every((x) => x === 'voicemail')).toBe(true);
    expect(outcome.slice(72).every((x) => x === 'rejected')).toBe(true);
    expect((await W.postings()).sort()).toEqual(
      [
        ...Array.from({ length: 5 }, () => 'USD refill A8:wallet -> A8/S8a:slice 2000000'),
        'USD return A8/S8b:slice -> A8:wallet 600000',
        'USD return A8/S8c:slice -> A8:wallet 400000',
        'USD refill A8:wallet -> A8/S8a:slice 1000000',
      ].sort(),
    );

    W.at('02:04:00');
    for (let i = 0; i < 60; i++) expect(await w.extend({ subAccountId: S8a, reservationId: ids[i] ?? '', n: 1, units: 5n })).toBe('refused');
    W.at('02:05:00');
    for (let i = 0; i < 72; i++) {
      const vm = i >= 60;
      const r = await w.settle({ subAccountId: S8a, opId: vm ? `call-${i + 1}-vm` : `call-${i + 1}`, provider: 'twilio', providerRef: `CA8-${i + 1}`, reservationId: ids[i] ?? '', item: 'voice.tollfree.in', quantity: vm ? 2n : 5n, direction: 'inbound' });
      expect(r).toBe('settled');
    }
    W.at('03:00:00');
    const n = await W.countPostings();
    expect(await w.hourCloseAll()).toBe(3);
    expect((await W.postings({ since: n })).sort()).toEqual(
      [
        'USD reserve voice.tollfree.in A8/S8a:slice -> A8/S8a:held 12960000',
        'USD settle voice.tollfree.in A8/S8a:held -> ours:usage:voice.tollfree.in 12960000',
        'USD cost ours:cost:twilio -> owed:twilio 9720000',
      ].sort(),
    );
    await W.expectBalances(
      {
        'fixture:opening @USD': -12_000_000n,
        'A8/S8a:slice @USD': -960_000n,
        'ours:usage:voice.tollfree.in @USD': 12_960_000n,
        'ours:cost:twilio @USD': -9_720_000n,
        'owed:twilio @USD': 9_720_000n,
      },
      { postedOnly: true },
    );
    await W.invariants();
  });
});

describe('Example 11: refunds only where the law requires them, by an Operator', () => {
  it('11a: refuses the Owner and agents, reverses a double send, refunds 24.99 with the remainder kept', async () => {
    const w = await start('2026-11-05', 1);
    W.declare('A11', 'S11');
    await w.openAccount({ accountId: W.id('A11') });
    await w.openSubAccount({ accountId: W.id('A11'), subAccountId: W.id('S11'), refillChunk: 5_000_000n });
    const [A11, S11] = [W.id('A11'), W.id('S11')];
    W.onDay(1, '09:00:00');
    await w.promoGrant({ accountId: A11, amount: 2_000_000n, opId: 'promo-11', actor: operator });
    W.onDay(1, '09:05:00');
    await w.topUp({ accountId: A11, amount: 25_000_000n, opId: 'tu-11', paymentRef: 'pi_A11_1', actor: owner });
    expect(await W.row('A11:wallet')).toEqual([27_000_000n, 0n]);
    W.onDay(1, '09:10:00');
    expect((await w.refill(A11, S11, null)).moved).toBe(5_000_000n);
    await texts(w, S11, 't11', 300);
    const ai = await w.reserve({ subAccountId: S11, opId: 'ai-11', item: 'ai', units: 1n });
    expect(await w.settle({ subAccountId: S11, opId: 'ai-11', provider: 'vertex', providerRef: null, reservationId: rid(ai), item: 'ai', quantity: 11_300n, quantityOut: 1_000n })).toBe('settled');
    expect(await W.row('A11/S11:slice')).toEqual([1_992_350n, 0n]);
    W.onDay(1, '10:00:00');
    await w.hourCloseAll();
    expect(await W.postings({ kinds: ['promo-use'] })).toEqual(['PROMO promo-use A11:promo -> promo:used 2000000']);

    W.onDay(2, '14:00:00');
    expect((await refusal(w.reversal({ accountId: A11, item: 'sms.out', amount: 1_000_000n, opId: 'rv-11', actor: owner, approvedBy: 'owner-1', reason: 'double send' }))).code).toBe('operators_only');
    expect((await refusal(w.reversal({ accountId: A11, item: 'sms.out', amount: 1_000_000n, opId: 'rv-11', actor: operator, approvedBy: null, reason: 'double send' }))).code).toBe('approval_required');
    expect(await w.reversal({ accountId: A11, item: 'sms.out', amount: 1_000_000n, opId: 'rv-11', actor: operator, approvedBy: 'owner-1', reason: 'double send' })).toBe(true);
    expect(await W.row('A11:wallet')).toEqual([23_000_000n, 0n]);
    await w.hourCloseAll();
    expect(await W.postings({ kinds: ['promo-use'] })).toHaveLength(1);

    W.onDay(2, '15:00:00');
    const snapshot = await W.balances();
    expect((await refusal(Promise.resolve().then(() => w.requestRefund()))).code).toBe('top_ups_final');
    for (const who of [owner, { kind: 'connected-assistant' as const, id: 'a' }, { kind: 'in-app-assistant' as const, id: 'b' }, { kind: 'system' as const, id: 'c' }]) {
      const r = await refusal(w.refundLegal({ accountId: A11, amount: 1_000_000n, opId: `rf-${who.kind}`, paymentRef: 'pi_A11_1', actor: who, legalReason: 'a regulator says so' }));
      expect(r.code).toBe('operators_only');
    }
    expect((await refusal(w.refundLegal({ accountId: A11, amount: 1_000_000n, opId: 'rf-x', paymentRef: 'pi_A11_1', actor: operator, legalReason: '  ' }))).code).toBe('legal_reason_required');
    expect(await W.balances()).toEqual(snapshot);

    W.onDay(31, '10:00:00');
    const tooMuch = await refusal(w.refundLegal({ accountId: A11, amount: 25_000_000n, opId: 'rf-11', paymentRef: 'pi_A11_1', actor: operator, legalReason: 'regulator order naming A11' }));
    expect(tooMuch).toMatchObject({ code: 'refund_too_large', detail: { max: '24990000' } });
    expect(tooMuch.message).toContain('$24.99');
    W.onDay(31, '10:00:05');
    expect(await w.refundLegal({ accountId: A11, amount: 24_990_000n, opId: 'rf-11', paymentRef: 'pi_A11_1', actor: operator, legalReason: 'regulator order naming A11' })).toEqual({ posted: true, max: 24_990_000n });
    expect(await W.row('A11:wallet')).toEqual([2_350n, 0n]);
    expect(await W.row('A11/S11:slice')).toEqual([0n, 0n]);
    const rq = await pool.query<{ principal_kind: string; reason: string }>(`select principal_kind, reason from wallet.transfer where kind = 'refund-request'`);
    expect(rq.rows).toEqual([{ principal_kind: 'operator', reason: 'regulator order naming A11' }]);
    W.onDay(31, '10:00:20');
    await w.refundResult({ accountId: A11, amount: 24_990_000n, opId: 'rf-11:paid', paymentRef: 'pi_A11_1', paid: true });
    await W.expectBalances({
      'ours:promo-expense @USD': -2_000_000n,
      'stripe:ours @USD': -10_000n,
      'A11:wallet @USD': 2_350n,
      'ours:usage:sms.out @USD': 2_000_000n,
      'ours:usage:ai.in @USD': 5_650n,
      'ours:usage:ai.out @USD': 2_000n,
      'ours:cost:twilio @USD': -2_400_000n,
      'owed:twilio @USD': 2_400_000n,
      'ours:cost:vertex @USD': -4_590n,
      'owed:vertex @USD': 4_590n,
      'promo:issued @PROMO': -2_000_000n,
      'promo:used @PROMO': 2_000_000n,
    });
    await W.invariants();
  });

  it('11b: promotional credit cannot leave by refund or transfer', async () => {
    const w = await start('2026-11-05', 1);
    W.declare('B11', 'S1', 'C11');
    await w.openAccount({ accountId: W.id('B11') });
    await w.openAccount({ accountId: W.id('C11') });
    await w.openSubAccount({ accountId: W.id('B11'), subAccountId: W.id('S1'), refillChunk: 4_000_000n });
    const [B11, S1] = [W.id('B11'), W.id('S1')];
    W.onDay(1, '09:00:00');
    await w.promoGrant({ accountId: B11, amount: 10_000_000n, opId: 'promo-b11', actor: operator });
    await w.topUp({ accountId: B11, amount: 5_000_000n, opId: 'tu-b11', paymentRef: 'pi_B11_1', actor: owner });
    await w.refill(B11, S1, null);
    expect(await W.row('B11:wallet')).toEqual([11_000_000n, 0n]);
    await texts(w, S1, 'b11', 300);
    expect(await W.row('B11/S1:slice')).toEqual([1_000_000n, 0n]);
    W.onDay(1, '10:00:00');
    await w.hourCloseAll();
    expect(await W.postings({ kinds: ['promo-use'] })).toEqual(['PROMO promo-use B11:promo -> promo:used 3000000']);

    expect((await refusal(Promise.resolve().then(() => w.requestRefund()))).code).toBe('top_ups_final');
    expect(await refusal(w.refundLegal({ accountId: B11, amount: 12_000_000n, opId: 'rf-b11', paymentRef: 'pi_B11_1', actor: operator, legalReason: 'court order' }))).toMatchObject({
      code: 'refund_too_large',
      detail: { max: '5000000' },
    });
    expect(await w.refundLegal({ accountId: B11, amount: 5_000_000n, opId: 'rf-b11', paymentRef: 'pi_B11_1', actor: operator, legalReason: 'court order' })).toEqual({ posted: true, max: 5_000_000n });
    expect(await W.postings({ kinds: ['return'] })).toEqual([]);
    await w.refundResult({ accountId: B11, amount: 5_000_000n, opId: 'rf-b11:paid', paymentRef: 'pi_B11_1', paid: true });
    expect(await W.row('B11:wallet')).toEqual([6_000_000n, 0n]);
    expect((await refusal(Promise.resolve().then(() => w.transferBetweenAccounts()))).code).toBe('no_transfers_between_accounts');
    expect(await refusal(w.refundLegal({ accountId: B11, amount: 10_000n, opId: 'rf-b11-2', paymentRef: 'pi_B11_1', actor: operator, legalReason: 'court order' }))).toMatchObject({
      code: 'refund_too_large',
      detail: { max: '0' },
    });
    await texts(w, S1, 'b11-more', 1);
    await W.expectBalances({
      'ours:promo-expense @USD': -10_000_000n,
      'B11:wallet @USD': 6_000_000n,
      'B11/S1:slice @USD': 990_000n,
      'ours:usage:sms.out @USD': 3_010_000n,
      'ours:cost:twilio @USD': -2_408_000n,
      'owed:twilio @USD': 2_408_000n,
      'promo:issued @PROMO': -10_000_000n,
      'B11:promo @PROMO': 7_000_000n,
      'promo:used @PROMO': 3_000_000n,
    });
    await W.invariants();
  });
});

describe('Example 13: daily reconciliation', () => {
  it('matches item by item, adjusts and absorbs only on our accounts, and keeps the missing one open', async () => {
    const w = await start('2026-11-05', 200);
    W.declare('A13', 'S13');
    await w.openAccount({ accountId: W.id('A13') });
    await w.openSubAccount({ accountId: W.id('A13'), subAccountId: W.id('S13') });
    await W.open(w, { 'A13/S13:slice': 20_000_000n });
    const S13 = W.id('S13');
    W.at('10:00:00');
    const refs = Array.from({ length: 1000 }, (_, i) => `SM13-${i}`).concat('SM1399');
    const res = await Promise.all(refs.map((ref) => w.charge({ subAccountId: S13, opId: `ue-${ref}`, provider: 'twilio', providerRef: ref, item: 'sms.in', quantity: 1n })));
    expect(res.every((r) => r === 'charged')).toBe(true);
    W.at('11:00:00');
    await w.hourCloseAll();
    expect((await W.balances())['owed:twilio @USD']).toBe(8_008_000n);
    const rows = [await W.row('A13/S13:slice'), await W.row('A13:wallet')];

    W.onDay(2, '06:00:00');
    const records = refs.slice(0, 1000).map((ref, i) => ({ ref, cost: i < 980 ? 8_000n : 9_000n }));
    records.push({ ref: 'SMX', cost: 8_000n });
    expect(records.reduce((t, r) => t + r.cost, 0n)).toBe(8_028_000n);
    const rec = await w.reconcileProvider({ provider: 'twilio', day: '2026-11-05', records, opKey: 'rec-13' });
    expect(rec).toEqual({ adjust: 20_000n, absorbed: 8_000n, missing: ['SM1399'] });
    expect((await W.postings({ kinds: ['cost-adjust', 'absorb'] })).sort()).toEqual([
      'USD absorb ours:unattributed -> owed:twilio 8000',
      'USD cost-adjust ours:cost:twilio -> owed:twilio 20000',
    ]);
    const b = await W.balances();
    expect([b['ours:cost:twilio @USD'], b['owed:twilio @USD'], b['ours:unattributed @USD']]).toEqual([-8_028_000n, 8_036_000n, -8_000n]);
    expect([await W.row('A13/S13:slice'), await W.row('A13:wallet')]).toEqual(rows);
    const open = await pool.query<{ provider_ref: string; reason: string }>(`select provider_ref, reason from wallet.reconciliation_open order by provider_ref`);
    expect(open.rows).toEqual([
      { provider_ref: 'SM1399', reason: 'missing at provider' },
      { provider_ref: 'SMX', reason: 'unattributed' },
    ]);
    const alerts = await pool.query<{ kind: string }>(`select kind from wallet.internal_alert`);
    expect(alerts.rows).toEqual([{ kind: 'reconciliation_mismatch' }]);
    await w.reconcileProvider({ provider: 'twilio', day: '2026-11-05', records, opKey: 'rec-13' });
    expect(await W.postings({ kinds: ['cost-adjust', 'absorb'] })).toHaveLength(2);
    await W.invariants();
  });

  it('commits each Sub-account hour close in one transaction, so a crash in it leaves nothing half posted, and the run goes on with an alert', async () => {
    const w = await start('2026-11-05', 1);
    W.declare('A13', 'S13');
    await w.openAccount({ accountId: W.id('A13') });
    await w.openSubAccount({ accountId: W.id('A13'), subAccountId: W.id('S13') });
    await W.open(w, { 'A13/S13:slice': 1_000_000n });
    const S13 = W.id('S13');
    W.at('10:00:00');
    expect(await w.charge({ subAccountId: S13, opId: 'ue-in', provider: 'twilio', providerRef: 'SMIN', item: 'sms.in', quantity: 1n })).toBe('charged');
    W.at('11:00:00');
    let calls = 0;
    w.faults.hourCloseAfterPosting = () => {
      calls++;
      if (calls === 1) throw new Error('crash in the hour close');
    };
    expect(await w.hourCloseAll()).toBe(0);
    expect(await W.countPostings()).toBe(0);
    expect(await W.unposted()).toBe(2);
    const failed = await pool.query<{ kind: string }>(`select kind from wallet.internal_alert where kind = 'hour_close_failed'`);
    expect(failed.rows).toHaveLength(1);
    w.faults = {};
    expect(await w.hourCloseAll()).toBe(2);
    expect(await w.hourCloseAll()).toBe(0);
    expect(await W.row('A13/S13:slice')).toEqual([990_000n, 0n]);
    await W.invariants();
  });
});
