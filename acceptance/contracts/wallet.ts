// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Currency, Id, Instant, LocalDate, Money, PageInput, page } from './shared-stage3.ts';
import { contract, z } from './shared.ts';

export const RowView = z.object({ available: Money, reserved: Money });

export const SliceView = z.object({ subAccountId: Id, available: Money, reserved: Money });

export const SubAccountWalletView = z.object({ subAccountId: Id, available: Money, reserved: Money, paused: z.boolean() });

export const AutoRecharge = z.object({
  subAccountId: Id.nullable(),
  on: z.boolean(),
  threshold: Money,
  amount: Money,
  monthlyLimit: Money,
  usedThisMonth: Money,
  stoppedReason: z.string().nullable(),
});

export const AccountWalletView = z.object({
  balance: Money,
  row: Money,
  reserved: Money,
  slices: z.array(SliceView),
  paused: z.boolean(),
  promotional: z.object({ unspent: Money, writtenOff: z.boolean() }),
  topUpLimit: z.object({ daily: Money, usedToday: Money, resetsAt: Instant }),
  autoRecharge: AutoRecharge.nullable(),
});

const UnitAmount = z.object({ amount: z.number(), currency: Currency }).strict();

export const WalletView = z.object({
  account: AccountWalletView.nullable(),
  subAccountWallet: SubAccountWalletView.nullable(),
  summary: z
    .object({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    account: z.object({ left: UnitAmount, spentThisMonth: UnitAmount }).strict().optional(),
    subAccounts: z.array(
      z.object({ id: Id, name: z.string(), paidBy: z.enum(['account', 'sub-account']), slice: UnitAmount.optional(), wallet: UnitAmount.optional(), spentThisMonth: UnitAmount.optional() }).strict(),
    ),
    })
    .optional(),
});

export const WalletGet = contract({
  name: 'wallet.get',
  input: z.object({ subAccountId: Id.optional() }),
  output: WalletView,
  errors: {
    forbidden: 'no view in Billing (the built-in User Role)',
    invalid_input: 'fields[].path "subAccountId": the Account does not rebill that Sub-account, so it has no Sub-account Wallet (the message says so and names it)',
    not_found: 'a Sub-account out of reach or of another Account',
  },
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

export const TopUpCreate = contract({
  name: 'wallet.topups.create',
  input: z.object({ amount: Money }),
  output: z.object({ topUp: TopUp, wallet: AccountWalletView }),
  errors: {
    forbidden: 'no create in Billing',
    invalid_input: 'fields[].path "amount": not whole cents, not USD, not positive, or the card was declined (the message gives the provider\'s decline reason); nothing is posted',
    quota_exceeded: 'today\'s top-up limit is reached: the message names the limit, when it resets and how to ask for more, and retryAfterSeconds is set',
    approval_required: 'an internal agent whose Grant money cap is below the amount',
  },
});

export const Receipt = z.object({
  id: Id,
  kind: z.enum(['topup', 'client-topup', 'statement']),
  amount: Money,
  tax: Money,
  issuedAt: Instant,
  topUpId: Id.nullable(),
  month: z.string().regex(/^\d{4}-\d{2}$/).nullable(),
  brandId: Id.nullable(),
  fileId: Id.nullable(),
});

export const ReceiptList = contract({
  name: 'wallet.receipts.list',
  input: PageInput.extend({ kind: z.enum(['topup', 'client-topup', 'statement']).optional(), month: z.string().regex(/^\d{4}-\d{2}$/).optional() }),
  output: page('receipts', Receipt),
  errors: { forbidden: 'no view in Billing' },
});

export const ClientTopUpCreate = contract({
  name: 'wallet.client-topups.create',
  input: z.object({ subAccountId: Id, amount: Money }),
  output: z.object({ topUp: TopUp, subAccountWallet: SubAccountWalletView, receipt: Receipt }),
  errors: {
    forbidden: 'no create in Billing (the built-in User Role)',
    invalid_input: 'fields[].path "amount": not the Account\'s rebilling currency, not whole minor units, or the card was declined (the message gives the reason); "subAccountId": not rebilled',
    quota_exceeded: 'the Account\'s daily limit for client top-ups is reached (the message names the limit)',
    not_found: 'another Sub-account\'s Wallet, by id',
  },
});

export const RefundRequest = contract({
  name: 'wallet.refunds.request',
  input: z.object({ amount: Money.optional(), reason: z.string().optional() }),
  output: z.object({ refunded: z.literal(false) }),
  errors: { forbidden: 'always: top-ups are final (the message says so); no User, App or agent can ask for a Wallet refund' },
});

export const TransferCreate = contract({
  name: 'wallet.transfers.create',
  input: z.object({ toAccountId: Id, amount: Money }),
  output: z.object({ moved: z.literal(false) }),
  errors: { forbidden: 'always: Wallet money never moves between Accounts, in any ledger (the message says so)' },
});

export const RefundLegal = contract({
  name: 'wallet.refunds.legal',
  input: z.object({
    accountId: Id,
    paymentId: z.string(),
    amount: Money,
    legalReason: z.string().trim().min(1),
  }),
  output: z.object({ id: Id, amount: Money, paymentId: z.string(), legalReason: z.string(), remainder: Money, status: z.enum(['requested', 'paid', 'failed']) }),
  errors: {
    forbidden: 'anyone but an Operator with the Account\'s approval',
    invalid_input:
      'fields[].path "legalReason": missing; "amount": above what may be refunded, which is the balance minus reserved money minus unspent promotional credit, at most the payment\'s unrefunded amount, rounded down to whole cents (the message gives the most, as "at most $24.99")',
  },
});

export const ReservationState = z.enum(['held', 'unknown', 'settled', 'expired', 'released_unmatched']);

export const Reservation = z.object({
  id: Id,
  subAccountId: Id,
  opId: z.string(),
  item: z.string(),
  units: z.number().int(),
  state: ReservationState,
  priceVersion: z.number().int(),
  slice: z.object({ reserved: Money, settled: Money, released: Money }).nullable(),
  subAccountWallet: z.object({ reserved: Money, settled: Money, released: Money }).nullable(),
  extensions: z.number().int(),
  createdAt: Instant,
  closedAt: Instant.nullable(),
});

export const ReservationGet = contract({
  name: 'wallet.reservations.get',
  input: z.object({ id: Id }),
  output: Reservation,
  errors: { forbidden: 'no view in Billing', not_found: 'another Sub-account\'s or Account\'s reservation' },
});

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
});

