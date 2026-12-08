// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from './db.ts';
import type { Millionths } from './money.ts';
import type { AiCaps, PlanMargins } from './prices.ts';

export type RefillPolicy =
  | { kind: 'fixed'; chunk: Millionths }
  | { kind: 'recentSpend'; seconds: number; min: Millionths; max: Millionths; maxShareOfAccountBps: number };

export type WalletConfig = {
  clock: () => Date;
  refill: RefillPolicy;
  idleMs: number;
  deadlineMs: number;
  longestHoldMs: number;
  ai: AiCaps;
  sliceFloor: Millionths;
  subFloor: Millionths;
  inboundAllowance: Millionths;
  batchMax: number;
  currencyDecimals: number;
  fixtures?: boolean;
  boughtFromUs?: (provider: string) => boolean;
  margins?: (accountId: string, db: Pick<Pool, 'query'>) => Promise<PlanMargins | null>;
  exchange?: () => Promise<{ day: string; perEuro: ReadonlyMap<string, string> }>;
};

export type ReserveRequest = {
  subAccountId: string;
  opId: string;
  item: string;
  units: bigint;
  useFloor?: boolean;
  holdDays?: number;
  accountId?: string;
};

export type RefusalReason = 'wallet_empty' | 'client_wallet_empty' | 'account_paused' | 'daily_cap' | 'monthly_cap' | 'unpriced';

export type ReserveResult =
  | { status: 'reserved' | 'replay'; reservationId: string; units: bigint; amount: Millionths; subAmount: Millionths; refills: number }
  | { status: 'refused'; reason: RefusalReason; refills: number };

export type UsageReport = {
  subAccountId: string;
  opId: string;
  provider: string;
  providerRef: string | null;
  reservationId?: string | null;
  direction?: 'outbound' | 'inbound' | 'emergency';
  item: string;
  quantity: bigint;
  quantityOut?: bigint;
  happenedAt?: Date;
  serviceLocation?: string;
  jurisdiction?: string;
  accountId?: string;
};

export type SettleResult = 'settled' | 'released' | 'charged_late' | 'deferred' | 'replay';
export type ChargeResult = 'charged' | 'deferred' | 'replay';
export type ExtendResult = 'extended' | 'refused' | 'closed';
