// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export { Wallet, WalletRefusal, defaultConfig, type RefusalCode, type Faults, type RefillResult } from './wallet.ts';
export type {
  ChargeResult,
  ExtendResult,
  RefillPolicy,
  RefusalReason,
  ReserveRequest,
  ReserveResult,
  SettleResult,
  UsageReport,
  WalletConfig,
} from './types.ts';
export { rowCheck, replayAudit, type CheckResult, type ReplayResult } from './audit.ts';
export { LockOrderError, Tx, makePool, withTx, type Pool } from './db.ts';
export { code, postedBalances, unpostedEffects, USD, PROMO, agencyLedger } from './ledger.ts';
export { formatMinor, roundDownToMinor, type Millionths } from './money.ts';
export { AI, AI_PRO, PriceBook, TOKEN_ITEMS, billedItems, kindOf, type AiCaps, type PriceLine, type Rate, type RateDetail, type Route } from './prices.ts';
export { IMPORT_VERSIONS_FROM, priceAt, stage, type StagedRate, type SupplierPricing, type SupplierRate, type SupplierRates, type SupplierRead } from './supplier.ts';
export { uuidv7 } from './ids.ts';
export { USAGE_CONSUMER, applyUsage, createUsageFollower, type UsageApplied, type UsageEventRow, type UsageFollower } from './follower.ts';
export type { Principal, TenantContext } from './shared-shapes.ts';
export { createPlatformJobs, type FeeBilling, type FeeDifference, type PlatformJobs, type ProviderBilling } from './platform-jobs.ts';
export {
  createWalletPricing,
  createWalletTools,
  type BillingCardRef,
  type ClientCards,
  type PlatformPayments,
  type ProviderEvent,
  type SettingUndoTarget,
  type UsagePricing,
  type WalletLimits,
  type WalletToolsModule,
  type WalletToolsOptions,
} from './tools/index.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);

