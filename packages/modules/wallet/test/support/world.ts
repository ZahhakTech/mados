// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect } from 'vitest';
import { Wallet, makePool, replayAudit, rowCheck, uuidv7, type Pool, type Principal, type WalletConfig } from '../../src/index.ts';
import { kindOf } from '../../src/prices.ts';
import { testUrls } from '../db.ts';

export const operator: Principal = { kind: 'operator', id: 'operator-1' };
export const owner: Principal = { kind: 'user', id: 'owner-1' };
export const agent: Principal = { kind: 'connected-assistant', id: 'agent-1' };

export function contractConfig(clock: () => Date, batchMax = 1): WalletConfig {
  return {
    clock,
    refill: { kind: 'fixed', chunk: 2_000_000n },
    idleMs: 30 * 60_000,
    deadlineMs: 15 * 60_000,
    longestHoldMs: 72 * 3_600_000,
    ai: { loops: 3, inTokens: 8_000, outTokens: 1_000 },
    sliceFloor: -1_000_000n,
    subFloor: -1_000_000n,
    inboundAllowance: 1_000_000n,
    batchMax,
    currencyDecimals: 2,
    fixtures: true,
  };
}

export const PB1 = {
  'sms.out': { price: 10_000n, cost: 8_000n, provider: 'twilio' },
  'sms.in': { price: 10_000n, cost: 8_000n, provider: 'twilio' },
  'voice.out': { price: 20_000n, cost: 14_000n, provider: 'twilio' },
  'voice.in': { price: 15_000n, cost: 10_000n, provider: 'twilio' },
  'voice.tollfree.in': { price: 40_000n, cost: 30_000n, provider: 'twilio' },
  'ai.in': { per: 1000, price: 500n, cost: 300n, provider: 'vertex' },
  'ai.out': { per: 1000, price: 2_000n, cost: 1_200n, provider: 'vertex' },
};

const TABLES = [
  'internal_alert', 'reconciliation_open', 'deferred_charge', 'usage_event', 'permit', 'reservation', 'row_change', 'line', 'transfer',
  'balance_row', 'agency_price', 'price_book', 'price_withdrawal', 'price_fresh', 'price_import', 'loss_record', 'loss_check', 'loss_checked_day', 'ledger_account',
];

export function migratorPool(max = 8): Pool {
  return makePool(testUrls().migrator, max);
}

export async function emptyWallet(pool: Pool): Promise<void> {
  await pool.query(`truncate ${TABLES.map((t) => `wallet.${t}`).join(', ')} restart identity cascade`);
}

export const PB_FROM = new Date('2026-01-01T00:00:00Z');

export class World {
  readonly pool: Pool;
  private readonly ids = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private t: Date;
  readonly day: string;
  readonly wallets: Wallet[] = [];
  readonly pools: Pool[] = [];

  constructor(pool: Pool, start: string) {
    this.pool = pool;
    this.t = new Date(start);
    this.day = start.slice(0, 10);
  }

  readonly clock = (): Date => new Date(this.t);

  at(time: string): void {
    this.t = new Date(time.includes('T') ? time : `${this.day}T${time}Z`);
  }

  onDay(n: number, time: string): void {
    const d = new Date(`${this.day}T${time}Z`);
    d.setUTCDate(d.getUTCDate() + n - 1);
    this.t = d;
  }

  id(name: string): string {
    let v = this.ids.get(name);
    if (!v) {
      v = uuidv7();
      this.ids.set(name, v);
      this.names.set(v, name);
    }
    return v;
  }

  declare(...names: string[]): void {
    for (const n of names) this.id(n);
  }

  c(contract: string): string {
    return contract.replace(/\b(?:[ABC]\d+|S\d+[a-z]?)\b/g, (m) => this.id(m));
  }

