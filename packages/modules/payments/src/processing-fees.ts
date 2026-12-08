// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from '@mados/tools';
import * as z from 'zod';
import { type AccountRow, invalid } from './common.ts';
import { format, minorUnit } from './money.ts';
import type { ProcessingFeeShown } from './schemas.ts';

export const FEE_BPS_MAX = 1000;
export const FEE_CAP_BPS = 1000;
export const FEE_METHODS = ['card', 'apple-pay', 'google-pay', 'bank-debit', 'pay-later'] as const;
export type FeeMethod = (typeof FEE_METHODS)[number];

export interface ProcessingFee {
  on: boolean;
  basisPoints: number;
  flat: { amountMicros: number; currency: string } | null;
  methods: FeeMethod[];
}

export const NO_FEE: ProcessingFee = { on: false, basisPoints: 0, flat: null, methods: ['card'] };

const Kept = z.object({
  on: z.boolean().catch(false),
  basisPoints: z.number().int().min(0).max(FEE_BPS_MAX).catch(0),
  flat: z.object({ amountMicros: z.number().int().positive(), currency: z.string().regex(/^[A-Z]{3}$/) }).nullable().catch(null),
  methods: z.array(z.enum(FEE_METHODS)).catch(['card']),
});

export function processingFeeOf(account: Pick<AccountRow, 'processing_fee'> | null): ProcessingFee {
  const kept = account?.processing_fee;
  if (kept === null || typeof kept !== 'object' || Object.keys(kept).length === 0) return { ...NO_FEE };
  const parsed = Kept.safeParse(kept);
  return parsed.success ? { ...NO_FEE, ...parsed.data } : { ...NO_FEE };
}

export function halfUpShare(amountMicros: number, numerator: number, denominator: number, currency: string): number {
  if (amountMicros <= 0 || numerator <= 0 || denominator <= 0) return 0;
  const unit = BigInt(minorUnit(currency));
  const scaled = BigInt(denominator) * unit;
  const units = (BigInt(amountMicros) * BigInt(numerator) * 2n + scaled) / (scaled * 2n);
  return Number(units * unit);
}

export function feeOn(fee: ProcessingFee, baseMicros: number, currency: string, method: string): number {
  if (!fee.on || baseMicros <= 0 || !(fee.methods as readonly string[]).includes(method)) return 0;
  const flat = fee.flat !== null && fee.flat.currency === currency ? fee.flat.amountMicros : 0;
  const worked = halfUpShare(baseMicros, fee.basisPoints, 10_000, currency) + flat;
  return Math.min(worked, halfUpShare(baseMicros, FEE_CAP_BPS, 10_000, currency));
}

export interface FeeHeld {
  amount_micros: string | number;
  tip_micros?: string | number | null;
  fee_micros?: string | number | null;
  refunded_micros: string | number;
  fee_refunded_micros?: string | number | null;
  currency: string;
}

const n = (v: string | number | null | undefined): number => Number(v ?? 0);

export const feeBase = (p: FeeHeld): number => Math.max(0, n(p.amount_micros) - n(p.tip_micros) - n(p.fee_micros));

export const refundedBesidesFee = (p: FeeHeld): number => Math.max(0, n(p.refunded_micros) - n(p.fee_refunded_micros));

export function refundFeeShare(p: FeeHeld, partMicros: number): number {
  const fee = n(p.fee_micros);
  if (fee <= 0 || partMicros <= 0) return 0;
  const left = Math.max(0, fee - n(p.fee_refunded_micros));
  const base = feeBase(p);
  const before = Math.min(refundedBesidesFee(p), base);
  const after = Math.min(refundedBesidesFee(p) + partMicros, base);
  if (after >= base) return left;
  return Math.min(left, halfUpShare(fee, after - before, base, p.currency));
}

export function feeInRefund(p: FeeHeld, grossMicros: number): number {
  const fee = n(p.fee_micros);
  if (fee <= 0 || grossMicros <= 0) return 0;
  const left = Math.max(0, fee - n(p.fee_refunded_micros));
  if (n(p.refunded_micros) + grossMicros >= n(p.amount_micros)) return left;
  return Math.min(left, grossMicros, halfUpShare(fee, grossMicros, n(p.amount_micros) - n(p.tip_micros), p.currency));
}

export const SURCHARGE_POSTURE: 'warn' | 'block' = 'warn';

export const SURCHARGE_NOTICE =
  'Passing card fees on to payers is restricted or not allowed in some countries and states, and card networks set limits and ask for notice. Check the rules where you and your customers are before switching it on.';

export function surchargeCheck(fee: ProcessingFee, account: Pick<AccountRow, 'id' | 'provider'>): string[] {
  if (!fee.on) return [];
  if (SURCHARGE_POSTURE === 'block') throw invalid('on', `Payment account ${account.id} (${account.provider}) may not pass a fee on here. ${SURCHARGE_NOTICE}`);
  return [SURCHARGE_NOTICE];
}

export function confirmedFee(feeMicros: number, currency: string, confirm: { amountMicros: number; currency: string } | undefined): void {
  if (feeMicros === 0 && (confirm === undefined || confirm.amountMicros >= 0)) return;
  if (confirm === undefined) {
    throw invalid('confirmFee', `This payment carries a processing fee of ${format(feeMicros, currency)}: confirm it (confirmFee) to pay.`);
  }
  if (confirm.currency !== currency || confirm.amountMicros < feeMicros) {
    throw invalid('confirmFee', `The processing fee is now ${format(feeMicros, currency)}. Confirm the new fee to pay.`);
  }
}

export const payerOnPage = (context: Pick<ToolContext, 'tenant'>): boolean => context.tenant.principal.kind === 'visitor';

export function payerFee(account: Pick<AccountRow, 'id' | 'provider' | 'processing_fee'>, baseMicros: number, currency: string, method: string): number {
  const terms = processingFeeOf(account);
  const fee = feeOn(terms, baseMicros, currency, method);
  if (fee > 0) surchargeCheck(terms, account);
  return fee;
}

export const CHECKOUT_FEE_METHODS: readonly string[] = ['card'];

export function feeShown(account: Pick<AccountRow, 'processing_fee'> | null, baseMicros: number, currency: string, pageMethods: readonly string[]): z.output<typeof ProcessingFeeShown> {
  const terms = processingFeeOf(account);
  const methods = terms.methods.filter((m) => pageMethods.includes(m));
  const method = methods[0];
  if (!terms.on || method === undefined || (terms.basisPoints === 0 && terms.flat === null)) return null;
  return {
    basisPoints: terms.basisPoints,
    flat: terms.flat === null ? null : { amountMicros: terms.flat.amountMicros, currency: terms.flat.currency },
    methods,
    onDueNow: { amountMicros: feeOn(terms, baseMicros, currency, method), currency },
  };
}
