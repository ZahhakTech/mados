// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { bigWholeNumber } from '@mados/tools';
import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate, BoundedMonth, SANE_YEAR_PATTERN, withSaneYears } from '@mados/shared/local-time';

export const Id = z.uuid();
export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: bigWholeNumber(), currency: Currency });
export const Month = BoundedMonth;
export const MonthInput = withSaneYears(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/, 'Use a month, like 2026-11 (a date in it, like 2026-11-01, works too).'), 'a month', `^${SANE_YEAR_PATTERN}-(0[1-9]|1[0-2])(-\\d{2})?$`).transform((value) => value.slice(0, 7));
export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

export type MoneyOut = z.input<typeof Money>;

export const RowView = z.object({ available: Money, reserved: Money });
export const SliceView = z.object({ subAccountId: Id, name: z.string(), available: Money, reserved: Money, owed: Money });
export const AlertLevel = Money.nullable().optional();

export const AutoRecharge = z.object({
  subAccountId: Id.nullable(),
  on: z.boolean(),
  threshold: Money,
  amount: Money,
  monthlyLimit: Money,
  usedThisMonth: Money,
  stoppedReason: z.string().nullable(),
});

const TopUpsWaiting = z.array(z.object({ id: Id, amount: Money, since: Instant, operationId: z.string().nullable() }));

export const SubAccountWalletView = z.object({
  subAccountId: Id,
  available: Money,
  reserved: Money,
  paused: z.boolean(),
  alertLevel: AlertLevel,
  autoRecharge: AutoRecharge.nullable().optional(),
  topUpsWaiting: TopUpsWaiting.optional(),
});

export const AccountWalletView = z.object({
  balance: Money,
  row: Money,
  reserved: Money,
  owed: Money,
  slices: z.array(SliceView),
  purged: z.array(
    z.object({
      subAccountId: Id,
      name: z.string(),
      available: Money,
      reserved: Money,
      topUps: z.array(z.object({ paymentId: z.string(), postedAt: Instant, amount: Money })),
    }),
  ),
  paused: z.boolean(),
  promotional: z.object({ unspent: Money, writtenOff: z.boolean() }),
  topUpLimit: z.object({ daily: Money, usedToday: Money, resetsAt: Instant }),
  topUpsWaiting: TopUpsWaiting,
  autoRecharge: AutoRecharge.nullable(),
  alertLevel: AlertLevel,
});

export const BillingCard = z.object({
  subAccountId: Id,
  paymentAccountId: Id.nullable(),
  card: z.object({ brand: z.string(), last4: z.string(), expMonth: z.number().int(), expYear: z.number().int() }),
});

export const Amount = z.object({ amount: z.number(), currency: Currency });

export const WalletSummary = z.object({
  month: Month,
  account: z.object({ left: Amount, spentThisMonth: Amount }).optional(),
  subAccounts: z.array(
    z.object({ id: Id, name: z.string(), paidBy: z.enum(['account', 'sub-account']), slice: Amount.optional(), wallet: Amount.optional(), spentThisMonth: Amount.optional() }),
  ),
});

export const WalletView = z.object({
  account: AccountWalletView.nullable(),
  accountPays: z.boolean().optional(),
  paysHere: z.boolean().optional(),
  subAccountWallet: SubAccountWalletView.nullable(),
  note: z.string().optional(),
  summary: WalletSummary.optional(),
});

export const TopUp = z.object({
  id: Id,
  amount: Money,
  tax: Money,
  total: Money,
  paymentId: z.string(),
  paymentAccountId: z.union([Id, z.literal('platform')]),
  liability: z.enum(['ours', 'account']),
  receiptId: Id,
  postedAt: Instant,
});

export const Receipt = z.object({
  id: Id,
  kind: z.enum(['topup', 'client-topup', 'statement']),
  amount: Money,
  tax: Money,
  issuedAt: Instant,
  topUpId: Id.nullable(),
  month: Month.nullable(),
  brandId: Id.nullable(),
  fileId: Id.nullable(),
});

export const ReservationState = z.enum(['held', 'unknown', 'settled', 'expired', 'released_unmatched']);
const Split = z.object({ reserved: Money, settled: Money, released: Money });

export const Reservation = z.object({
  id: Id,
  subAccountId: Id,
  opId: z.string(),
  item: z.string(),
  units: z.number().int(),
  state: ReservationState,
  priceVersion: z.number().int(),
  slice: Split.nullable(),
  subAccountWallet: Split.nullable(),
  extensions: z.number().int(),
  createdAt: Instant,
  closedAt: Instant.nullable(),
});

export const Reversal = z.object({ id: Id, status: z.enum(['requested', 'applied', 'failed']), failure: z.string().nullable() });

export const UsageEvent = z.object({
  id: Id,
  subAccountId: Id,
  opId: z.string(),
  item: z.string(),
  direction: z.enum(['outbound', 'inbound', 'emergency']),
  units: z.number().int(),
  unitsOut: z.number().int(),
  priceVersion: z.number().int(),
  outcome: z.enum(['settled', 'charged', 'charged_late', 'deferred', 'released', 'rejected', 'own_key', 'emergency']),
  charge: Money.nullable(),
  clientCharge: Money.nullable(),
  ownProvider: z.boolean(),
  providerRef: z.string().nullable(),
  happenedAt: Instant,
  reversal: Reversal.nullable(),
});

export const Cap = z.object({
  subAccountId: Id,
  daily: Money.nullable(),
  monthly: Money.nullable(),
  spentToday: Money.nullable(),
  spentThisMonth: Money.nullable(),
  resetsAt: Instant,
  clientTopUpsPerDay: Money.nullable(),
});

export const Alerts = z.object({ subAccountId: Id.nullable(), level: Money.nullable() });

export const ExportJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() });

export const ReconciliationItem = z.object({
  id: Id,
  day: LocalDate,
  provider: z.string(),
  kind: z.enum(['cost-adjust', 'unattributed', 'missing', 'row-check', 'below-cost']),
  usageId: Id.nullable(),
  providerRef: z.string().nullable(),
  amount: Money,
  providerStatus: z.string().nullable(),
  openSince: Instant.nullable(),
});

export function page<K extends string, T extends z.ZodType>(key: K, item: T) {
  return z.object({ [key]: z.array(item), cursor: z.string().nullable() } as Record<K, z.ZodArray<T>> & { cursor: z.ZodNullable<z.ZodString> });
}
