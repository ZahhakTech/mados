// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { USD, Wallet, code, defaultConfig, makePool, type Pool } from '@mados/wallet';
import type { Harness } from '../src/index.ts';
import { OWNER, readyToText } from '../test/attack-bulk-send.ts';
import { bootRecords } from '../test/attack-records.ts';
import { lanes, note, ok, requireTestMachine, rest, seedAcme } from './seed.ts';

const TEXTS = 30_000;
const OTHERS = 299;
const IDLE = 50;
const MIN = 60_000;

let h: Harness;
let pool: Pool;
let w: Wallet;
let harbor = '';
let active: string[] = [];
let idle: string[] = [];
let started: Date;
let smsPrice = 0n;
let normalSpend = 0n;
let openingTotal = 0n;
const paid = { texts: 0, calls: 0, extensions: 0, replies: 0 };
let job: { status: string; done: number; failed: number; notStarted: number; waitingFor?: { kind: string } | null } | undefined;

async function runNormalHour(start: number): Promise<void> {
  let now = start;
  const normal = new Wallet(pool, defaultConfig(() => now));
  await normal.reloadPrices();
  const calls = new Map<string, string>();
  const reserve = async (subAccountId: string, opId: string, item: string, units: bigint) => {
    const held = await normal.reserve({ subAccountId, opId, item, units });
    if (held.status === 'refused') throw new Error(`${opId} refused: ${held.reason}`);
    expect(held.status, opId).toBe('reserved');
    return held.reservationId;
  };
  for (let minute = 0; minute < 60; minute++) {
    now = start + minute * MIN;
    await lanes(active.length, 12, async (i) => {
      const sub = active[i];
      if (!sub) throw new Error(`Missing active business ${i}`);
      if (minute % 2 === 0) {
        const opId = `hour-sms-${sub}-${minute}`;
        const reservationId = await reserve(sub, opId, 'sms.out', 1n);
        expect(await normal.settle({ subAccountId: sub, opId, reservationId, item: 'sms.out', quantity: 1n, provider: 'carrier', providerRef: opId })).toBe('settled');
        paid.texts++;
      }
      if (minute % 3 === 0) {
        const opId = `hour-ai-${sub}-${minute}`;
        const reservationId = await reserve(sub, opId, 'ai', 1n);
        expect(await normal.settle({ subAccountId: sub, opId, reservationId, item: 'ai', quantity: 6_000n, quantityOut: 1_000n, provider: 'model', providerRef: null })).toBe('settled');
        paid.replies++;
      }
      const opId = `hour-call-${sub}`;
      if (minute === 20) calls.set(sub, await reserve(sub, opId, 'voice.out', 5n));
      if (minute === 25 || minute === 30) {
        const reservationId = calls.get(sub);
        if (!reservationId) throw new Error(`Missing reservation for ${opId}`);
        if (minute === 25) {
          expect(await normal.extend({ subAccountId: sub, reservationId, n: 1, units: 5n })).toBe('extended');
          paid.extensions++;
        } else {
          expect(await normal.settle({ subAccountId: sub, opId, reservationId, item: 'voice.out', quantity: 10n, provider: 'carrier', providerRef: opId })).toBe('settled');
          paid.calls++;
        }
      }
    });
  }
}

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords({ engine: true, wallet: { limits: { topUpDaily: 100_000_000_000n } } });
  const seeded = await seedAcme(h, { contacts: TEXTS, companies: 0, linked: 0, valued: 0 });
  note(`SCALE seed: ${TEXTS} Contacts in ${seeded.seconds} s`);
  await readyToText(h, 200_000_000);
  const settings = ok<{ automaticLookups: boolean }>(await rest(h, 'Acme Admin').call('phone-settings.update', { automaticLookups: false }), 'configuring the SMS-only campaign');
  expect(settings.automaticLookups).toBe(false);
  harbor = h.world.account('Harbor').id;
  const acme = h.world.subAccount('Acme').id;
  const others = h.world.subAccounts.filter((s) => s.accountId === harbor && s.id !== acme).map((s) => s.id);
  const missing = OTHERS - others.length;
  const made: string[] = [];
  await lanes(missing, 16, async (i) => {
    const out = ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: `Slice ${String(i).padStart(3, '0')}`, timeZone: 'Europe/London' }), `creating Sub-account ${i}`);
    made[i] = out.id;
  });
  const all = [...others, ...made].slice(0, OTHERS);
  active = all.slice(0, OTHERS - IDLE);
  idle = all.slice(OTHERS - IDLE);

  pool = makePool(h.database.migrator, 12);
  w = new Wallet(pool, { ...defaultConfig(() => h.clock.now()), fixtures: true });
  await w.reloadPrices();
  await w.openAccount({ accountId: harbor });
  const now = h.clock.now();
  smsPrice = await w.estimate(acme, 'sms.out', 1n);
  const slice = 100n * smsPrice;
  const row = 20_000n * smsPrice;
  normalSpend = 30n * smsPrice + await w.estimate(acme, 'voice.out', 10n)
    + 20n * (await w.estimate(acme, 'ai.in', 6_000n) + await w.estimate(acme, 'ai.out', 1_000n));
  for (const sub of [acme, ...all]) {
    await w.openSubAccount({ accountId: harbor, subAccountId: sub });
    const accountCode = code.slice(harbor, sub);
    const current = await w.row(accountCode);
    if (!current) throw new Error(`No slice for ${sub}`);
    const lastSpendAt = new Date(now - (idle.includes(sub) ? 40 : 5) * MIN);
    await w.opening(USD, accountCode, slice - current.available, { lastSpendAt });
  }
  const current = await w.row(code.wallet(harbor));
  if (!current) throw new Error("Harbor's Wallet has no row");
  await w.opening(USD, code.wallet(harbor), row - current.available);
  openingTotal = row + BigInt(OTHERS + 1) * slice;
  expect((await w.balance(harbor)).total).toBe(openingTotal);
  started = new Date();
  note(`SCALE slices: Acme plus ${all.length} others, ${active.length} active and ${idle.length} idle; ${slice} micros per slice, ${row} in Harbor, ${smsPrice} per SMS`);

  const sam = rest(h, 'Sam');
  const list = ok<{ id: string }>(await sam.call('records.smart-lists.save', { name: 'Slice send', filter: { field: 'email', op: 'contains', value: '@mail' } }), 'saving the smart list');
  const send = ok<{ id: string; total: number }>(await sam.call('records.bulk.start', { kind: 'contact', selection: { smartListId: list.id }, action: { type: 'send', channel: 'sms', body: 'Our spring sale starts today' } }), 'starting the send');
  if (send.total !== TEXTS) throw new Error(`the smart list fixed ${send.total} recipients, not ${TEXTS}`);
  await Promise.all([runNormalHour(now), (async () => {
    for (let waited = 0; waited < 40 * MIN; waited += 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      job = ok<NonNullable<typeof job>>(await sam.call('records.bulk.get', { id: send.id }), 'reading the send');
      if (job.status === 'finished' || job.status === 'cancelled') break;
      if (job.waitingFor?.kind === 'wallet' && (await w.row(code.slice(harbor, acme)))?.reserved === 0n) break;
    }
  })()]);
  note(`SCALE slices: Acme's send ${job?.status} (${job?.waitingFor?.kind}), ${job?.done} sent, ${job?.failed} failed, ${job?.notStarted} not started; active businesses settled ${JSON.stringify(paid)}`);
}, 90 * MIN);

