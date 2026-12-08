// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LockOrderError, Wallet, WalletRefusal, replayAudit, rowCheck, withTx, type Pool, type Tx } from '../src/index.ts';
import { testUrls } from './db.ts';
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

function rid(r: Awaited<ReturnType<Wallet['reserve']>>): string {
  if (r.status !== 'reserved' && r.status !== 'replay') throw new Error(`not reserved: ${r.status}`);
  return r.reservationId;
}

async function oneClient(o: { rebill?: boolean; balances: Record<string, bigint>; batchMax?: number }): Promise<{ w: Wallet; A: string; S: string }> {
  W = await makeWorld(pool, '2026-11-05T10:00:00Z');
  const w = W.wallet({ batchMax: o.batchMax ?? 1 });
  await World.prices(w);
  W.declare('A1', 'S1');
  await w.openAccount({ accountId: W.id('A1'), ...(o.rebill ? { agencyCurrency: 'USD' } : {}) });
  await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1'), ...(o.rebill ? { rebillCurrency: 'USD' } : {}) });
  if (o.rebill) await W.agencyPrices(w, 'A1', 'USD');
  await W.open(w, o.balances, { 'A1/S1:cw': 'A1-USD' });
  return { w, A: W.id('A1'), S: W.id('S1') };
}

describe('disputes', () => {
  it('regression: a won dispute on a platform top-up gives the money back; the Wallet takes it a second time instead', async () => {
    const { w, A } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 100_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    expect(await w.disputeByPayment({ paymentRef: 'pi_1', amount: 100_000_000n, fee: 15_000_000n, opId: 'dp-1' })).toBe('platform');
    expect(await W.row('A1:wallet')).toEqual([0n, 0n]);
    await w.disputeByPayment({ paymentRef: 'pi_1', amount: 100_000_000n, fee: 0n, opId: 'dp-1-won', won: true });
    expect(await W.row('A1:wallet')).toEqual([100_000_000n, 0n]);
  });

  it('regression: a second dispute event for the same client payment takes the money again', async () => {
    const { w, S } = await oneClient({ rebill: true, balances: {} });
    await w.clientTopUp({ subAccountId: S, amount: 50_000_000n, opId: 'ct-1', paymentRef: 'py_1', actor: owner });
    await w.disputeByPayment({ paymentRef: 'py_1', amount: 50_000_000n, fee: 0n, opId: 'evt_created' });
    await w.disputeByPayment({ paymentRef: 'py_1', amount: 50_000_000n, fee: 0n, opId: 'evt_funds_withdrawn' });
    expect(await W.row('A1/S1:cw')).toEqual([0n, 0n]);
  });

  it('regression: a dispute takes more than the payment it disputes', async () => {
    const { w, A } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 10_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    await w.topUp({ accountId: A, amount: 90_000_000n, opId: 'tu-2', paymentRef: 'pi_2', actor: owner });
    await w.disputeByPayment({ paymentRef: 'pi_1', amount: 100_000_000n, fee: 0n, opId: 'dp-1' }).catch(() => 'refused');
    expect((await W.row('A1:wallet'))[0]).toBeGreaterThanOrEqual(90_000_000n);
  });

  it('regression: a won dispute with no dispute before it credits money that was never taken', async () => {
    const { w, S } = await oneClient({ rebill: true, balances: {} });
    await w.clientTopUp({ subAccountId: S, amount: 50_000_000n, opId: 'ct-1', paymentRef: 'py_1', actor: owner });
    await w.disputeByPayment({ paymentRef: 'py_1', amount: 50_000_000n, fee: 0n, opId: 'won-1', won: true }).catch(() => 'refused');
    expect(await W.row('A1/S1:cw')).toEqual([50_000_000n, 0n]);
  });

  it('an unmatched dispute changes no balance and raises an internal alert', async () => {
    const { w } = await oneClient({ balances: { 'A1:wallet': 5_000_000n } });
    const before = await W.balances();
    expect(await w.disputeByPayment({ paymentRef: 'pi_unknown', amount: 1_000_000n, fee: 0n, opId: 'dp-x' })).toBe('unmatched');
    expect(await W.balances()).toEqual(before);
    const a = await pool.query<{ kind: string }>(`select kind from wallet.internal_alert`);
    expect(a.rows).toEqual([{ kind: 'dispute_unmatched' }]);
  });

  it('a replayed dispute event (same id) changes nothing', async () => {
    const { w, A } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 10_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    await w.disputeByPayment({ paymentRef: 'pi_1', amount: 10_000_000n, fee: 1_000_000n, opId: 'dp-1' });
    const b = await W.balances();
    await w.disputeByPayment({ paymentRef: 'pi_1', amount: 10_000_000n, fee: 1_000_000n, opId: 'dp-1' });
    expect(await W.balances()).toEqual(b);
    await W.invariants();
  });
});

