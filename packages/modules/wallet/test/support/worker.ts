// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { Wallet, makePool, type WalletConfig } from '../../src/index.ts';

type Args = { url: string; admin?: string; subs?: string[]; sub?: string; accountId?: string; ops?: number; lanes?: number; seed?: number; ms?: number; batchMax?: number; operator?: boolean };

const [mode, raw] = process.argv.slice(2);
const args = JSON.parse(raw ?? '{}') as Args;

function config(batchMax: number): WalletConfig {
  return {
    clock: () => new Date(),
    refill: { kind: 'fixed', chunk: 50_000n },
    idleMs: 200,
    deadlineMs: 15 * 60_000,
    longestHoldMs: 72 * 3_600_000,
    ai: { loops: 3, inTokens: 8_000, outTokens: 1_000 },
    sliceFloor: -1_000_000n,
    subFloor: -1_000_000n,
    inboundAllowance: 1_000_000n,
    batchMax,
    currencyDecimals: 2,
  };
}

let state = args.seed ?? 1;
function rand(n: number): number {
  state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
  return state % n;
}

async function spend(): Promise<void> {
  const pool = makePool(args.url, 8);
  const w = new Wallet(pool, config(args.batchMax ?? 20));
  await w.reloadPrices();
  const subs = args.subs ?? [];
  const tag = `${process.pid}`;
  const stats = { reserved: 0, refused: 0, settled: 0, batches: 0, extended: 0, errors: 0, firstError: '' };
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < (args.ops ?? 100)) {
      const i = next++;
      const sub = subs[rand(subs.length)] ?? '';
      const op = `${tag}-${i}`;
      try {
        const kind = rand(10);
        if (kind < 6) {
          const units = BigInt(1 + rand(3));
          const r = await w.reserve({ subAccountId: sub, opId: op, item: 'sms.out', units });
          if (r.status === 'refused') {
            stats.refused++;
            continue;
          }
          stats.reserved++;
          await w.markAttempted(sub, op);
          await w.settle({ subAccountId: sub, opId: op, provider: 'twilio', providerRef: `SM${op}`, reservationId: r.reservationId, item: 'sms.out', quantity: BigInt(rand(Number(units) + 1)) });
          stats.settled++;
        } else if (kind < 8) {
          const r = await w.reserve({ subAccountId: sub, opId: op, item: 'voice.out', units: 5n });
          if (r.status === 'refused') {
            stats.refused++;
            continue;
          }
          stats.reserved++;
          await w.markAttempted(sub, op);
          const longer = (await w.extend({ subAccountId: sub, reservationId: r.reservationId, n: 1, units: 5n })) === 'extended';
          if (longer) stats.extended++;
          await w.settle({ subAccountId: sub, opId: op, provider: 'twilio', providerRef: `CA${op}`, reservationId: r.reservationId, item: 'voice.out', quantity: BigInt(1 + rand(longer ? 10 : 5)) });
          stats.settled++;
        } else {
          const r = await w.reserveBatch({ subAccountId: sub, opId: op, item: 'sms.out', units: 8n });
          if (r.status === 'refused') {
            stats.refused++;
            continue;
          }
          stats.batches++;
          await Promise.all(
            Array.from({ length: Number(r.units) }, (_, m) =>
              w.settle({ subAccountId: sub, opId: Wallet.memberOpId(op, m + 1), provider: 'twilio', providerRef: `SM${op}:${m + 1}`, reservationId: r.reservationId, item: 'sms.out', quantity: BigInt(rand(2)) }),
            ),
          );
        }
      } catch (e) {
        stats.errors++;
        if (!stats.firstError) stats.firstError = String(e);
      }
    }
  };
  await Promise.all(Array.from({ length: args.lanes ?? 8 }, lane));
  await pool.end();
  process.stdout.write(`${JSON.stringify(stats)}\n`);
}

async function jobs(): Promise<void> {
  const pool = makePool(args.url, 4);
  const w = new Wallet(pool, config(1));
  await w.reloadPrices();
  const stop = Date.now() + (args.ms ?? 2000);
  const stats = { sweeps: 0, returned: '0', closes: 0, refunds: 0, errors: 0, firstError: '' };
  let returned = 0n;
  let k = 0;
  while (Date.now() < stop) {
    try {
      returned += await w.returnIdle(args.accountId ?? '');
      stats.sweeps++;
      for (const s of args.subs ?? []) stats.closes += await w.hourClose(s);
      await w.expireDue();
      if (args.operator && k++ % 5 === 0) {
        await w
          .refundLegal({ accountId: args.accountId ?? '', amount: 10_000n, opId: `rf-${process.pid}-${k}`, paymentRef: 'pi_load', actor: { kind: 'operator', id: 'op' }, legalReason: 'order' })
          .then(() => stats.refunds++)
          .catch((e: unknown) => {
            if (!(e instanceof Error && e.name === 'WalletRefusal')) throw e;
          });
      }
    } catch (e) {
      stats.errors++;
      if (!stats.firstError) stats.firstError = String(e);
    }
  }
  stats.returned = returned.toString();
  await pool.end();
  process.stdout.write(`${JSON.stringify(stats)}\n`);
}

async function killOwnConnection(): Promise<void> {
  const pool = makePool(args.url, 2);
  const w = new Wallet(pool, config(1));
  await w.reloadPrices();
  const admin = new pg.Client({ connectionString: args.admin ?? '' });
  await admin.connect();
  w.faults.afterSliceMoves = async () => {
    w.faults = {};
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state = 'idle in transaction'`);
  };
  let threw = false;
  try {
    await w.reserve({ subAccountId: args.sub ?? '', opId: 'killed-op', item: 'sms.out', units: 1n });
  } catch {
    threw = true;
  }
  await new Promise((r) => setTimeout(r, 200));
  const again = await w.reserve({ subAccountId: args.sub ?? '', opId: 'killed-op', item: 'sms.out', units: 1n });
  await admin.end();
  await pool.end();
  process.stdout.write(`${JSON.stringify({ threw, again: again.status })}\n`);
}

const run = mode === 'spend' ? spend : mode === 'jobs' ? jobs : mode === 'kill-own-connection' ? killOwnConnection : null;
if (!run) throw new Error(`unknown mode ${String(mode)}`);
await run();
