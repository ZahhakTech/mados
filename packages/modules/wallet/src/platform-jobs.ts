// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import type { Pool } from './db.ts';
import type { Millionths } from './money.ts';
import { uuidv7 } from './ids.ts';
import type { SupplierPricing, SupplierRates } from './supplier.ts';
import type { Wallet } from './wallet.ts';

export interface ProviderBilling {
  records(provider: string, day: string): Promise<{ ref: string; cost: Millionths; parent?: string | null }[] | null>;
  fees?: FeeBilling;
}

export interface FeeBilling {
  provider: string;
  billed(day: string): Promise<{ subAccountId: string; kind: string; cost: Millionths }[] | null>;
  kindOf(item: string): string | null;
}

export interface FeeDifference {
  subAccountId: string;
  kind: string;
  billed: Millionths;
  booked: Millionths;
}

const LOSS_LOOK_BACK_DAYS = 7;
const LOSS_REVISIT_DAYS = 3;

export interface PlatformJobs {
  run(): Promise<void>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const LOOK_BACK_DAYS = 35;
const PARTIAL_AGAIN_MS = 30 * 60_000;

const day = (at: Date): string => at.toISOString().slice(0, 10);

export type SupplierImport = { rates: () => readonly SupplierRates[]; pricing: SupplierPricing };

export function createPlatformJobs(options: { migrator: Pool; service: () => Wallet; now: () => number; billing: ProviderBilling | null; supplier?: SupplierImport | null }): PlatformJobs {
  let lastHour: number | null = null;
  let lastDay: string | null = null;
  let running: Promise<void> | null = null;

  async function alert(w: Wallet, kind: string, detail: Record<string, string>): Promise<void> {
    await options.migrator.query(
      `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at) values ($1, $2, null, null, $3, $4)`,
      [uuidv7(), kind, JSON.stringify(detail), w.cfg.clock()],
    );
  }

  async function reconcileDue(w: Wallet, today: string): Promise<void> {
    const billing = options.billing;
    if (billing === null) return;
    const due = await options.migrator.query<{ provider: string; day: string }>(
      `select distinct u.provider, to_char((u.happened_at at time zone 'UTC')::date, 'YYYY-MM-DD') as day
         from wallet.usage_event u
        where u.provider_ref is not null and u.outcome in ('settled', 'charged', 'charged_late', 'deferred')
          and u.happened_at >= ($1::date - $2::int)::timestamp at time zone 'UTC' and u.happened_at < $1::date::timestamp at time zone 'UTC'
          and not exists (select 1 from wallet.reconciled_day r where r.provider = u.provider and r.day = (u.happened_at at time zone 'UTC')::date)
        order by 2, 1`,
      [today, LOOK_BACK_DAYS],
    );
    for (const { provider, day: d } of due.rows) {
      let records: { ref: string; cost: Millionths }[] | null;
      try {
        records = await billing.records(provider, d);
      } catch (error) {
        await alert(w, 'reconciliation_fetch_failed', { provider, day: d, why: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (records === null) continue;
      await w.reconcileProvider({ provider, day: d, records, opKey: `reconcile:${provider}:${d}` });
    }
  }

  async function feesDue(w: Wallet, today: string): Promise<void> {
    const fees = options.billing?.fees;
    if (fees === undefined) return;
    const provider = `${fees.provider}:fees`;
    const todayAt = Date.parse(`${today}T00:00:00Z`);
    const last = day(new Date(todayAt - 2 * DAY_MS));
    const { rows } = await options.migrator.query<{ first: string | null }>(`select to_char(min(day), 'YYYY-MM-DD') as first from wallet.reconciled_day where provider = $1`, [provider]);
    const floor = day(new Date(todayAt - LOOK_BACK_DAYS * DAY_MS));
    const first = rows[0]?.first ?? last;
    const start = first > floor ? first : floor;
    const { rows: due } = await options.migrator.query<{ day: string }>(
      `select to_char(d, 'YYYY-MM-DD') as day from generate_series($1::date, $2::date, interval '1 day') d
        where not exists (select 1 from wallet.reconciled_day r where r.provider = $3 and r.day = d::date) order by d`,
      [start, last, provider],
    );
    const shift = (x: string, days: number) => day(new Date(Date.parse(`${x}T00:00:00Z`) + days * DAY_MS));
    type Diff = { subAccountId: string; kind: string; diff: Millionths; billed: Millionths; booked: Millionths };
    const read = new Map<string, Promise<Map<string, Diff> | null>>();
    const diffsOn = (x: string): Promise<Map<string, Diff> | null> => {
      let got = read.get(x);
      if (got === undefined) {
        got = (async () => {
          const billed = await fees.billed(x);
          if (billed === null) return null;
          const out = new Map<string, Diff>();
          const of = (subAccountId: string, kind: string) => {
            const key = `${subAccountId}\u0000${kind}`;
            const t = out.get(key) ?? { subAccountId, kind, diff: 0n, billed: 0n, booked: 0n };
            out.set(key, t);
            return t;
          };
          for (const f of billed) {
            const t = of(f.subAccountId, f.kind);
            t.diff += f.cost;
            t.billed += f.cost;
          }
          for (const c of await w.feeCharges(fees.provider, x, x)) {
            const kind = fees.kindOf(c.item);
            if (kind === null) continue;
            const t = of(c.subAccountId, kind);
            t.diff -= c.cost;
            t.booked += c.cost;
          }
          return out;
        })();
        read.set(x, got);
      }
      return got;
    };
    const diffOf = async (x: string, key: string) => (await diffsOn(x))?.get(key)?.diff ?? 0n;
    const pairsNext = async (x: string, key: string): Promise<boolean> => {
      let run = 0;
      for (let at = x; at >= start; at = shift(at, -1)) {
        const here = await diffOf(at, key);
        if (here === 0n || here + (await diffOf(shift(at, 1), key)) !== 0n) break;
        run++;
      }
      return run % 2 === 1;
    };
    for (const { day: d } of due) {
      const differences: FeeDifference[] = [];
      try {
        const on = await diffsOn(d);
        if (on === null || (await diffsOn(shift(d, 1))) === null) return;
        for (const [key, t] of on) {
          if (t.diff === 0n || (await pairsNext(shift(d, -1), key)) || (await pairsNext(d, key))) continue;
          differences.push({ subAccountId: t.subAccountId, kind: t.kind, billed: t.billed, booked: t.booked });
        }
      } catch (error) {
        await alert(w, 'reconciliation_fetch_failed', { provider, day: d, why: error instanceof Error ? error.message : String(error) });
        continue;
      }
      await w.reconcileFees({ provider: fees.provider, day: d, differences, opKey: `reconcile-fees:${fees.provider}:${d}` });
    }
  }

  async function importIsDue(provider: string, now: Date, everyMs: number): Promise<boolean> {
    const last = await options.migrator.query<{ at: Date; partial: boolean }>(
      `select started_at as at, exists (select 1 from jsonb_array_elements(unpriced) e where e ->> 'item' like '%:*') as partial
         from wallet.price_import where provider = $1 and outcome in ('published', 'confirmed') order by started_at desc limit 1`,
      [provider],
    );
    const row = last.rows[0];
    if (row === undefined) return true;
    const age = now.getTime() - row.at.getTime();
    return age >= everyMs || (row.partial && age >= PARTIAL_AGAIN_MS);
  }

  async function importDue(w: Wallet, now: Date): Promise<void> {
    const supplier = options.supplier;
    if (!supplier) return;
    for (const source of supplier.rates()) {
      if (!(await importIsDue(source.provider, now, supplier.pricing.everyMs))) continue;
      const claim = new pg.Client(options.migrator.options);
      claim.on('error', () => undefined);
      await claim.connect();
      try {
        const got = await claim.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext('wallet.price-import:' || $1)) as ok`, [source.provider]);
        if (got.rows[0]?.ok !== true) continue;
        try {
          if (!(await importIsDue(source.provider, now, supplier.pricing.everyMs))) continue;
          let read;
          try {
            read = await source.read();
          } catch (error) {
            const why = error instanceof Error ? error.message : String(error);
            await options.migrator.query(
              `insert into wallet.price_import (id, provider, started_at, finished_at, outcome, why) values ($1, $2, $3, $4, 'failed', $5)`,
              [uuidv7(), source.provider, now, w.cfg.clock(), why],
            );
            await alert(w, 'price_import_failed', { provider: source.provider, why });
            continue;
          }
          if (read.failed.length > 0) {
            await alert(w, 'price_import_partial', { provider: source.provider, scopes: read.failed.map((f) => `${f.scope}: ${f.why}`).join('; ').slice(0, 2_000) });
          }
          await w.publishSupplierRates(read, supplier.pricing);
        } finally {
          await claim.query(`select pg_advisory_unlock(hashtext('wallet.price-import:' || $1))`, [source.provider]).catch(() => undefined);
        }
      } finally {
        await claim.end().catch(() => undefined);
      }
    }
  }

  async function lossDue(w: Wallet, today: string): Promise<void> {
    const billing = options.billing;
    const supplier = options.supplier;
    if (billing === null || !supplier) return;
    for (const { provider } of supplier.rates()) {
      const checked = await options.migrator.query<{ day: string; on: string }>(
        `select to_char(day, 'YYYY-MM-DD') as day, to_char((checked_at at time zone 'UTC')::date, 'YYYY-MM-DD') as on from wallet.loss_checked_day
          where provider = $1 and day >= $2::date - $3::int`,
        [provider, today, LOSS_LOOK_BACK_DAYS],
      );
      const lastOn = new Map(checked.rows.map((r) => [r.day, r.on]));
      for (let back = LOSS_LOOK_BACK_DAYS; back >= 1; back--) {
        const d = day(new Date(Date.parse(`${today}T00:00:00Z`) - back * 86_400_000));
        const on = lastOn.get(d);
        if (on !== undefined && (on === today || back > LOSS_REVISIT_DAYS)) continue;
        let records: { ref: string; cost: Millionths; parent?: string | null }[] | null;
        try {
          records = await billing.records(provider, d);
        } catch (error) {
          await alert(w, 'loss_check_fetch_failed', { provider, day: d, why: error instanceof Error ? error.message : String(error) });
          continue;
        }
        if (records === null) continue;
        await w.lossCheck({ provider, day: d, records });
      }
    }
  }

  async function pass(): Promise<void> {
    const w = options.service();
    await w.coverShortAll();
    await w.clearArrears(null);
    const now = new Date(options.now());
    const hour = Math.floor(now.getTime() / HOUR_MS);
    const today = day(now);
    if (hour === lastHour) return;
    await w.reloadPrices();
    await importDue(w, now);
    await w.hourCloseAll();
    await reconcileDue(w, today);
    await feesDue(w, today);
    await lossDue(w, today);
    if (today !== lastDay) {
      await w.repairHourCloses();
      lastDay = today;
    }
    lastHour = hour;
  }

  return {
    run() {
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
    },
  };
}