describe('refunds: only the Operator\'s legal refund moves money out', () => {
  it('regression: a refund-failed result with no refund asked for mints money into the Account row', async () => {
    const { w, A } = await oneClient({ balances: { 'A1:wallet': 1_000_000n } });
    await w.refundResult({ accountId: A, amount: 500_000_000n, opId: 're_forged', paymentRef: 'pi_any', paid: false }).catch(() => 'refused');
    expect(await W.row('A1:wallet')).toEqual([1_000_000n, 0n]);
  });

  it('regression: a refund-failed result can return more than the refund asked for', async () => {
    const { w, A } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 10_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    await w.refundLegal({ accountId: A, amount: 1_000_000n, opId: 'rf-1', paymentRef: 'pi_1', actor: operator, legalReason: 'court order' });
    await w.refundResult({ accountId: A, amount: 9_000_000n, opId: 'rf-1:failed', paymentRef: 'pi_1', paid: false }).catch(() => 'refused');
    expect((await W.row('A1:wallet'))[0]).toBeLessThanOrEqual(10_000_000n);
  });

  it('regression: the refundable amount ignores a slice below zero, so a refund pays out money already spent', async () => {
    const { w, A, S } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 10_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    for (let i = 0; i < 100; i++) await w.charge({ subAccountId: S, opId: `in-${i}`, provider: 'twilio', providerRef: `SMI${i}`, item: 'sms.in', quantity: 1n });
    expect(await W.row('A1/S1:slice')).toEqual([-1_000_000n, 0n]);
    expect((await w.balance(A)).total).toBe(9_000_000n);
    const r = await w.refundLegal({ accountId: A, amount: 10_000_000n, opId: 'rf-1', paymentRef: 'pi_1', actor: operator, legalReason: 'court order' }).catch((e: unknown) => e);
    expect(r).toBeInstanceOf(WalletRefusal);
    expect((await w.balance(A)).total).toBeGreaterThanOrEqual(0n);
  });

  it('two Operators refunding the same payment at once cannot refund more than it paid', async () => {
    const { w, A } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 10_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    const w2 = W.wallet();
    await w2.reloadPrices();
    const tries = await Promise.allSettled([
      w.refundLegal({ accountId: A, amount: 8_000_000n, opId: 'rf-a', paymentRef: 'pi_1', actor: operator, legalReason: 'order' }),
      w2.refundLegal({ accountId: A, amount: 8_000_000n, opId: 'rf-b', paymentRef: 'pi_1', actor: operator, legalReason: 'order' }),
    ]);
    expect(tries.filter((t) => t.status === 'fulfilled')).toHaveLength(1);
    expect(await W.row('A1:wallet')).toEqual([2_000_000n, 0n]);
    await W.invariants();
  });

  it('a refund never runs while a reservation spends the money: it waits for the slice and counts only what is left', async () => {
    const { w, A, S } = await oneClient({ balances: {} });
    await w.topUp({ accountId: A, amount: 2_000_000n, opId: 'tu-1', paymentRef: 'pi_1', actor: owner });
    const spender = W.wallet({ batchMax: 20 });
    await spender.reloadPrices();
    const spends = Array.from({ length: 40 }, (_, i) => spender.reserve({ subAccountId: S, opId: `s-${i}`, item: 'voice.out', units: 5n }));
    const refund = w.refundLegal({ accountId: A, amount: 2_000_000n, opId: 'rf-all', paymentRef: 'pi_1', actor: operator, legalReason: 'order' }).catch((e: unknown) => e);
    await Promise.all([...spends, refund]);
    const b = await w.balance(A);
    expect(b.accountRow).toBeGreaterThanOrEqual(0n);
    expect(b.slicesAvailable).toBeGreaterThanOrEqual(0n);
    expect(b.total).toBeGreaterThanOrEqual(0n);
    await W.invariants();
  });
});