afterAll(async () => {
  await pool?.end();
  await h?.close();
}, 10 * MIN);

async function journal(): Promise<{ sub: string | null; kind: string; cause: string; after: string; txid: string }[]> {
  const { rows } = await pool.query<{ sub: string | null; kind: string; cause: string; after: string; txid: string }>(
    `SELECT b.sub_account_id::text AS sub, b.kind, c.cause, c.available_after::text AS after, c.txid::text AS txid
       FROM wallet.row_change c JOIN wallet.balance_row b ON b.id = c.row_id
      WHERE b.account_id = $1 AND c.at >= $2 ORDER BY c.seq`,
    [harbor, started],
  );
  return rows;
}

describe('Acme drains Harbor with a 30,000-text send while 249 others spend their normal hour and 50 sit idle', { timeout: 30 * MIN }, () => {
  it('wallet.slice.refill.ac3: the refill takes back all 50 idle slices in one change', async () => {
    const returns = (await journal()).filter((c) => c.kind === 'slice' && c.sub !== null && idle.includes(c.sub) && /return/.test(c.cause));
    expect({ slices: new Set(returns.map((c) => c.sub)).size, changes: new Set(returns.map((c) => c.txid)).size }).toEqual({ slices: IDLE, changes: 1 });
  });

  it('wallet.slice.refill.ac3: no active slice is touched', async () => {
    const taken = (await journal()).filter((c) => c.kind === 'slice' && c.sub !== null && active.includes(c.sub) && /return/.test(c.cause));
    expect(taken.map((c) => `${c.sub}: ${c.cause}`)).toEqual([]);
  });

  it('wallet.slice.refill.ac3: the 249 active Sub-accounts finish their hour unaffected', async () => {
    expect(paid).toEqual({ texts: 249 * 30, calls: 249, extensions: 249, replies: 249 * 20 });
    for (const sub of active) {
      expect(await w.row(code.slice(harbor, sub)), sub).toEqual({ available: 100n * smsPrice - normalSpend, reserved: 0n });
    }
  });

  it('wallet.slice.refill.ac3: no row goes below zero', async () => {
    const below = (await journal()).filter((c) => BigInt(c.after) < 0n);
    expect(below.slice(0, 10).map((c) => `${c.kind} ${c.sub ?? 'Harbor'}: ${c.after} (${c.cause})`)).toEqual([]);
  });

  it("Acme's send drained Harbor's row", async () => {
    const balance = await w.balance(harbor);
    note(`SCALE wallet at rest: Harbor row ${balance.accountRow}, slices available ${balance.slicesAvailable}, held ${balance.reserved}, total ${balance.total} micros`);
    expect(job).toMatchObject({ status: 'waiting', waitingFor: { kind: 'wallet' }, failed: 0 });
    const funded = 20_000 + (1 + IDLE) * 100;
    expect(job?.done).toBe(funded);
    expect(job?.notStarted).toBe(TEXTS - funded);
    expect(balance.accountRow).toBe(0n);
    expect(balance.reserved).toBe(0n);
    expect(balance.total).toBe(openingTotal - BigInt(funded) * smsPrice - BigInt(active.length) * normalSpend);
  });
});
