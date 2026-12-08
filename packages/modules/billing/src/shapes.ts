// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate } from '@mados/shared/local-time';

export const Id = z.uuid();
export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;
export const Money = z.object({ amountMicros: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) });

export const PostalAddress = z.object({
  lines: z.array(z.string().trim().min(1)).min(1).max(4),
  city: z.string().trim().min(1),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: z.string().regex(/^[A-Z]{2}$/),
});

export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

export const Plan = z.object({
  id: z.string().min(1),
  name: z.string(),
  price: Money,
  launchPrice: Money.nullable(),
  includedSubAccounts: z.number().int().nonnegative().nullable(),
  subAccountLimit: z.number().int().positive().nullable(),
  extraMinimum: Money.nullable(),
  trialDays: z.number().int().nonnegative(),
  limits: z.object({
    contacts: z.number().int().nonnegative().nullable(),
    activeWorkflows: z.number().int().nonnegative().nullable(),
    sites: z.number().int().nonnegative().nullable(),
    calendars: z.number().int().nonnegative().nullable(),
  }),
  branding: z.enum(['none', 'domains', 'full']),
  rebilling: z.boolean(),
  ownCarrier: z.boolean(),
  annualMonths: z.number().int().positive().nullable(),
});

export const Interval = z.enum(['month', 'year']);

export const Card = z.object({ brand: z.string(), last4: z.string().regex(/^\d{4}$/), expMonth: z.number().int(), expYear: z.number().int() });

export const BankCheck = z.object({ url: z.string() });

export const BillingDetails = z.object({
  name: z.string().nullable(),
  email: z.string().nullable(),
  address: PostalAddress.nullable(),
  taxId: z.string().nullable(),
});

export const Billing = z.object({
  enabled: z.boolean(),
  status: z.enum(['none', 'trialing', 'active', 'past_due', 'ended']),
  suspended: z.boolean(),
  subscriptionId: Id.nullable(),
  plan: Plan.nullable(),
  trialEndsAt: Instant.nullable(),
  trialUsed: z.boolean(),
  currentPeriodStart: Instant.nullable(),
  currentPeriodEnd: Instant.nullable(),
  cancelAt: Instant.nullable(),
  card: Card.nullable(),
  details: BillingDetails,
  credit: Money,
  openInvoiceId: Id.nullable(),
  pastDueSince: Instant.nullable(),
  suspendsAt: Instant.nullable(),
  suspendedAt: Instant.nullable(),
  suggestedPlanId: z.string().nullable(),
  interval: Interval,
  nextInterval: Interval.nullable(),
});

export const ActiveSubAccount = z.object({
  subAccountId: Id,
  name: z.string(),
  firstActiveAt: Instant,
  firstActivity: z.string(),
  usage: Money,
});

export const ExtraLine = z.object({ subAccountId: Id, usage: Money, owed: Money });

export const Estimate = z.object({
  periodStart: Instant,
  periodEnd: Instant,
  plan: Plan,
  planPrice: Money,
  active: z.number().int(),
  included: z.number().int(),
  extras: z.array(ExtraLine),
  extrasTotal: Money,
  credit: Money,
  subtotal: Money,
  tax: Money,
  total: Money,
  workings: z.array(z.string()).min(1),
});

export const InvoiceLine = z.object({
  kind: z.enum(['plan', 'extra', 'proration', 'credit', 'resale']),
  description: z.string(),
  amount: Money,
  subAccountId: Id.nullable(),
  usage: Money.nullable(),
});

export const Attempt = z.object({ at: Instant, outcome: z.enum(['paid', 'declined']), reason: z.string().nullable() });

export const Invoice = z.object({
  id: Id,
  number: z.string().min(1),
  status: z.enum(['open', 'paid', 'void']),
  periodStart: Instant,
  periodEnd: Instant,
  issuedAt: Instant,
  lines: z.array(InvoiceLine),
  subtotal: Money,
  tax: Money,
  total: Money,
  billedTo: BillingDetails,
  attempts: z.array(Attempt),
  nextAttemptAt: Instant.nullable(),
  paidAt: Instant.nullable(),
  paymentId: z.string().nullable(),
  paidWith: z.object({ brand: z.string(), last4: z.string() }).nullable(),
  receiptId: Id.nullable(),
});

export const Proration = z.object({ charged: Money.nullable(), credited: Money.nullable() });

export type BillingOut = z.input<typeof Billing>;
export type InvoiceOut = z.input<typeof Invoice>;
export type PlanOut = z.input<typeof Plan>;
export type DetailsOut = z.input<typeof BillingDetails>;
export type CardOut = z.input<typeof Card>;
export type LineOut = z.input<typeof InvoiceLine>;