export const UsageList = contract({
  name: 'wallet.usage.list',
  input: PageInput.extend({ subAccountId: Id.optional(), item: z.string().optional(), from: LocalDate.optional(), to: LocalDate.optional() }),
  output: page('usage', UsageEvent).extend({
    totals: z.object({ count: z.number().int(), charge: Money.nullable(), clientCharge: Money.nullable() }),
  }),
  errors: {
    forbidden: 'no view in Billing, or an App whose scopes lack view in Billing',
    invalid_input: 'fields[].path "to": the range ends before it starts (the message says so)',
    not_found: 'a Sub-account out of reach',
  },
});

export const UsageExport = contract({
  name: 'wallet.usage.export',
  input: z.object({ subAccountId: Id.optional(), from: LocalDate.optional(), to: LocalDate.optional() }),
  output: z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() }),
  errors: { forbidden: 'no export in Billing', approval_required: 'an internal agent: every export (a disclosure of customer data)' },
});

export const Cap = z.object({
  subAccountId: Id,
  daily: Money.nullable(),
  monthly: Money.nullable(),
  spentToday: Money,
  spentThisMonth: Money,
  resetsAt: Instant,
  clientTopUpsPerDay: Money.nullable(),
});

export const CapGet = contract({
  name: 'wallet.caps.get',
  input: z.object({ subAccountId: Id }),
  output: Cap,
  errors: { forbidden: 'no view in Billing', not_found: 'out of reach' },
});

export const CapUpdate = contract({
  name: 'wallet.caps.update',
  input: z.object({ subAccountId: Id, daily: Money.nullable().optional(), monthly: Money.nullable().optional(), clientTopUpsPerDay: Money.nullable().optional() }),
  output: Cap,
  errors: {
    forbidden: 'no manage-settings in Billing, or Sub-account staff (only the Account caps a Sub-account)',
    approval_required: 'an internal agent: a payment setting',
    invalid_input: 'fields[].path "daily", "monthly" or "clientTopUpsPerDay": negative (the message names the cap)',
  },
});