describe('settlement: once, at the right price, never lost', () => {
  it('usage above its reservation is charged for the rest, raises an internal alert, and is never refused', async () => {
    const { w, S } = await oneClient({ rebill: true, balances: { 'A1/S1:slice': 15_000n, 'A1/S1:cw': 25_000n } });
    const r = await w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n });
    expect(await w.settle({ subAccountId: S, opId: 'op-1', provider: 'twilio', providerRef: 'SM1', reservationId: rid(r), item: 'sms.out', quantity: 3n })).toBe('settled');
    expect(await W.row('A1/S1:slice')).toEqual([-15_000n, 0n]);
    expect(await W.row('A1/S1:cw')).toEqual([-35_000n, 0n]);
    const a = await pool.query<{ kind: string }>(`select kind from wallet.internal_alert`);
    expect(a.rows).toEqual([{ kind: 'usage_over_estimate' }]);
    await W.invariants();
  });

  it('a duplicate callback from another process settles once', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 1_000_000n } });
    const others = [W.wallet(), W.wallet(), W.wallet()];
    for (const o of others) await o.reloadPrices();
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => w.reserve({ subAccountId: S, opId: `op-${i}`, item: 'sms.out', units: 2n })));
    const results = await Promise.all(
      rs.flatMap((r, i) =>
        others.map((o) => o.settle({ subAccountId: S, opId: `op-${i}`, provider: 'twilio', providerRef: `SM${i}`, reservationId: rid(r), item: 'sms.out', quantity: 1n })),
      ),
    );
    expect(results.filter((x) => x === 'settled')).toHaveLength(30);
    expect(results.filter((x) => x === 'replay')).toHaveLength(60);
    expect(await W.row('A1/S1:slice')).toEqual([700_000n, 0n]);
    await W.invariants();
  });

  it('a late callback after the longest hold is charged once at the old price, and its replays change nothing', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 1_000_000n } });
    const r = await w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n });
    await w.markAttempted(S, 'op-1');
    W.at('2026-11-08T10:00:01Z');
    await w.expireDue();
    await w.publishPrices(2, new Date('2026-11-08T00:00:00Z'), { 'sms.out': { price: 11_000n, cost: 8_800n, provider: 'twilio' } });
    const late = { subAccountId: S, opId: 'op-1', provider: 'twilio', providerRef: 'SM1', reservationId: rid(r), item: 'sms.out', quantity: 1n, happenedAt: new Date('2026-11-05T10:00:02Z') };
    const w2 = W.wallet();
    await w2.reloadPrices();
    const res = await Promise.all([w.settle(late), w2.settle(late), w.settle({ ...late, opId: 'other-op' })]);
    expect(res.filter((x) => x === 'charged_late')).toHaveLength(1);
    expect(await W.row('A1/S1:slice')).toEqual([990_000n, 0n]);
    await W.invariants();
  });

  it('extending a settled call reserves nothing', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 1_000_000n } });
    const r = await w.reserve({ subAccountId: S, opId: 'call', item: 'voice.out', units: 5n });
    await w.settle({ subAccountId: S, opId: 'call', provider: 'twilio', providerRef: 'CA1', reservationId: rid(r), item: 'voice.out', quantity: 2n });
    expect(await w.extend({ subAccountId: S, reservationId: rid(r), n: 1, units: 5n })).toBe('closed');
    expect(await W.row('A1/S1:slice')).toEqual([960_000n, 0n]);
  });
});

