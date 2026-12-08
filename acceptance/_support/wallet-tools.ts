// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import type { Out, z } from '../contracts/shared.ts';
import * as W from '../contracts/wallet.ts';
import { harborPay } from './account.ts';
import { OWNER, accountScope } from './money.ts';
import { done } from './steps.ts';
import type { StandIn } from './wallet.ts';

export { W };

export type AccountWallet = z.output<typeof W.AccountWalletView>;

export const REBILL_TOOLS = ['payments.accounts.connect', 'payments.events.receive', 'brands.payment-account.set', 'rebilling.set', 'rebilling.get'] as const;

export async function accountWallet(h: Harness, expect: Expect, who = OWNER, d: Driver = accountScope(h, who)): Promise<AccountWallet> {
  const view = await done(expect, d, W.WalletGet, {}, `${who} opens the Wallet`);
  if (!view.account) throw new Error(`${who} sees no Account Wallet`);
  return view.account;
}

export function sliceOf(wallet: AccountWallet, subAccountId: string): { available: number; reserved: number } {
  const slice = wallet.slices.find((s) => s.subAccountId === subAccountId);
  return { available: slice?.available.amountMicros ?? 0, reserved: slice?.reserved.amountMicros ?? 0 };
}

export async function rebill(h: Harness, expect: Expect, s: StandIn, sub: string, o: { item?: 'texts' | 'calls' | 'ai'; markupBps?: number; currency?: string } = {}): Promise<void> {
  await harborPay(h, expect);
  const item = o.item ?? 'texts';
  const markupBps = o.markupBps ?? 20_000;
  const currency = o.currency ?? 'USD';
  const list = await done(expect, accountScope(h, OWNER), A.RebillingGet, { subAccountId: s.sub(sub) }, `${sub}'s price list`);
  const line = list.lines.find((l) => l.item === item);
  if (!(line?.rebilled && line.markupBps === markupBps && list.currency === currency)) {
    await done(expect, accountScope(h, OWNER), A.RebillingSet, { target: { subAccountId: s.sub(sub) }, item, rebill: true, markupBps, currency }, `Harbor rebills ${sub}'s ${item}`);
  }
  await done(expect, accountScope(h, OWNER), W.WalletGet, { subAccountId: s.sub(sub) }, `${sub}'s Wallet`);
  await s.w.reloadPrices();
  const lag = Date.now() + 1 - s.now().getTime();
  if (lag > 0) s.advance(lag);
}

export function reservation(h: Harness, expect: Expect, id: string, who = OWNER): Promise<Out<typeof W.ReservationGet>> {
  return done(expect, accountScope(h, who), W.ReservationGet, { id }, 'reading the reservation');
}

export async function usageOf(h: Harness, expect: Expect, subAccountId: string, d: Driver = accountScope(h, OWNER)): Promise<Out<typeof W.UsageList>['usage']> {
  const all: Out<typeof W.UsageList>['usage'] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, d, W.UsageList, { subAccountId, limit: 200, ...(cursor ? { cursor } : {}) }, 'listing usage');
    all.push(...page.usage);
    if (!page.cursor) return all;
    cursor = page.cursor;
  }
}

export async function count(h: Harness, sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: number }>(sql, values);
  return Number(rows[0]?.n ?? 0);
}