  name(real: string): string {
    return real.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (m) => this.names.get(m) ?? m);
  }

  wallet(cfg?: Partial<WalletConfig>, poolSize = 6): Wallet {
    const pool = makePool(testUrls().migrator, poolSize);
    this.pools.push(pool);
    const w = new Wallet(pool, { ...contractConfig(this.clock), ...cfg });
    this.wallets.push(w);
    return w;
  }

  async close(): Promise<void> {
    await Promise.all(this.pools.map((p) => p.end()));
  }

  static async prices(w: Wallet): Promise<void> {
    await w.publishPrices(1, PB_FROM, PB1);
  }

  async agencyPrices(w: Wallet, account: string, currency: string, prices?: Record<string, bigint>): Promise<void> {
    const p = prices ?? Object.fromEntries(Object.entries(PB1).map(([k, v]) => [k, v.price * 2n]));
    for (const [item, price] of Object.entries(p)) await w.setAgencyPrice(this.id(account), currency, item, price, PB_FROM);
    await this.rebill(account, currency, p);
  }

  async rebill(account: string, currency: string, prices: Record<string, bigint>): Promise<void> {
    const markups = new Map<string, number>();
    for (const [item, price] of Object.entries(prices)) {
      const kind = kindOf(item);
      const ours = (PB1 as Record<string, { price: bigint } | undefined>)[item]?.price;
      if (kind === null || ours === undefined) throw new Error(`${item} has no rebilling kind or price of ours`);
      if ((price * 10_000n) % ours !== 0n) throw new Error(`${item} at ${price} is no whole markup on our ${ours}`);
      const bps = Number((price * 10_000n) / ours);
      if (markups.has(kind) && markups.get(kind) !== bps) throw new Error(`${kind} has two markups in these prices`);
      markups.set(kind, bps);
    }
    const accountId = this.id(account);
    const brandId = uuidv7();
    const { rows } = await this.pool.query<{ id: string }>('select distinct sub_account_id::text as id from wallet.balance_row where account_id = $1 and sub_account_id is not null', [accountId]);
    await this.pool.query(`insert into accounts (id, name, kind) values ($1, $2, 'agency') on conflict (id) do nothing`, [accountId, account]);
    await this.pool.query(`insert into brands (account_id, id, name, is_default) values ($1, $2, $3, false)`, [accountId, brandId, `${account} brand`]);
    for (const { id } of rows) {
      await this.pool.query(`insert into sub_accounts (id, account_id, brand_id, name) values ($1, $2, $3, $4) on conflict (id) do nothing`, [id, accountId, brandId, this.names.get(id) ?? id]);
      for (const [kind, bps] of markups) {
        await this.pool.query(
          `insert into rebilling_settings (account_id, id, target_kind, target_id, item, rebill, markup_bps, currency) values ($1, $2, 'sub-account', $3, $4, true, $5, $6)
           on conflict (account_id, target_kind, target_id, item) do update set rebill = true, markup_bps = excluded.markup_bps, currency = excluded.currency`,
          [accountId, uuidv7(), id, kind, bps, currency],
        );
      }
    }
  }

  async open(w: Wallet, balances: Record<string, bigint>, ledgers: Record<string, string> = {}, lastSpendAt?: Record<string, string>): Promise<void> {
    for (const [k, v] of Object.entries(balances)) {
      const ledger = ledgers[k] ?? (k.includes(':cw') ? '' : 'USD');
      if (ledger === '') throw new Error(`name the ledger of ${k}`);
      const when = lastSpendAt?.[k];
      await w.opening(this.c(ledger), this.c(k), v, when ? { lastSpendAt: new Date(when.includes('T') ? when : `${this.day}T${when}Z`) } : {});
    }
  }

  async row(code: string): Promise<[bigint, bigint]> {
    const r = await this.pool.query<{ available: string; reserved: string }>(
      `select b.available::text, b.reserved::text from wallet.balance_row b join wallet.ledger_account a on a.id = b.available_account_id where a.code = $1`,
      [this.c(code)],
    );
    const x = r.rows[0];
    if (!x) throw new Error(`no row for ${code}`);
    return [BigInt(x.available), BigInt(x.reserved)];
  }

  async balances(o: { postedOnly?: boolean } = {}): Promise<Record<string, bigint>> {
    const r = await this.pool.query<{ code: string; ledger: string; bal: string }>(
      `with moves as (
         select debit_account_id as acct, -amount as amt from wallet.transfer
         union all select credit_account_id, amount from wallet.transfer
         union all select l.debit_account_id, -l.amount from wallet.line l join wallet.balance_row b on b.kind = 'slice' and b.sub_account_id = l.sub_account_id
                    where not $1::boolean and l.seq > b.posted_through
         union all select l.credit_account_id, l.amount from wallet.line l join wallet.balance_row b on b.kind = 'slice' and b.sub_account_id = l.sub_account_id
                    where not $1::boolean and l.seq > b.posted_through)
       select a.code, a.ledger, sum(m.amt)::text as bal from moves m join wallet.ledger_account a on a.id = m.acct
        group by a.code, a.ledger having sum(m.amt) <> 0 order by a.code`,
      [!!o.postedOnly],
    );
    const out: Record<string, bigint> = {};
    for (const x of r.rows) out[`${this.name(x.code)} @${this.name(x.ledger)}`] = BigInt(x.bal);
    return out;
  }

  async expectBalances(expected: Record<string, bigint>, o: { postedOnly?: boolean } = {}): Promise<void> {
    expect(await this.balances(o)).toEqual(expected);
  }

  async unposted(): Promise<number> {
    const r = await this.pool.query<{ n: number }>(
      `select count(*)::int as n from wallet.line l join wallet.balance_row b on b.kind = 'slice' and b.sub_account_id = l.sub_account_id where l.seq > b.posted_through`,
    );
    return r.rows[0]?.n ?? 0;
  }

  async postings(o: { since?: number; kinds?: string[] } = {}): Promise<string[]> {
    const r = await this.pool.query<{ kind: string; item: string | null; d: string; c: string; amount: string; ledger: string }>(
      `select t.kind, t.item, d.code as d, c.code as c, t.amount::text, t.ledger from wallet.transfer t
         join wallet.ledger_account d on d.id = t.debit_account_id join wallet.ledger_account c on c.id = t.credit_account_id
        where t.kind <> 'opening' and ($1::text[] is null or t.kind = any($1)) order by t.created_at, t.op_key`,
      [o.kinds ?? null],
    );
    return r.rows.slice(o.since ?? 0).map((x) => `${this.name(x.ledger)} ${x.kind}${x.item ? ` ${x.item}` : ''} ${this.name(x.d)} -> ${this.name(x.c)} ${x.amount}`);
  }

  async countPostings(): Promise<number> {
    const r = await this.pool.query<{ n: number }>(`select count(*)::int as n from wallet.transfer where kind <> 'opening'`);
    return r.rows[0]?.n ?? 0;
  }

  async invariants(): Promise<void> {
    const sums = await this.pool.query<{ ledger: string; s: string }>(
      `with moves as (
         select ledger, -amount as amt from wallet.transfer union all select ledger, amount from wallet.transfer)
       select ledger, sum(amt)::text as s from moves group by ledger having sum(amt) <> 0`,
    );
    expect(sums.rows, 'every ledger adds up to zero').toEqual([]);
    const bal = await this.balances();
    const rows = await this.pool.query<{ acode: string; rcode: string | null; ledger: string; available: string; reserved: string; kind: string; sub: string | null }>(
      `select a.code as acode, r.code as rcode, b.ledger, b.available::text, b.reserved::text, b.kind, b.sub_account_id as sub from wallet.balance_row b
         join wallet.ledger_account a on a.id = b.available_account_id left join wallet.ledger_account r on r.id = b.reserved_account_id`,
    );
    const open = await this.pool.query<{ sub: string; sa: string; wa: string }>(
      `select sub_account_id as sub, sum(slice_amount)::text as sa, sum(sub_amount)::text as wa from wallet.reservation where state in ('held', 'unknown') group by 1`,
    );
    const openBy = new Map(open.rows.map((x) => [x.sub, x]));
    for (const x of rows.rows) {
      const l = this.name(x.ledger);
      expect(BigInt(x.available), `${this.name(x.acode)} row against its ledger`).toBe(bal[`${this.name(x.acode)} @${l}`] ?? 0n);
      if (x.rcode) {
        expect(BigInt(x.reserved), `${this.name(x.rcode)} row against its ledger`).toBe(bal[`${this.name(x.rcode)} @${l}`] ?? 0n);
        const o = x.sub ? openBy.get(x.sub) : undefined;
        expect(BigInt(x.reserved), `${this.name(x.rcode)} against open reservations`).toBe(BigInt((x.kind === 'slice' ? o?.sa : o?.wa) ?? '0'));
      }
    }
    const rc = await rowCheck(this.pool);
    expect(rc.failures).toEqual([]);
    const ra = await replayAudit(this.pool);
    expect(ra.violations).toEqual([]);
  }

  async lowestEver(): Promise<{ belowZero: string[]; reservedBelowZero: number; lostUpdates: number }> {
    const r = await this.pool.query<{ row_id: string; available_before: string | null; available_after: string; reserved_before: string | null; reserved_after: string; cause: string; kind: string }>(
      `select row_id, available_before::text, available_after::text, reserved_before::text, reserved_after::text, cause, kind from wallet.row_change order by seq`,
    );
    const last = new Map<string, string>();
    const belowZero: string[] = [];
    let reservedBelowZero = 0;
    let lostUpdates = 0;
    for (const x of r.rows) {
      const prev = last.get(x.row_id);
      if (prev !== undefined && x.available_before !== null && prev !== `${x.available_before}/${x.reserved_before}`) lostUpdates++;
      last.set(x.row_id, `${x.available_after}/${x.reserved_after}`);
      if (BigInt(x.available_after) < 0n) belowZero.push(`${x.kind} ${x.cause} ${x.available_after}`);
      if (BigInt(x.reserved_after) < 0n) reservedBelowZero++;
    }
    return { belowZero, reservedBelowZero, lostUpdates };
  }

  async deadlocks(): Promise<number> {
    const r = await this.pool.query<{ n: string }>(`select deadlocks::text as n from pg_stat_database where datname = current_database()`);
    return Number(r.rows[0]?.n ?? '0');
  }
}

export async function makeWorld(pool: Pool, start: string): Promise<World> {
  await emptyWallet(pool);
  return new World(pool, start);
}
