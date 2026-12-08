// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, Wallet } from '../src/index.ts';
import { World, makeWorld, migratorPool, owner } from './support/world.ts';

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

async function start(day: string, batchMax: number): Promise<{ w: Wallet }> {
  W = await makeWorld(pool, `${day}T09:00:00Z`);
  const w = W.wallet({ batchMax });
  await World.prices(w);
  return { w };
}

const reserved = (r: { status: string }): string => r.status;
function rid(r: Awaited<ReturnType<Wallet['reserve']>>): string {
  if (r.status !== 'reserved' && r.status !== 'replay') throw new Error(`not reserved: ${r.status}`);
  return r.reservationId;
}

describe.each([1, 50])('worked examples, batchMax %i', (batchMax) => {
  it('Example 1: one text, reserved at both levels, settled lower, and a replayed callback', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A1', 'S1');
    await w.openAccount({ accountId: W.id('A1'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1'), rebillCurrency: 'USD' });
    await W.agencyPrices(w, 'A1', 'USD');
    await W.open(w, { 'A1:wallet': 50_000_000n, 'A1/S1:slice': 1_000_000n, 'A1/S1:cw': 5_000_000n }, { 'A1/S1:cw': 'A1-USD' });

    W.at('10:00:00');
    const r = await w.reserve({ subAccountId: W.id('S1'), opId: 'op-101', item: 'sms.out', units: 2n });
    expect(r).toMatchObject({ status: 'reserved', amount: 20_000n, subAmount: 40_000n });
    expect(await W.row('A1/S1:slice')).toEqual([980_000n, 20_000n]);
    expect(await W.row('A1/S1:cw')).toEqual([4_960_000n, 40_000n]);

    expect(await w.markAttempted(W.id('S1'), 'op-101')).toBe(true);
    W.at('10:00:01');
    await w.saveProviderRef(W.id('S1'), 'op-101', 'SM101');
    W.at('10:00:09');
    const u = { subAccountId: W.id('S1'), opId: 'op-101', provider: 'twilio', providerRef: 'SM101', reservationId: rid(r), item: 'sms.out', quantity: 1n };
    expect(await w.settle(u)).toBe('settled');
    expect(await W.row('A1/S1:slice')).toEqual([990_000n, 0n]);
    expect(await W.row('A1/S1:cw')).toEqual([4_980_000n, 0n]);

    W.at('10:00:30');
    const before = await W.balances();
    expect(await w.settle(u)).toBe('replay');
    expect(await w.settle({ ...u, opId: 'op-101-again' })).toBe('replay');
    expect(await W.balances()).toEqual(before);
    expect(await W.row('A1/S1:slice')).toEqual([990_000n, 0n]);

    W.at('11:00:00');
    expect(await w.hourCloseAll()).toBe(7);
    expect((await W.postings()).sort()).toEqual(
      [
        'USD reserve sms.out A1/S1:slice -> A1/S1:held 20000',
        'A1-USD reserve sms.out A1/S1:cw -> A1/S1:cw-held 40000',
        'USD settle sms.out A1/S1:held -> ours:usage:sms.out 10000',
        'USD release sms.out A1/S1:held -> A1/S1:slice 10000',
        'USD cost ours:cost:twilio -> owed:twilio 8000',
        'A1-USD settle sms.out A1/S1:cw-held -> A1:rebill:sms.out 20000',
        'A1-USD release sms.out A1/S1:cw-held -> A1/S1:cw 20000',
      ].sort(),
    );
    expect(await W.unposted()).toBe(0);
    await W.expectBalances(
      {
        'fixture:opening @USD': -51_000_000n,
        'A1:wallet @USD': 50_000_000n,
        'A1/S1:slice @USD': 990_000n,
        'ours:usage:sms.out @USD': 10_000n,
        'ours:cost:twilio @USD': -8_000n,
        'owed:twilio @USD': 8_000n,
        'fixture:opening:A1-USD @A1-USD': -5_000_000n,
        'A1/S1:cw @A1-USD': 4_980_000n,
        'A1:rebill:sms.out @A1-USD': 20_000n,
      },
      { postedOnly: true },
    );
    expect((await w.balance(W.id('A1'))).total).toBe(50_990_000n);
    await W.invariants();
  });

  it('Example 2: a call of unknown length, a bounded block, a refill, then extensions', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A2', 'S2');
    await w.openAccount({ accountId: W.id('A2') });
    await w.openSubAccount({ accountId: W.id('A2'), subAccountId: W.id('S2') });
    await W.open(w, { 'A2:wallet': 20_000_000n, 'A2/S2:slice': 250_000n });
    const S2 = W.id('S2');

    W.at('10:00:00');
    const r = await w.reserve({ subAccountId: S2, opId: 'op-201', item: 'voice.out', units: 5n });
    expect(r).toMatchObject({ status: 'reserved', amount: 100_000n, refills: 0 });
    expect(await W.row('A2/S2:slice')).toEqual([150_000n, 100_000n]);
    await w.markAttempted(S2, 'op-201');
    W.at('10:04:03');
    expect(await w.extend({ subAccountId: S2, reservationId: rid(r), n: 1, units: 5n })).toBe('extended');
    expect(await W.row('A2/S2:slice')).toEqual([50_000n, 200_000n]);
    W.at('10:09:03');
    expect(await w.extend({ subAccountId: S2, reservationId: rid(r), n: 2, units: 5n })).toBe('extended');
    expect(await W.row('A2:wallet')).toEqual([18_000_000n, 0n]);
    expect(await W.row('A2/S2:slice')).toEqual([1_950_000n, 300_000n]);
    expect(await W.postings()).toEqual(['USD refill A2:wallet -> A2/S2:slice 2000000']);
    expect(await w.extend({ subAccountId: S2, reservationId: rid(r), n: 2, units: 5n })).toBe('extended');
    expect(await W.row('A2/S2:slice')).toEqual([1_950_000n, 300_000n]);

    W.at('10:12:25');
    expect(await w.settle({ subAccountId: S2, opId: 'op-201', provider: 'twilio', providerRef: 'CA201', reservationId: rid(r), item: 'voice.out', quantity: 13n })).toBe('settled');
    expect(await W.row('A2/S2:slice')).toEqual([1_990_000n, 0n]);

    W.at('11:00:00');
    expect(await w.hourCloseAll()).toBe(4);
    expect((await W.postings({ since: 1 })).sort()).toEqual(
      [
        'USD reserve voice.out A2/S2:slice -> A2/S2:held 300000',
        'USD settle voice.out A2/S2:held -> ours:usage:voice.out 260000',
        'USD release voice.out A2/S2:held -> A2/S2:slice 40000',
        'USD cost ours:cost:twilio -> owed:twilio 182000',
      ].sort(),
    );
    await W.expectBalances(
      {
        'fixture:opening @USD': -20_250_000n,
        'A2:wallet @USD': 18_000_000n,
        'A2/S2:slice @USD': 1_990_000n,
        'ours:usage:voice.out @USD': 260_000n,
        'ours:cost:twilio @USD': -182_000n,
        'owed:twilio @USD': 182_000n,
      },
      { postedOnly: true },
    );
    await W.invariants();
  });

  it('Example 2b: the Wallet cannot cover the next block, so the call never costs more than its blocks', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A2', 'S2');
    await w.openAccount({ accountId: W.id('A2') });
    await w.openSubAccount({ accountId: W.id('A2'), subAccountId: W.id('S2') });
    await W.open(w, { 'A2/S2:slice': 250_000n });
    const S2 = W.id('S2');
    W.at('10:00:00');
    const r = await w.reserve({ subAccountId: S2, opId: 'op-201', item: 'voice.out', units: 5n });
    W.at('10:04:03');
    expect(await w.extend({ subAccountId: S2, reservationId: rid(r), n: 1, units: 5n })).toBe('extended');
    W.at('10:09:03');
    expect(await w.extend({ subAccountId: S2, reservationId: rid(r), n: 2, units: 5n })).toBe('refused');
    expect(await W.row('A2/S2:slice')).toEqual([50_000n, 200_000n]);
    W.at('10:10:02');
    expect(await w.settle({ subAccountId: S2, opId: 'op-201', provider: 'twilio', providerRef: 'CA201', reservationId: rid(r), item: 'voice.out', quantity: 10n })).toBe('settled');
    W.at('11:00:00');
    await w.hourCloseAll();
    await W.expectBalances(
      {
        'fixture:opening @USD': -250_000n,
        'A2/S2:slice @USD': 50_000n,
        'ours:usage:voice.out @USD': 200_000n,
        'ours:cost:twilio @USD': -140_000n,
        'owed:twilio @USD': 140_000n,
      },
      { postedOnly: true },
    );
    expect(await W.postings({ kinds: ['release'] })).toEqual([]);
    await W.invariants();
  });

  it('Example 3: an AI reply at the agency markup in euros, and 3b: a short client Wallet rolls back both rows', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A3', 'S3');
    await w.openAccount({ accountId: W.id('A3'), agencyCurrency: 'EUR' });
    await w.openSubAccount({ accountId: W.id('A3'), subAccountId: W.id('S3'), rebillCurrency: 'EUR' });
    await W.agencyPrices(w, 'A3', 'EUR', { 'ai.in': 900n, 'ai.out': 3_600n });
    await W.open(w, { 'A3:wallet': 10_000_000n, 'A3/S3:slice': 500_000n, 'A3/S3:cw': 2_000_000n }, { 'A3/S3:cw': 'A3-EUR' });
    const S3 = W.id('S3');

    W.at('14:00:00');
    const r = await w.reserve({ subAccountId: S3, opId: 'op-301', item: 'ai', units: 1n });
    expect(r).toMatchObject({ status: 'reserved', amount: 18_000n, subAmount: 32_400n });
    expect(await W.row('A3/S3:slice')).toEqual([482_000n, 18_000n]);
    expect(await W.row('A3/S3:cw')).toEqual([1_967_600n, 32_400n]);
    W.at('14:00:04');
    expect(await w.settle({ subAccountId: S3, opId: 'op-301', provider: 'vertex', providerRef: null, reservationId: rid(r), item: 'ai', quantity: 13_000n, quantityOut: 600n })).toBe('settled');
    expect(await W.row('A3/S3:slice')).toEqual([492_300n, 0n]);
    expect(await W.row('A3/S3:cw')).toEqual([1_986_140n, 0n]);

    W.at('15:00:00');
    expect(await w.hourCloseAll()).toBe(10 - 1);
    await W.expectBalances(
      {
        'fixture:opening @USD': -10_500_000n,
        'A3:wallet @USD': 10_000_000n,
        'A3/S3:slice @USD': 492_300n,
        'ours:usage:ai.in @USD': 6_500n,
        'ours:usage:ai.out @USD': 1_200n,
        'ours:cost:vertex @USD': -4_620n,
        'owed:vertex @USD': 4_620n,
        'fixture:opening:A3-EUR @A3-EUR': -2_000_000n,
        'A3/S3:cw @A3-EUR': 1_986_140n,
        'A3:rebill:ai.in @A3-EUR': 11_700n,
        'A3:rebill:ai.out @A3-EUR': 2_160n,
      },
      { postedOnly: true },
    );
    await W.invariants();
  });

  it('Example 3b: the Sub-account Wallet is short, and the slice update is rolled back with it', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A3', 'S3');
    await w.openAccount({ accountId: W.id('A3'), agencyCurrency: 'EUR' });
    await w.openSubAccount({ accountId: W.id('A3'), subAccountId: W.id('S3'), rebillCurrency: 'EUR' });
    await W.agencyPrices(w, 'A3', 'EUR', { 'ai.in': 900n, 'ai.out': 3_600n });
    await W.open(w, { 'A3:wallet': 10_000_000n, 'A3/S3:slice': 500_000n, 'A3/S3:cw': 30_000n }, { 'A3/S3:cw': 'A3-EUR' });
    W.at('14:00:00');
    const r = await w.reserve({ subAccountId: W.id('S3'), opId: 'op-301', item: 'ai', units: 1n });
    expect(r).toMatchObject({ status: 'refused', reason: 'client_wallet_empty' });
    expect(await W.row('A3/S3:slice')).toEqual([500_000n, 0n]);
    expect(await W.row('A3/S3:cw')).toEqual([30_000n, 0n]);
    expect(await W.row('A3:wallet')).toEqual([10_000_000n, 0n]);
    W.at('15:00:00');
    expect(await w.hourCloseAll()).toBe(0);
    expect(await W.countPostings()).toBe(0);
    await W.invariants();
  });

  it('Example 5: a reservation that expires after a crash, and one held until reconciliation', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A5', 'S5');
    await w.openAccount({ accountId: W.id('A5') });
    await w.openSubAccount({ accountId: W.id('A5'), subAccountId: W.id('S5') });
    await W.open(w, { 'A5:wallet': 10_000_000n, 'A5/S5:slice': 1_000_000n });
    const S5 = W.id('S5');
    W.at('10:00:00');
    const r1 = await w.reserve({ subAccountId: S5, opId: 'op-501', item: 'sms.out', units: 2n });
    const r2 = await w.reserve({ subAccountId: S5, opId: 'op-502', item: 'sms.out', units: 1n });
    expect([reserved(r1), reserved(r2)]).toEqual(['reserved', 'reserved']);
    expect(await W.row('A5/S5:slice')).toEqual([970_000n, 30_000n]);
    W.at('10:00:02');
    expect(await w.markAttempted(S5, 'op-501')).toBe(true);

    W.at('10:14:59');
    expect(await w.expireDue()).toBe(0);
    W.at('10:15:01');
    expect(await w.expireDue()).toBe(2);
    expect(await W.row('A5/S5:slice')).toEqual([980_000n, 20_000n]);
    expect(await w.markAttempted(S5, 'op-502')).toBe(false);
    W.at('2026-11-05T20:00:00Z');
    await w.expireDue();
    expect(await W.row('A5/S5:slice')).toEqual([980_000n, 20_000n]);

    W.at('11:00:00');
    await w.hourCloseAll();
    expect((await W.postings()).sort()).toEqual(
      ['USD reserve sms.out A5/S5:slice -> A5/S5:held 30000', 'USD expire sms.out A5/S5:held -> A5/S5:slice 10000'].sort(),
    );

    W.onDay(2, '06:00:05');
    expect(await w.settle({ subAccountId: S5, opId: 'op-501', provider: 'twilio', providerRef: 'SM501', reservationId: rid(r1), item: 'sms.out', quantity: 1n })).toBe('settled');
    expect(await W.row('A5/S5:slice')).toEqual([990_000n, 0n]);
    W.onDay(2, '07:00:00');
    await w.hourCloseAll();
    await W.expectBalances(
      {
        'fixture:opening @USD': -11_000_000n,
        'A5:wallet @USD': 10_000_000n,
        'A5/S5:slice @USD': 990_000n,
        'ours:usage:sms.out @USD': 10_000n,
        'ours:cost:twilio @USD': -8_000n,
        'owed:twilio @USD': 8_000n,
      },
      { postedOnly: true },
    );
    await W.invariants();
  });

  it('Example 6: a provider settles late, after the reservation expired, at the old price, into the negative', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A6', 'S6');
    await w.openAccount({ accountId: W.id('A6'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A6'), subAccountId: W.id('S6'), rebillCurrency: 'USD' });
    await W.agencyPrices(w, 'A6', 'USD');
    await W.open(w, { 'A6/S6:slice': 15_000n, 'A6/S6:cw': 25_000n }, { 'A6/S6:cw': 'A6-USD' });
    const S6 = W.id('S6');

    W.onDay(1, '09:00:00');
    const r = await w.reserve({ subAccountId: S6, opId: 'op-601', item: 'sms.out', units: 1n });
    expect(await W.row('A6/S6:slice')).toEqual([5_000n, 10_000n]);
    expect(await W.row('A6/S6:cw')).toEqual([5_000n, 20_000n]);
    await w.markAttempted(S6, 'op-601');
    W.onDay(1, '10:00:00');
    await w.hourCloseAll();
    W.onDay(4, '08:59:59');
    await w.expireDue();
    expect(await W.row('A6/S6:slice')).toEqual([5_000n, 10_000n]);
    W.onDay(4, '09:00:01');
    expect(await w.expireDue()).toBe(1);
    expect(await W.row('A6/S6:slice')).toEqual([15_000n, 0n]);
    expect(await W.row('A6/S6:cw')).toEqual([25_000n, 0n]);

    W.onDay(4, '09:30:00');
    const r2 = await w.reserve({ subAccountId: S6, opId: 'op-602', item: 'sms.out', units: 1n });
    expect(await w.settle({ subAccountId: S6, opId: 'op-602', provider: 'twilio', providerRef: 'SM602', reservationId: rid(r2), item: 'sms.out', quantity: 1n })).toBe('settled');
    expect(await W.row('A6/S6:slice')).toEqual([5_000n, 0n]);
    expect(await W.row('A6/S6:cw')).toEqual([5_000n, 0n]);
    W.onDay(4, '10:00:00');
    expect(await w.hourCloseAll()).toBe(7);

    await w.publishPrices(2, new Date('2026-11-09T00:00:00Z'), { 'sms.out': { price: 11_000n, cost: 8_800n, provider: 'twilio' } });
    W.onDay(5, '06:00:05');
    const late = { subAccountId: S6, opId: 'op-601', provider: 'twilio', providerRef: 'SM601', reservationId: rid(r), item: 'sms.out', quantity: 1n, happenedAt: new Date('2026-11-05T09:00:02Z') };
    expect(await w.settle(late)).toBe('charged_late');
    expect(await W.row('A6/S6:slice')).toEqual([-5_000n, 0n]);
    expect(await W.row('A6/S6:cw')).toEqual([-15_000n, 0n]);
    expect(await w.reserve({ subAccountId: S6, opId: 'op-603', item: 'sms.out', units: 1n })).toMatchObject({ status: 'refused' });
    W.onDay(5, '07:00:00');
    expect(await w.hourCloseAll()).toBe(3);
    W.onDay(6, '06:00:00');
    expect(await w.settle(late)).toBe('replay');

    await W.expectBalances(
      {
        'fixture:opening @USD': -15_000n,
        'A6/S6:slice @USD': -5_000n,
        'ours:usage:sms.out @USD': 20_000n,
        'ours:cost:twilio @USD': -16_000n,
        'owed:twilio @USD': 16_000n,
        'fixture:opening:A6-USD @A6-USD': -25_000n,
        'A6/S6:cw @A6-USD': -15_000n,
        'A6:rebill:sms.out @A6-USD': 40_000n,
      },
      { postedOnly: true },
    );
    await W.invariants();
  });

  it('Example 10: inbound usage on an empty Wallet, the floor for calls, texts past it, then a top-up', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A10', 'S10');
    await w.openAccount({ accountId: W.id('A10') });
    await w.openSubAccount({ accountId: W.id('A10'), subAccountId: W.id('S10') });
    const S10 = W.id('S10');
    const text = (op: string) => ({ subAccountId: S10, opId: op, provider: 'twilio', providerRef: `SM-${op}`, item: 'sms.in', quantity: 1n });

    W.at('10:00:00');
    expect(await w.charge(text('in-1'))).toBe('charged');
    expect(await W.row('A10/S10:slice')).toEqual([-10_000n, 0n]);

    W.at('10:05:00');
    expect(await w.reserve({ subAccountId: S10, opId: 'call-1', item: 'voice.in', units: 5n })).toMatchObject({ status: 'refused', reason: 'wallet_empty' });
    const vm = await w.reserve({ subAccountId: S10, opId: 'call-1-vm', item: 'voice.in', units: 2n, useFloor: true });
    expect(vm).toMatchObject({ status: 'reserved', amount: 30_000n });
    expect(await W.row('A10/S10:slice')).toEqual([-40_000n, 30_000n]);
    expect(await w.settle({ subAccountId: S10, opId: 'call-1-vm', provider: 'twilio', providerRef: 'CA1', reservationId: rid(vm), item: 'voice.in', quantity: 1n, direction: 'inbound' })).toBe('settled');
    expect(await W.row('A10/S10:slice')).toEqual([-25_000n, 0n]);

    W.at('10:10:00');
    expect(await w.charge(text('stop'))).toBe('charged');
    expect(await W.row('A10/S10:slice')).toEqual([-35_000n, 0n]);
    W.at('10:11:00');
    for (let i = 0; i < 97; i++) expect(await w.charge(text(`old-${i}`))).toBe('charged');
    expect(await W.row('A10/S10:slice')).toEqual([-1_005_000n, 0n]);

    W.at('10:21:00');
    expect(await w.reserve({ subAccountId: S10, opId: 'call-2-vm', item: 'voice.in', units: 2n, useFloor: true })).toMatchObject({ status: 'refused' });
    expect(await w.recordWithoutLines({ subAccountId: S10, opId: 'call-2', provider: 'twilio', providerRef: 'CA2', item: 'voice.in', quantity: 0n }, 'rejected')).toBe(true);
    expect(await W.row('A10/S10:slice')).toEqual([-1_005_000n, 0n]);

    W.at('10:30:00');
    expect(await w.topUp({ accountId: W.id('A10'), amount: 20_000_000n, opId: 'topup-10', paymentRef: 'pi_A10_1', actor: owner })).toBe(true);
    expect(await W.row('A10:wallet')).toEqual([18_000_000n, 0n]);
    expect(await W.row('A10/S10:slice')).toEqual([995_000n, 0n]);

    W.at('11:00:00');
    await w.hourCloseAll();
    expect((await W.postings({ kinds: ['charge', 'reserve', 'settle', 'release', 'cost'] })).sort()).toEqual(
      [
        'USD charge sms.in A10/S10:slice -> ours:usage:sms.in 990000',
        'USD reserve voice.in A10/S10:slice -> A10/S10:held 30000',
        'USD settle voice.in A10/S10:held -> ours:usage:voice.in 15000',
        'USD release voice.in A10/S10:held -> A10/S10:slice 15000',
        'USD cost ours:cost:twilio -> owed:twilio 802000',
      ].sort(),
    );
    await W.expectBalances(
      {
        'stripe:ours @USD': -20_000_000n,
        'A10:wallet @USD': 18_000_000n,
        'A10/S10:slice @USD': 995_000n,
        'ours:usage:sms.in @USD': 990_000n,
        'ours:usage:voice.in @USD': 15_000n,
        'ours:cost:twilio @USD': -802_000n,
        'owed:twilio @USD': 802_000n,
      },
      { postedOnly: true },
    );
    await W.invariants();
  });

  it('Example 12: a Sub-account on its own provider key: texts have no Wallet lines, the AI reply is charged', async () => {
    const { w } = await start('2026-11-05', batchMax);
    W.declare('A12', 'S12');
    await w.openAccount({ accountId: W.id('A12') });
    await w.openSubAccount({ accountId: W.id('A12'), subAccountId: W.id('S12') });
    await W.open(w, { 'A12:wallet': 5_000_000n, 'A12/S12:slice': 500_000n });
    const S12 = W.id('S12');
    W.at('10:00:00');
    expect(await w.recordWithoutLines({ subAccountId: S12, opId: 'ue-1201', provider: 'twilio', providerRef: 'SMC1', item: 'sms.in', quantity: 1n }, 'own_key')).toBe(true);
    W.at('10:00:01');
    const r = await w.reserve({ subAccountId: S12, opId: 'ai-1202', item: 'ai', units: 1n });
    expect(await W.row('A12/S12:slice')).toEqual([482_000n, 18_000n]);
    W.at('10:00:03');
    expect(await w.settle({ subAccountId: S12, opId: 'ai-1202', provider: 'vertex', providerRef: null, reservationId: rid(r), item: 'ai', quantity: 4_000n, quantityOut: 300n })).toBe('settled');
    expect(await W.row('A12/S12:slice')).toEqual([497_400n, 0n]);
    W.at('10:00:04');
    expect(await w.recordWithoutLines({ subAccountId: S12, opId: 'ue-1203', provider: 'twilio', providerRef: 'SMC2', item: 'sms.out', quantity: 1n, direction: 'outbound' }, 'own_key')).toBe(true);
    W.at('11:00:00');
    await w.hourCloseAll();
    await W.expectBalances(
      {
        'fixture:opening @USD': -5_500_000n,
        'A12:wallet @USD': 5_000_000n,
        'A12/S12:slice @USD': 497_400n,
        'ours:usage:ai.in @USD': 2_000n,
        'ours:usage:ai.out @USD': 600n,
        'ours:cost:vertex @USD': -1_560n,
        'owed:vertex @USD': 1_560n,
      },
      { postedOnly: true },
    );
    W.onDay(2, '06:00:00');
    const rec = await w.reconcileProvider({ provider: 'twilio', day: '2026-11-05', records: [], opKey: 'rec-12' });
    expect(rec).toEqual({ adjust: 0n, absorbed: 0n, missing: [] });
    await W.invariants();
  });
});
