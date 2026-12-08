// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Wallet, type Pool } from '../src/index.ts';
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

const ownCarrier = (provider: string): boolean => provider !== 'twilio';

async function start(batchMax: number): Promise<Wallet> {
  W = await makeWorld(pool, '2026-11-23T09:00:00Z');
  const w = W.wallet({ batchMax, boughtFromUs: ownCarrier });
  await World.prices(w);
  return w;
}

function rid(r: Awaited<ReturnType<Wallet['reserve']>>): string {
  if (r.status !== 'reserved' && r.status !== 'replay') throw new Error(`not reserved: ${r.status}`);
  return r.reservationId;
}

describe.each([1, 50])('usage not bought from us, batchMax %i', (batchMax) => {
  it('goes on an empty Wallet with nothing held or paid on the slice, and the models are still refused', async () => {
    const w = await start(batchMax);
    W.declare('A1', 'S1');
    await w.openAccount({ accountId: W.id('A1') });
    await w.openSubAccount({ accountId: W.id('A1'), subAccountId: W.id('S1') });
    const S1 = W.id('S1');

    W.at('10:00:00');
    const text = await w.reserve({ subAccountId: S1, opId: 'op-1', item: 'sms.out', units: 2n });
    expect(text).toMatchObject({ status: 'reserved', amount: 0n, subAmount: 0n });
    expect(await w.markAttempted(S1, 'op-1')).toBe(true);
    expect(await w.settle({ subAccountId: S1, opId: 'op-1', provider: 'twilio', providerRef: 'SM1', reservationId: rid(text), item: 'sms.out', quantity: 2n })).toBe('settled');

    const batch = await w.reserveBatch({ subAccountId: S1, opId: 'cmp-1', item: 'sms.out', units: 5n });
    expect(batch).toMatchObject({ status: 'reserved', units: 5n, amount: 0n });
    expect(await w.settle({ subAccountId: S1, opId: Wallet.memberOpId('cmp-1', 1), provider: 'twilio', providerRef: 'SM2', reservationId: rid(batch), item: 'sms.out', quantity: 1n })).toBe('settled');

    expect(await w.charge({ subAccountId: S1, opId: 'in-1', provider: 'twilio', providerRef: 'SM3', direction: 'inbound', item: 'sms.in', quantity: 1n })).toBe('charged');
    expect(await w.settle({ subAccountId: S1, opId: 'late-1', provider: 'twilio', providerRef: 'CA1', reservationId: null, item: 'voice.out', quantity: 3n })).toBe('charged_late');

    const ai = await w.reserve({ subAccountId: S1, opId: 'op-ai', item: 'ai', units: 1n });
    expect(ai).toMatchObject({ status: 'refused', reason: 'wallet_empty' });

    expect(await W.row('A1/S1:slice')).toEqual([0n, 0n]);
    expect(await W.row('A1:wallet')).toEqual([0n, 0n]);
    const deferred = await W.pool.query('select 1 from wallet.deferred_charge where sub_account_id = $1', [S1]);
    expect(deferred.rows).toEqual([]);

    W.at('11:00:00');
    await w.hourCloseAll();
    expect(await W.postings()).toEqual(['USD cost ours:cost:twilio -> owed:twilio 74000']);
    await W.invariants();
  });

  it('still holds and charges a rebilled Sub-account Wallet, refusing what it cannot cover', async () => {
    const w = await start(batchMax);
    W.declare('A2', 'S2');
    await w.openAccount({ accountId: W.id('A2'), agencyCurrency: 'USD' });
    await w.openSubAccount({ accountId: W.id('A2'), subAccountId: W.id('S2'), rebillCurrency: 'USD' });
    await W.agencyPrices(w, 'A2', 'USD', { 'sms.out': 20_000n });
    await W.open(w, { 'A2/S2:cw': 30_000n }, { 'A2/S2:cw': 'A2-USD' });
    const S2 = W.id('S2');

    W.at('10:00:00');
    const short = await w.reserve({ subAccountId: S2, opId: 'op-2', item: 'sms.out', units: 2n });
    expect(short).toMatchObject({ status: 'refused', reason: 'client_wallet_empty' });
    const one = await w.reserve({ subAccountId: S2, opId: 'op-3', item: 'sms.out', units: 1n });
    expect(one).toMatchObject({ status: 'reserved', amount: 0n, subAmount: 20_000n });
    expect(await W.row('A2/S2:cw')).toEqual([10_000n, 20_000n]);
    expect(await w.settle({ subAccountId: S2, opId: 'op-3', provider: 'twilio', providerRef: 'SM4', reservationId: rid(one), item: 'sms.out', quantity: 1n })).toBe('settled');
    expect(await W.row('A2/S2:cw')).toEqual([10_000n, 0n]);
    expect(await W.row('A2/S2:slice')).toEqual([0n, 0n]);

    W.at('11:00:00');
    await w.hourCloseAll();
    expect((await W.postings()).sort()).toEqual(
      ['A2-USD reserve sms.out A2/S2:cw -> A2/S2:cw-held 20000', 'A2-USD settle sms.out A2/S2:cw-held -> A2:rebill:sms.out 20000', 'USD cost ours:cost:twilio -> owed:twilio 8000'].sort(),
    );
    await W.invariants();
  });
});
