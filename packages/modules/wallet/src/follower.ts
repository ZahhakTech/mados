// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { applyOnce } from '@mados/outbox';
import { USAGE_RECORDED, UsageRecord } from '@mados/tools';
import type { Pool } from './db.ts';
import { uuidv7 } from './ids.ts';
import { TOKEN_ITEMS, kindOf, type PriceBook } from './prices.ts';
import type { UsageReport } from './types.ts';
import { type Wallet, WalletRefusal } from './wallet.ts';

export const USAGE_CONSUMER = 'wallet.usage';

export type UsageApplied = 'settled' | 'released' | 'charged' | 'charged_late' | 'deferred' | 'own_key' | 'replay' | 'invalid';

export interface UsageEventRow {
  eventId: string;
  accountId: string;
  subAccountId: string | null;
  data: unknown;
  raisedAt?: Date;
}

const RETRY_MS = [1_000, 5_000, 30_000, 120_000, 300_000];
const WINDOW_MS = 5 * 60_000;
const SWEEP_MS = 5 * 60_000;
const RETENTION_MS = 8 * 24 * 3_600_000;
const EXPIRY_MS = 30_000;

async function alert(pool: Pool, kind: string, row: UsageEventRow, detail: Record<string, string>, at: Date): Promise<void> {
  await pool.query(
    `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at) values ($1, $2, $3, $4, $5, $6)`,
    [uuidv7(at.getTime()), kind, row.accountId, row.subAccountId, JSON.stringify({ event: row.eventId, ...detail }), at],
  );
}

export async function ensureWallet(w: Wallet, accountId: string, subAccountId: string): Promise<void> {
  const open = await w.pool.query<{ kind: string }>(
    `select kind from wallet.balance_row where (kind = 'account' and account_id = $1) or (kind in ('slice', 'sub_wallet') and account_id = $1 and sub_account_id = $2)`,
    [accountId, subAccountId],
  );
  if (!open.rows.some((r) => r.kind === 'account')) await w.openAccount({ accountId });
  if (!open.rows.some((r) => r.kind === 'slice')) await w.openSubAccount({ accountId, subAccountId });
  if (!open.rows.some((r) => r.kind === 'sub_wallet')) await w.ensureRebilledWallet(accountId, subAccountId, { missing: true });
}

export async function shownPrices(w: Wallet, accountId: string, subAccountId: string, asks: readonly { item: string; units: number; unitsOut?: number }[]): Promise<({ amountMicros: number; currency: string } | null)[] | null> {
  const terms = await w.termsOf(accountId, subAccountId);
  if (![...terms.values()].some((t) => t.rebill)) return null;
  if (asks.length === 0) return [];
  const open = await w.pool.query(`select 1 from wallet.balance_row where account_id = $1 and sub_account_id = $2 and kind = 'sub_wallet'`, [accountId, subAccountId]);
  if (open.rows.length === 0) return asks.map((a) => ((t) => (a.units === 0 && (a.unitsOut ?? 0) === 0 && t?.rebill === true && t.markupBps !== null ? { amountMicros: 0, currency: t.currency } : null))(terms.get(kindOf(a.item) ?? '')));
  await w.reloadPrices();
  return (await w.clientPrices(subAccountId, asks)).map((p) => p && { amountMicros: Number(p.amount), currency: p.currency });
}

const OWN_ACCOUNT_PROVIDER = 'own-account';

function providerOf(w: Wallet, item: string, version: number, ownAccount: boolean): string {
  return ownAccount ? (w.prices.providerIfPriced(item, version) ?? OWN_ACCOUNT_PROVIDER) : w.prices.provider(item, version);
}

export async function applyUsage(w: Wallet, row: UsageEventRow): Promise<UsageApplied> {
  const at = w.cfg.clock();
  const parsed = UsageRecord.safeParse(row.data);
  const sub = row.subAccountId ?? row.accountId;
  const exists = row.subAccountId === null || (await w.pool.query('select 1 from sub_accounts where id = $1', [sub])).rows.length > 0;
  if (!parsed.success || !exists) {
    const why = !parsed.success ? parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ') : 'not in a Sub-account of its Account';
    await alert(w.pool, 'usage_invalid', row, { why }, at);
    return 'invalid';
  }
  const u = parsed.data;
  await ensureWallet(w, row.accountId, sub);
  const happenedAt = u.happenedAt === undefined ? (row.raisedAt ?? at) : new Date(u.happenedAt);
  const report: UsageReport = {
    subAccountId: sub,
    accountId: row.accountId,
    opId: u.key,
    provider: u.provider ?? providerOf(w, TOKEN_ITEMS[u.item]?.[0] ?? u.item, w.prices.versionAt(happenedAt), u.ownAccount === true),
    providerRef: u.providerRef ?? null,
    direction: u.direction ?? 'outbound',
    item: u.item,
    quantity: BigInt(u.quantity),
    quantityOut: BigInt(u.quantityOut ?? 0),
    happenedAt,
    ...(u.serviceLocation === undefined ? {} : { serviceLocation: u.serviceLocation }),
    ...(u.jurisdiction === undefined ? {} : { jurisdiction: u.jurisdiction }),
  };
  if (u.replaces !== undefined) {
    if (!(await w.creditUsage({ subAccountId: sub, accountId: row.accountId, opId: u.replaces }))) return 'released';
    if (u.quantity === 0 && (u.quantityOut ?? 0) === 0) return 'released';
  }
  if (u.ownAccount === true) return ownAccount(w, report, u.reservationId);
  if (u.reservationId !== undefined) return w.settle({ ...report, reservationId: u.reservationId });
  if (report.direction === 'inbound') return w.charge(report);
  const seen = await w.pool.query('select 1 from wallet.usage_event where sub_account_id = $1 and op_id = $2', [sub, u.key]);
  if (seen.rows.length > 0) return 'replay';
  if (TOKEN_ITEMS[u.item] === undefined && u.quantity > 0) {
    const reserved = await w.reserve({ subAccountId: sub, accountId: row.accountId, opId: u.key, item: u.item, units: BigInt(u.quantity) });
    if (reserved.status !== 'refused') return w.settle({ ...report, reservationId: reserved.reservationId });
  }
  return w.settle({ ...report, reservationId: null });
}

