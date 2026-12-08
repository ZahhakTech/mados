// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Wallet, defaultConfig, makePool } from '../../src/index.ts';

type Args = { url: string; sub?: string; subs?: string[]; units?: number; lanes?: number; accountId?: string; idleMs?: number };

const [mode, raw] = process.argv.slice(2);
const args = JSON.parse(raw ?? '{}') as Args;

function wallet(poolSize: number): Wallet {
  return new Wallet(makePool(args.url, poolSize), { ...defaultConfig(), idleMs: args.idleMs ?? defaultConfig().idleMs });
}

const stats = { reserved: 0, refused: 0, refusals: {} as Record<string, number>, settled: 0, batches: 0, units: 0, errors: 0, firstError: '', ms: 0 };
const started = Date.now();
function failed(e: unknown): void {
  stats.errors++;
  if (!stats.firstError) stats.firstError = e instanceof Error ? `${e.message} ${(e as { code?: string }).code ?? ''}` : String(e);
}
function refused(reason: string): void {
  stats.refused++;
  stats.refusals[reason] = (stats.refusals[reason] ?? 0) + 1;
}

async function busy(w: Wallet): Promise<void> {
  const sub = args.sub ?? '';
  for (let k = 1; ; k++) {
    const opId = `cmp-9:batch-${k}`;
    let r;
    try {
      r = await w.reserveBatch({ subAccountId: sub, opId, item: 'sms.out', units: BigInt(args.units ?? 1000) });
    } catch (e) {
      failed(e);
      return;
    }
    if (r.status === 'refused') {
      refused(r.reason);
      return;
    }
    stats.batches++;
    stats.units += Number(r.units);
    const res = await Promise.allSettled(
      Array.from({ length: Number(r.units) }, (_, m) =>
        w.settle({ subAccountId: sub, opId: Wallet.memberOpId(opId, m + 1), provider: 'twilio', providerRef: `SM9-${k}-${m + 1}`, reservationId: r.reservationId, item: 'sms.out', quantity: 1n }),
      ),
    );
    for (const x of res) {
      if (x.status === 'rejected') failed(x.reason);
      else stats.settled++;
    }
  }
}

async function normal(w: Wallet): Promise<void> {
  const subs = [...(args.subs ?? [])];
  const one = async (s: string, opId: string, item: string, units: bigint, settle: (id: string) => Promise<unknown>) => {
    const r = await w.reserve({ subAccountId: s, opId, item, units });
    if (r.status === 'refused') return refused(r.reason);
    stats.reserved++;
    await w.markAttempted(s, opId);
    await settle(r.reservationId);
    stats.settled++;
  };
  const lane = async (): Promise<void> => {
    for (let s = subs.shift(); s !== undefined; s = subs.shift()) {
      const sub = s;
      try {
        await Promise.all(Array.from({ length: 30 }, (_, i) =>
          one(sub, `${sub}-sms-${i}`, 'sms.out', 1n, (id) => w.settle({ subAccountId: sub, opId: `${sub}-sms-${i}`, provider: 'twilio', providerRef: `SM${sub}-${i}`, reservationId: id, item: 'sms.out', quantity: 1n })),
        ));
        await one(sub, `${sub}-call`, 'voice.out', 5n, async (id) => {
          if ((await w.extend({ subAccountId: sub, reservationId: id, n: 1, units: 5n })) !== 'extended') refused('extension');
          await w.settle({ subAccountId: sub, opId: `${sub}-call`, provider: 'twilio', providerRef: `CA${sub}`, reservationId: id, item: 'voice.out', quantity: 10n });
        });
        await Promise.all(Array.from({ length: 20 }, (_, i) =>
          one(sub, `${sub}-ai-${i}`, 'ai', 1n, (id) => w.settle({ subAccountId: sub, opId: `${sub}-ai-${i}`, provider: 'vertex', providerRef: null, reservationId: id, item: 'ai', quantity: 6_000n, quantityOut: 1_000n })),
        ));
      } catch (e) {
        failed(e);
      }
    }
  };
  await Promise.all(Array.from({ length: args.lanes ?? 8 }, lane));
}

async function jobs(w: Wallet): Promise<void> {
  let stop = false;
  process.on('SIGTERM', () => (stop = true));
  const extra = { sweeps: 0, returned: 0n, closes: 0 };
  while (!stop) {
    try {
      extra.returned += await w.returnIdle(args.accountId ?? '');
      extra.sweeps++;
      extra.closes += await w.hourCloseAll(args.accountId ?? '');
      await w.expireDue();
    } catch (e) {
      failed(e);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  Object.assign(stats, { sweeps: extra.sweeps, returned: extra.returned.toString(), closes: extra.closes });
}

const run = mode === 'busy' ? busy : mode === 'normal' ? normal : mode === 'jobs' ? jobs : null;
if (!run) throw new Error(`unknown mode ${String(mode)}`);
const w = wallet(mode === 'normal' ? 10 : 6);
await w.reloadPrices();
await run(w);
await w.pool.end();
stats.ms = Date.now() - started;
process.stdout.write(`${JSON.stringify(stats)}\n`);