describe('reservations never outlive their limits', () => {
  it('a batch past its deadline releases its never-attempted members in the transaction that cancels them, and keeps the attempted', async () => {
    const { w, S } = await oneClient({ rebill: true, balances: { 'A1/S1:slice': 1_000_000n, 'A1/S1:cw': 2_000_000n } });
    const b = await w.reserveBatch({ subAccountId: S, opId: 'cmp', item: 'sms.out', units: 10n });
    for (let m = 1; m <= 4; m++) expect(await w.markAttempted(S, Wallet.memberOpId('cmp', m))).toBe(true);
    await w.settle({ subAccountId: S, opId: Wallet.memberOpId('cmp', 1), provider: 'twilio', providerRef: 'SMc1', reservationId: rid(b), item: 'sms.out', quantity: 1n });
    W.at('10:15:01');
    await w.expireDue();
    expect(await W.row('A1/S1:slice')).toEqual([960_000n, 30_000n]);
    expect(await W.row('A1/S1:cw')).toEqual([1_920_000n, 60_000n]);
    for (let m = 5; m <= 10; m++) expect(await w.markAttempted(S, Wallet.memberOpId('cmp', m))).toBe(false);
    W.at('2026-11-08T10:00:01Z');
    await w.expireDue();
    expect(await W.row('A1/S1:slice')).toEqual([1_000_000n - 10_000n, 0n]);
    expect(await W.row('A1/S1:cw')).toEqual([2_000_000n - 20_000n, 0n]);
    await W.invariants();
  });

  it('a worker marking its attempt as the deadline passes either sends with money held or finds itself cancelled', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 1_000_000n } });
    const b = await w.reserveBatch({ subAccountId: S, opId: 'cmp', item: 'sms.out', units: 60n });
    expect(b.status).toBe('reserved');
    W.at('10:15:01');
    const w2 = W.wallet();
    await w2.reloadPrices();
    const marks = Array.from({ length: 60 }, (_, m) => w2.markAttempted(S, Wallet.memberOpId('cmp', m + 1)));
    const [attempted] = await Promise.all([Promise.all(marks), w.expireDue()]);
    const sent = attempted.filter(Boolean).length;
    expect(await W.row('A1/S1:slice')).toEqual([1_000_000n - BigInt(sent) * 10_000n, BigInt(sent) * 10_000n]);
    await W.invariants();
  });
});

