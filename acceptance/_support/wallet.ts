// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import { withTx } from '../../packages/modules/wallet/src/db.ts';
import { post } from '../../packages/modules/wallet/src/ledger.ts';
import {
  PROMO,
  USD,
  Wallet,
  agencyLedger,
  code,
  defaultConfig,
  makePool,
  postedBalances,
  replayAudit,
  rowCheck,
  type Pool,
  type PriceLine,
  type ReserveResult,
  type SettleResult,
} from '../../packages/modules/wallet/src/index.ts';

export { PROMO, USD, Wallet, agencyLedger, code };

export const PB1: Record<string, PriceLine> = {
  'sms.out': { price: 10_000n, cost: 8_000n, provider: 'twilio' },
  'sms.in': { price: 10_000n, cost: 8_000n, provider: 'twilio' },
  'voice.out': { price: 20_000n, cost: 14_000n, provider: 'twilio' },
  'voice.in': { price: 15_000n, cost: 10_000n, provider: 'twilio' },
  'voice.tollfree.in': { price: 40_000n, cost: 30_000n, provider: 'twilio' },
  'ai.in': { per: 1_000, price: 500n, cost: 300n, provider: 'vertex' },
  'ai.out': { per: 1_000, price: 2_000n, cost: 1_200n, provider: 'vertex' },
};

export const PB2: Record<string, PriceLine> = { ...PB1, 'sms.out': { price: 11_000n, cost: 8_800n, provider: 'twilio' } };

export interface StandIn {
  w: Wallet;
  pool: Pool;
  accountId: string;
  subAccountIds: string[];
  sub(name: string): string;
  now(): Date;
  advance(ms: number): void;
  prices(book: Record<string, PriceLine>): Promise<number>;
  set(accountCode: string, available: bigint, ledger?: string): Promise<void>;
  row(accountCode: string): Promise<{ available: bigint; reserved: bigint }>;
  hourClose(): Promise<void>;
  balanced(): Promise<string[]>;
  close(): Promise<void>;
}

export async function standIn(h: Harness, options: { account?: string; accountId?: string; refillChunk?: bigint; book?: Record<string, PriceLine> | null; batchMax?: number } = {}): Promise<StandIn> {
  const pool = makePool(h.database.migrator, 4);
  let t = Date.now();
  const w = new Wallet(pool, {
    ...defaultConfig(),
    clock: () => new Date(t),
    refill: { kind: 'fixed', chunk: options.refillChunk ?? 2_000_000n },
    batchMax: options.batchMax ?? 1,
    fixtures: true,
  });
  const account = options.accountId === undefined ? h.world.account(options.account ?? 'Harbor') : { id: options.accountId, name: options.accountId };
  const subs =
    options.accountId === undefined
      ? h.world.subAccounts.filter((s) => s.accountId === account.id)
      : (await h.pools.admin.query<{ id: string; name: string }>('SELECT id::text, name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL', [account.id])).rows;
  await w.openAccount({ accountId: account.id });
  for (const s of subs) await w.openSubAccount({ accountId: account.id, subAccountId: s.id });

  const rowOf = async (accountCode: string) => {
    const found = await w.row(accountCode);
    const cw = /^([0-9a-f-]{36})\/([0-9a-f-]{36}):cw$/.exec(accountCode);
    if (found || !cw?.[1] || !cw[2]) return found;
    await w.ensureRebilledWallet(cw[1], cw[2]);
    return w.row(accountCode);
  };
  const self: StandIn = {
    w,
    pool,
    accountId: account.id,
    subAccountIds: subs.map((sub) => sub.id),
    sub(name) {
      const found = subs.find((s) => s.name === name);
      if (!found) throw new Error(`no Sub-account ${name} in ${account.name}`);
      return found.id;
    },
    now: () => new Date(t),
    advance(ms) {
      t += ms;
    },
    async prices(book) {
      const { rows } = await pool.query<{ v: number }>('select coalesce(max(version), 0) + 1 as v from wallet.price_book');
      const version = rows[0]?.v ?? 1;
      await w.publishPrices(version, new Date(t - 1), book);
      return version;
    },
    async set(accountCode, available, ledger = USD) {
      const current = (await rowOf(accountCode))?.available;
      if (current === undefined) throw new Error(`no Wallet row for ${accountCode}`);
      const delta = available - current;
      if (delta === 0n) return;
      const fixture = ledger === USD ? 'fixture:opening' : `fixture:opening:${ledger}`;
      await w.accounts.ensure(pool, { code: fixture, ledger, type: 'fixture', liabilityHolder: 'ours' });
      await withTx(pool, async (tx) => {
        await post(
          tx,
          w.accounts,
          {
            opKey: `fixture:${accountCode}:${randomUUID()}`,
            ledger,
            kind: 'opening',
            debit: delta > 0n ? fixture : accountCode,
            credit: delta > 0n ? accountCode : fixture,
            amount: delta > 0n ? delta : -delta,
          },
          new Date(t).toISOString(),
        );
        const id = await w.accounts.id(tx, accountCode);
        await tx.q(
          `update wallet.balance_row set available = available + $2, cause = 'opening',
                  paused = case when kind = 'account' then available + $2 < 0 else paused end
            where available_account_id = $1`,
          [id, delta.toString()],
        );
      });
    },
    async row(accountCode) {
      const found = await rowOf(accountCode);
      if (!found) throw new Error(`no Wallet row for ${accountCode}`);
      return found;
    },
    async hourClose() {
      await w.hourCloseAll(account.id);
    },
    async balanced() {
      const problems: string[] = [];
      const check = await rowCheck(pool);
      problems.push(...check.failures);
      const sums = new Map<string, bigint>();
      for (const b of (await postedBalances(pool)).values()) sums.set(b.ledger, (sums.get(b.ledger) ?? 0n) + b.balance);
      for (const [ledger, sum] of sums) if (sum !== 0n) problems.push(`posted ledger ${ledger} adds up to ${sum}`);
      const replay = await replayAudit(pool);
      problems.push(...replay.violations);
      return problems;
    },
    async close() {
      await pool.end();
    },
  };
  if (options.book !== null) await self.prices(options.book ?? PB1);
  return self;
}