async function ownAccount(w: Wallet, report: UsageReport, reservationId: string | undefined): Promise<UsageApplied> {
  if (reservationId !== undefined) {
    await w.settle({ ...report, opId: `${report.opId}:released`, reservationId, providerRef: null, quantity: 0n, quantityOut: 0n });
  }
  return (await w.recordWithoutLines(report, 'own_key')) ? 'own_key' : 'replay';
}

export interface UsageFollower {
  runOnce(): Promise<number>;
  wake(): void;
  stop(): Promise<void>;
}

export function createUsageFollower(options: {
  migrator: Pool;
  service: () => Wallet | Promise<Wallet>;
  pollMs?: number;
  onError?: (error: unknown) => void;
  afterPass?: (accountIds: string[], prices: PriceBook) => Promise<void>;
}): UsageFollower {
  let stopped = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const failures = new Map<string, { tries: number; next: number }>();
  let lastSweep = Number.NEGATIVE_INFINITY;
  let lastExpiry = Number.NEGATIVE_INFINITY;

  const pass = async (): Promise<number> => {
    const w = await options.service();
    await w.reloadPrices();
    const due = [...failures.entries()].filter(([, f]) => f.next > performance.now()).map(([id]) => id);
    const sweep = performance.now() - lastSweep >= SWEEP_MS;
    if (sweep) lastSweep = performance.now();
    const back = sweep ? RETENTION_MS : WINDOW_MS;
    const events = await options.migrator.query<{ event_id: string; account_id: string; sub_account_id: string | null; data: unknown; created_at: Date }>(
      `select e.event_id, e.account_id, e.sub_account_id, e.data, e.created_at from outbox_events e
        where e.created_at >= now() - make_interval(secs => $4::double precision / 1000) and e.kind = 'business' and e.event_type = $1 and not (e.event_id = any($3::uuid[]))
          and not exists (select 1 from outbox_receipts r where r.consumer = $2 and r.event_id = e.event_id)
        order by e.created_at, e.seq limit 100`,
      [USAGE_RECORDED, USAGE_CONSUMER, due, back],
    );
    let applied = 0;
    const debited = new Set<string>();
    for (const e of events.rows) {
      if (stopped) break;
      const row: UsageEventRow = { eventId: e.event_id, accountId: e.account_id, subAccountId: e.sub_account_id, data: e.data, raisedAt: e.created_at };
      try {
        const done = await applyOnce(options.migrator, USAGE_CONSUMER, { eventId: row.eventId, accountId: row.accountId, subAccountId: row.subAccountId }, async (tx) => {
          await applyUsage(w.on(tx), row);
        });
        if (done === 'applied') {
          applied++;
          debited.add(row.accountId);
        }
        failures.delete(row.eventId);
      } catch (error) {
        const f = failures.get(row.eventId) ?? { tries: 0, next: 0 };
        f.tries++;
        f.next = performance.now() + (RETRY_MS[Math.min(f.tries, RETRY_MS.length) - 1] ?? 300_000);
        failures.set(row.eventId, f);
        if (f.tries === 1) {
          const why = error instanceof WalletRefusal ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
          await alert(options.migrator, 'usage_not_applied', row, { why }, w.cfg.clock()).catch(() => undefined);
        }
        if (!stopped) options.onError?.(error);
      }
    }
    if (performance.now() - lastExpiry >= EXPIRY_MS && !stopped) {
      lastExpiry = performance.now();
      await w.expireDue();
    }
    if (options.afterPass && !stopped) {
      try {
        await options.afterPass([...debited], w.prices);
      } catch (error) {
        options.onError?.(error);
      }
    }
    return applied;
  };

  const runOnce = (): Promise<number> => {
    const next = (running ?? Promise.resolve()).then(() => pass());
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    running = settled;
    void settled.then(() => {
      if (running === settled) running = null;
    });
    return next;
  };

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      runOnce()
        .catch((error: unknown) => {
          if (!stopped) options.onError?.(error);
        })
        .finally(() => schedule(options.pollMs ?? 1_000));
    }, ms);
  };
  schedule(0);

  return {
    runOnce,
    wake: () => schedule(0),
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