describe('crashes inside a Wallet transaction', () => {
  it('a connection killed while it holds the slice applies nothing, and the retry applies once', async () => {
    const { S } = await oneClient({ rebill: true, balances: { 'A1/S1:slice': 1_000_000n, 'A1/S1:cw': 1_000_000n } });
    const w = W.wallet();
    w.pool.on('connect', (client) => client.on('error', () => undefined));
    await w.reloadPrices();
    const admin = new pg.Client({ connectionString: testUrls().admin });
    await admin.connect();
    try {
      w.faults.afterSliceMoves = async () => {
        w.faults = {};
        await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state = 'idle in transaction'`);
      };
      await expect(w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n })).rejects.toThrow();
      expect(await W.row('A1/S1:slice')).toEqual([1_000_000n, 0n]);
      expect(await W.row('A1/S1:cw')).toEqual([1_000_000n, 0n]);
      expect(await w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved' });
      expect(await w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n })).toMatchObject({ status: 'replay' });
      expect(await W.row('A1/S1:slice')).toEqual([990_000n, 10_000n]);
      await W.invariants();
    } finally {
      await admin.end();
    }
  });

  it('Trace 5: a database abort after the batch slice update is retried whole under the same id, and a lost reply replays', async () => {
    const { w, S } = await oneClient({ rebill: true, balances: { 'A1/S1:slice': 20_000_000n, 'A1/S1:cw': 40_000_000n } });
    let aborts = 0;
    w.faults.afterBatchSliceUpdate = () => {
      if (aborts++ === 0) throw Object.assign(new Error('serialization failure'), { code: '40001' });
    };
    const r = await w.reserveBatch({ subAccountId: S, opId: 'cmp-9:batch-7', item: 'sms.out', units: 1000n });
    expect(r).toMatchObject({ status: 'reserved', units: 1000n });
    expect(aborts).toBe(2);
    w.faults = {};
    expect(await w.reserveBatch({ subAccountId: S, opId: 'cmp-9:batch-7', item: 'sms.out', units: 1000n })).toMatchObject({ status: 'replay', units: 1000n, amount: 10_000_000n });
    expect(await W.postings()).toHaveLength(2);
    const permits = await pool.query<{ n: number }>(`select count(*)::int as n from wallet.permit`);
    expect(permits.rows[0]?.n).toBe(1000);
    expect(await W.row('A1/S1:slice')).toEqual([10_000_000n, 10_000_000n]);
    await W.invariants();
  });

  it('regression: a campaign batch retried while the first copy is still committing throws instead of replaying', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 20_000_000n } });
    const w2 = W.wallet();
    await w2.reloadPrices();
    const holder = new pg.Client({ connectionString: testUrls().migrator });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query(`select 1 from wallet.balance_row where kind = 'slice' for update`);
      const a = w.reserveBatch({ subAccountId: S, opId: 'cmp:batch-1', item: 'sms.out', units: 100n });
      const b = w2.reserveBatch({ subAccountId: S, opId: 'cmp:batch-1', item: 'sms.out', units: 100n });
      await new Promise((r) => setTimeout(r, 300));
      await holder.query('commit');
      const res = await Promise.allSettled([a, b]);
      expect(res.map((x) => (x.status === 'fulfilled' ? x.value.status : 'threw')).sort()).toEqual(['replay', 'reserved']);
    } finally {
      await holder.end();
    }
    expect(await W.row('A1/S1:slice')).toEqual([19_000_000n, 1_000_000n]);
  });
});

describe('usage we started is reserved first', () => {
  it('regression: an outbound send can be charged with no reservation, and the replay audit does not see it', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 5_000n } });
    const r = await w.charge({ subAccountId: S, opId: 'out-1', provider: 'twilio', providerRef: 'SMO1', item: 'sms.out', quantity: 100n, direction: 'outbound' }).catch((e: unknown) => e);
    const audit = await replayAudit(pool);
    expect(r instanceof Error || !audit.ok).toBe(true);
  });
});

describe('the lock order', () => {
  it('Trace 4: the harness refuses a slice before the Account row, and in Postgres that shape deadlocks against a refill', async () => {
    const { w, A, S } = await oneClient({ balances: { 'A1:wallet': 10_000_000n } });
    await expect(
      withTx(pool, (tx: Tx) => {
        tx.touch('slice', S);
        tx.touch('account', A);
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(LockOrderError);
    await expect(
      withTx(pool, (tx: Tx) => {
        tx.touch('sub_wallet', S);
        tx.touch('slice', S);
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(LockOrderError);
    const before = await W.deadlocks();
    const c1 = new pg.Client({ connectionString: testUrls().migrator });
    const c2 = new pg.Client({ connectionString: testUrls().migrator });
    await c1.connect();
    await c2.connect();
    try {
      await c1.query('begin');
      await c2.query('begin');
      await c1.query(`select 1 from wallet.balance_row where kind = 'slice' for update`);
      await c2.query(`select 1 from wallet.balance_row where kind = 'account' for update`);
      const r = await Promise.allSettled([
        c1.query(`select 1 from wallet.balance_row where kind = 'account' for update`),
        c2.query(`select 1 from wallet.balance_row where kind = 'slice' for update`),
      ]);
      expect(r.filter((x) => x.status === 'rejected')).toHaveLength(1);
    } finally {
      await c1.query('rollback').catch(() => undefined);
      await c2.query('rollback').catch(() => undefined);
      await c1.end();
      await c2.end();
    }
    expect(await W.deadlocks()).toBe(before + 1);
    void w;
  });
});

describe('the replay audit and the row check can fail', () => {
  it('flag a reservation past its limit, a lost update, a change with no cause, and a row off its ledger', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 10_000n } });
    await w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n });
    expect((await replayAudit(pool)).ok).toBe(true);
    expect((await rowCheck(pool)).ok).toBe(true);
    await pool.query(`update wallet.balance_row set available = available - 10000, reserved = reserved + 10000, cause = 'reserve' where kind = 'slice'`);
    const a1 = await replayAudit(pool);
    expect(a1.violations.some((v) => v.includes('past its limit'))).toBe(true);
    expect((await rowCheck(pool)).ok).toBe(false);
    await pool.query(`update wallet.balance_row set available = available + 1 where kind = 'slice'`);
    expect((await replayAudit(pool)).violations.some((v) => v.includes('names no cause'))).toBe(true);
    await pool.query(
      `insert into wallet.row_change (row_id, kind, cause, available_before, available_after, reserved_before, reserved_after, floor, inbound_limit, paused)
       select id, kind, 'release', 999, 1000, 0, 0, floor, inbound_limit, paused from wallet.balance_row where kind = 'slice'`,
    );
    expect((await replayAudit(pool)).violations.some((v) => v.includes('but the row was'))).toBe(true);
  });
});

describe('Account boundaries', () => {
  it('a refill names its Account: another Account cannot fund or drain this Sub-account', async () => {
    W = await makeWorld(pool, '2026-11-05T10:00:00Z');
    const w = W.wallet();
    await World.prices(w);
    W.declare('A1', 'S1', 'A2', 'S2');
    for (const [a, s] of [['A1', 'S1'], ['A2', 'S2']] as const) {
      await w.openAccount({ accountId: W.id(a) });
      await w.openSubAccount({ accountId: W.id(a), subAccountId: W.id(s) });
    }
    await W.open(w, { 'A1:wallet': 10_000_000n, 'A2:wallet': 10_000_000n });
    const before = await W.balances();
    await w.refill(W.id('A2'), W.id('S1'), null).catch(() => 'refused');
    await w.refill(W.id('A1'), W.id('S2'), 5_000_000n).catch(() => 'refused');
    expect(await W.balances()).toEqual(before);
    await W.invariants();
  });

  it('regression: an Account rebilling in two currencies prices one Sub-account Wallet with the other currency\'s price', async () => {
    W = await makeWorld(pool, '2026-11-05T10:00:00Z');
    const w = W.wallet();
    await World.prices(w);
    W.declare('A1', 'S1', 'S2');
    await w.openAccount({ accountId: W.id('A1'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1'), rebillCurrency: 'USD' });
    const from = new Date('2026-01-01T00:00:00Z');
    try {
      await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S2'), rebillCurrency: 'EUR' });
      await w.setAgencyPrice(W.id('A1'), 'USD', 'sms.out', 20_000n, from);
      await w.setAgencyPrice(W.id('A1'), 'EUR', 'sms.out', 18_000n, from);
    } catch (e) {
      if (e instanceof WalletRefusal) return;
      throw e;
    }
    await W.open(w, { 'A1/S1:slice': 1_000_000n, 'A1/S2:slice': 1_000_000n, 'A1/S1:cw': 1_000_000n, 'A1/S2:cw': 1_000_000n }, { 'A1/S1:cw': 'A1-USD', 'A1/S2:cw': 'A1-EUR' });
    const usd = await w.reserve({ subAccountId: W.id('S1'), opId: 'op-usd', item: 'sms.out', units: 1n }).catch(() => null);
    if (usd !== null) expect(usd).toMatchObject({ status: 'reserved', subAmount: 20_000n });
  });
});

describe('refusals only when the money is not there', () => {
  it('regression: a campaign batch is refused while the Account row still covers part of it', async () => {
    const { w, S } = await oneClient({ balances: { 'A1:wallet': 60_000n } });
    const r = await w.reserveBatch({ subAccountId: S, opId: 'cmp:batch-1', item: 'sms.out', units: 33n });
    expect(r).toMatchObject({ status: 'reserved', units: 6n });
  });

  it('a single text in the same state is covered by a refill', async () => {
    const { w, S } = await oneClient({ balances: { 'A1:wallet': 60_000n } });
    expect(await w.reserve({ subAccountId: S, opId: 'op-1', item: 'sms.out', units: 1n })).toMatchObject({ status: 'reserved' });
  });
});

describe('a reservation retried under the same id from another process', () => {
  it('replays when it runs while the first copy is still committing, and reserves once', async () => {
    const { w, S } = await oneClient({ balances: { 'A1/S1:slice': 1_000_000n } });
    const w2 = W.wallet();
    await w2.reloadPrices();
    const holder = new pg.Client({ connectionString: testUrls().migrator });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query(`select 1 from wallet.balance_row where kind = 'slice' for update`);
      const a = w.reserve({ subAccountId: S, opId: 'send-1', item: 'sms.out', units: 1n });
      const b = w2.reserve({ subAccountId: S, opId: 'send-1', item: 'sms.out', units: 1n });
      await new Promise((r) => setTimeout(r, 300));
      await holder.query('commit');
      const res = await Promise.allSettled([a, b]);
      expect(res.map((x) => (x.status === 'fulfilled' ? x.value.status : `threw ${String(x.reason)}`)).sort()).toEqual(['replay', 'reserved']);
    } finally {
      await holder.end();
    }
    expect(await W.row('A1/S1:slice')).toEqual([990_000n, 10_000n]);
  });
});
