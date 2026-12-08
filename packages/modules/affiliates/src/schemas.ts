// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const Instant = BoundedOffsetInstant;
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });
export type Money = z.output<typeof Money>;

export const Percent = z.number().min(0).max(1000);

export const CommissionInput = z.object({
  type: z.enum(['percent', 'fixed']),
  percent: Percent.optional(),
  amount: Money.optional(),
  per: z.enum(['sale', 'contact']).optional(),
});

export const Commission = z.object({ type: z.enum(['percent', 'fixed']), percent: z.number().nullable(), amount: Money.nullable(), per: z.enum(['sale', 'contact']) });

export const Duration = z.object({ kind: z.enum(['first', 'months', 'lifetime']), months: z.number().int().min(1).max(120).optional() });

export const Level = z.object({ percent: Percent });
export const RateStep = z.object({ afterSales: z.number().int().min(1).max(1_000_000), percent: Percent });

export const AffiliateProgram = z.object({
  id: Id,
  name: z.string(),
  productIds: z.array(Id),
  offerIds: z.array(Id),
  commission: Commission,
  duration: z.object({ kind: z.enum(['first', 'months', 'lifetime']), months: z.number().int().nullable() }),
  referralWindowDays: z.number().int(),
  landingUrl: z.string().nullable(),
  waitingDays: z.number().int(),
  levels: z.array(z.object({ percent: z.number() })),
  rateSteps: z.array(z.object({ afterSales: z.number().int(), percent: z.number() })),
  affiliates: z.number().int(),
  createdAt: Instant,
});

export const AffiliateStatus = z.enum(['active', 'paused', 'removed']);

export const Affiliate = z.object({
  id: Id,
  programId: Id,
  contactId: Id,
  firstName: z.string().nullable(),
  status: AffiliateStatus,
  referralUrl: z.string(),
  recruitUrl: z.string(),
  coupon: z.string().nullable(),
  parentAffiliateId: Id.nullable(),
  payoutEmail: z.string().nullable(),
  ownerId: Id.nullable(),
  tags: z.array(z.string()),
  sales: z.number().int(),
  owed: Money,
  paid: Money,
  createdAt: Instant,
});

export const CommissionStatus = z.enum(['pending', 'payable', 'paid', 'reversed', 'void']);

export const CommissionOut = z.object({
  id: Id,
  affiliateId: Id,
  programId: Id,
  level: z.number().int(),
  customerFirstName: z.string().nullable(),
  amount: Money,
  commission: Money,
  rate: z.union([z.object({ percent: z.number() }), z.object({ amount: Money })]),
  status: CommissionStatus,
  earnedAt: Instant,
  payableAt: Instant,
  paymentId: Id.nullable(),
  payoutId: Id.nullable(),
});

export const Payout = z.object({
  id: Id,
  affiliateId: Id,
  amount: Money,
  method: z.enum(['provider', 'outside']),
  status: z.enum(['pending', 'paid', 'failed']),
  reason: z.string().nullable(),
  commissionIds: z.array(Id),
  createdAt: Instant,
});