export async function withEmptyWallet<T>(h: Harness, fn: () => Promise<T>, account: string | { accountId: string } = 'Harbor'): Promise<T> {
  const s = await standIn(h, typeof account === 'string' ? { account, book: null } : { accountId: account.accountId, book: null });
  const accountId = s.accountId;
  const codes = [code.wallet(accountId), ...s.subAccountIds.map((sub) => code.slice(accountId, sub))];
  const before = new Map<string, bigint>();
  try {
    for (const c of codes) before.set(c, (await s.row(c)).available);
    for (const c of codes) await s.set(c, 0n);
    return await fn();
  } finally {
    for (const [c, available] of before) await s.set(c, available);
    await s.close();
  }
}

export async function walletHolds(h: Harness, accountId: string, micros: bigint): Promise<void> {
  const s = await standIn(h, { accountId, book: null });
  try {
    await s.set(code.wallet(accountId), micros);
  } finally {
    await s.close();
  }
}

export async function text(
  s: StandIn,
  subName: string,
  o: { estimate?: number; billed?: number; settle?: boolean; opId?: string } = {},
): Promise<{ opId: string; providerRef: string; reserved: ReserveResult; settled: SettleResult | null }> {
  const subAccountId = s.sub(subName);
  const opId = o.opId ?? `op-${randomUUID()}`;
  const providerRef = `SM${randomUUID().replace(/-/g, '')}`;
  const reserved = await s.w.reserve({ subAccountId, opId, item: 'sms.out', units: BigInt(o.estimate ?? 1) });
  if (reserved.status === 'refused' || o.settle === false) return { opId, providerRef, reserved, settled: null };
  await s.w.markAttempted(subAccountId, opId);
  await s.w.saveProviderRef(subAccountId, opId, providerRef);
  const settled = await report(s, subName, opId, providerRef, 'sms.out', o.billed ?? o.estimate ?? 1, reserved.reservationId);
  return { opId, providerRef, reserved, settled };
}

export function report(s: StandIn, subName: string, opId: string, providerRef: string, item: string, quantity: number, reservationId?: string, quantityOut = 0): Promise<SettleResult> {
  return s.w.settle({
    subAccountId: s.sub(subName),
    opId,
    provider: item.startsWith('ai') ? 'vertex' : 'twilio',
    providerRef,
    ...(reservationId === undefined ? {} : { reservationId }),
    item,
    quantity: BigInt(quantity),
    quantityOut: BigInt(quantityOut),
    direction: 'outbound',
  });
}

export async function inbound(s: StandIn, subName: string, n: number, item = 'sms.in'): Promise<void> {
  for (let i = 0; i < n; i++) {
    await s.w.charge({ subAccountId: s.sub(subName), opId: `in-${randomUUID()}`, provider: 'twilio', providerRef: `SMIN${randomUUID().replace(/-/g, '')}`, item, quantity: 1n, direction: 'inbound' });
  }
}

export const n = (value: bigint | number | string): number => Number(value);