export const Alerts = z.object({ subAccountId: Id.nullable(), level: Money.nullable() });

export const AlertsUpdate = contract({
  name: 'wallet.alerts.update',
  input: z.object({ subAccountId: Id.optional(), level: Money.nullable() }),
  output: Alerts,
  errors: { forbidden: 'no manage-settings in Billing', invalid_input: 'fields[].path "level": negative (the message names the level)' },
});



export const AutoRechargeUpdate = contract({
  name: 'wallet.auto-recharge.update',
  input: z.object({ subAccountId: Id.optional(), on: z.boolean(), threshold: Money, amount: Money, monthlyLimit: Money }),
  output: AutoRecharge,
  errors: {
    forbidden: 'no manage-settings in Billing',
    approval_required: 'an internal agent: a payment setting',
    invalid_input: 'fields[].path "amount", "threshold" or "monthlyLimit": not positive whole cents',
  },
});

export const ReversalCreate = contract({
  name: 'wallet.reversals.create',
  input: z.object({ accountId: Id, usageIds: z.array(Id).min(1), reason: z.string().trim().min(1) }),
  output: z.object({ id: Id, amount: Money, usageIds: z.array(Id) }),
  errors: {
    forbidden: 'anyone but an Operator with the Account\'s approval for the case; an Owner is told to ask for one',
    invalid_input: 'fields[].path "usageIds": more than were charged, or reversed already (the message says how many were charged)',
  },
});

export const ReconciliationItem = z.object({
  id: Id,
  day: LocalDate,
  provider: z.string(),
  kind: z.enum(['cost-adjust', 'unattributed', 'missing', 'row-check']),
  usageId: Id.nullable(),
  providerRef: z.string().nullable(),
  amount: Money,
  providerStatus: z.string().nullable(),
  openSince: Instant.nullable(),
});

export const ReconciliationList = contract({
  name: 'wallet.reconciliation.list',
  input: PageInput.extend({ day: LocalDate.optional(), open: z.boolean().optional() }),
  output: page('items', ReconciliationItem),
  errors: { forbidden: 'anyone but an Operator: customers never see reconciliation' },
});

export const ProviderEventApply = contract({
  name: 'wallet.provider-events.apply',
  input: z.object({
    eventId: z.string().min(1),
    type: z.enum(['payment.succeeded', 'payment.failed', 'refund.succeeded', 'refund.failed', 'dispute.created', 'dispute.won', 'dispute.lost']),
    paymentId: z.string().min(1),
    amount: Money,
    fee: Money.optional(),
    disputeId: z.string().optional(),
    refundId: z.string().optional(),
  }),
  output: z.object({
    applied: z.boolean(),
    topUpId: Id.nullable(),
  }),
  errors: { unauthenticated: 'any principal but the provider inside payments.events.receive' },
});

export const RebillingApply = contract({
  name: 'wallet.rebilling.apply',
  input: z.object({
    currency: Currency,
    kinds: z.array(z.object({ kind: z.enum(['texts', 'calls', 'email', 'ai', 'numbers']), markupBps: z.number().int().min(10_000).max(1_000_000).nullable() })).min(1),
  }),
  output: z.object({
    subAccountId: Id,
    currency: Currency,
    prices: z.array(z.object({ item: z.string(), kind: z.enum(['texts', 'calls', 'email', 'ai', 'numbers']).nullable(), price: Money })),
  }),
  errors: {
    forbidden: 'a direct call (not nested in rebilling.set), or no manage-settings in Billing',
    invalid_input: 'fields[].path "currency": the Account already rebills in another currency (the message names it)',
  },
});

export const WALLET_CONTRACTS = [
  WalletGet, TopUpCreate, ReceiptList, ClientTopUpCreate, RefundRequest, TransferCreate, RefundLegal, ReservationGet, UsageList, UsageExport,
  CapGet, CapUpdate, AlertsUpdate, AutoRechargeUpdate, ReversalCreate, ReconciliationList, ProviderEventApply, RebillingApply,
];

export { Currency };
