// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { monthsAfter } from '@mados/shared/local-time';
import { uuidv7, wholeNumber } from '@mados/tools';
import { invalid } from './common.ts';
import { allot, format, isWholeMinor, money, share } from './money.ts';
import { type Discount, FeeEvery, type LateFee, LineMoneyInput, LocalDate, type PaymentPart, type Tips, z } from './schemas.ts';

const DAY_MS = 86_400_000;
const dayStart = (date: string): number => Date.parse(`${date}T00:00:00Z`);

type Given = { amountMicros: number; currency?: string | undefined };

function inCurrency(given: Given, currency: string, path: string): number {
  if (given.currency !== undefined && given.currency !== currency) throw invalid(path, `This invoice is in ${currency}, so that amount cannot be in ${given.currency}.`);
  if (given.amountMicros < 0 || !isWholeMinor(given.amountMicros, currency)) throw invalid(path, "Give an amount of 0 or more in whole units of the currency's smallest unit, such as cents.");
  return given.amountMicros;
}

export const DiscountInput = z
  .object({ amount: LineMoneyInput.optional(), bps: wholeNumber({ min: 1, max: 10_000 }).optional() })
  .refine((v) => (v.amount === undefined) !== (v.bps === undefined), 'Give an amount or bps, one of them.');
export type DiscountGiven = z.output<typeof DiscountInput>;

export interface StoredDiscount {
  kind: 'amount' | 'percent';
  amountMicros?: number;
  bps?: number;
}

export function discountStored(given: DiscountGiven | null | undefined): StoredDiscount | null {
  if (given === null || given === undefined) return null;
  return given.bps !== undefined ? { kind: 'percent', bps: given.bps } : { kind: 'amount', amountMicros: given.amount?.amountMicros ?? 0 };
}

export function discountGiven(stored: StoredDiscount | null): DiscountGiven | null {
  if (stored === null) return null;
  return stored.kind === 'percent' ? { bps: stored.bps ?? 0 } : { amount: { amountMicros: stored.amountMicros ?? 0 } };
}

export function discountOut(stored: StoredDiscount | null, currency: string): z.output<typeof Discount> | null {
  if (stored === null) return null;
  return stored.kind === 'percent' ? { amount: null, bps: stored.bps ?? 0 } : { amount: money(stored.amountMicros ?? 0, currency), bps: null };
}

export function discountOff(given: DiscountGiven, baseMicros: number, currency: string, path = 'discount'): number {
  if (given.bps !== undefined) return share(baseMicros, given.bps, 10_000, currency);
  const off = inCurrency(given.amount ?? { amountMicros: 0 }, currency, `${path}.amount`);
  if (off > baseMicros) throw invalid(`${path}.amount`, `The discount (${format(off, currency)}) is more than the lines come to (${format(baseMicros, currency)}).`);
  return off;
}

export const TipsInput = z
  .object({ percentBps: z.array(wholeNumber({ min: 1, max: 10_000 })).min(1).max(3).optional(), amounts: z.array(LineMoneyInput).min(1).max(3).optional() })
  .refine((v) => (v.percentBps === undefined) !== (v.amounts === undefined), 'Give percentBps or amounts, one of them.');
export type TipsGiven = z.output<typeof TipsInput>;

export interface StoredTips {
  kind: 'percent' | 'amount';
  values: number[];
}

export function tipsStored(given: TipsGiven | null | undefined, currency: string, path = 'tips'): StoredTips | null {
  if (given === null || given === undefined) return null;
  if (given.percentBps !== undefined) return { kind: 'percent', values: given.percentBps };
  const values = (given.amounts ?? []).map((a, i) => inCurrency(a, currency, `${path}.amounts.${i}`));
  values.forEach((v, i) => {
    if (v === 0) throw invalid(`${path}.amounts.${i}`, 'A tip is more than nothing.');
  });
  return { kind: 'amount', values };
}

export function tipsGiven(stored: StoredTips | null): TipsGiven | null {
  if (stored === null) return null;
  return stored.kind === 'percent' ? { percentBps: stored.values } : { amounts: stored.values.map((amountMicros) => ({ amountMicros })) };
}

export function tipsOut(stored: StoredTips | null, currency: string): z.output<typeof Tips> | null {
  if (stored === null) return null;
  return stored.kind === 'percent' ? { percentBps: stored.values, amounts: null } : { percentBps: null, amounts: stored.values.map((v) => money(v, currency)) };
}

export function tipOf(stored: StoredTips | null, index: number, payingMicros: number, currency: string, path = 'tip'): number {
  const value = stored?.values[index];
  if (stored === null || value === undefined) throw invalid(path, stored === null ? 'This invoice takes no tips.' : `This invoice offers ${stored.values.length} tip ${stored.values.length === 1 ? 'value' : 'values'}; pick one by its position, from 0.`);
  return stored.kind === 'percent' ? share(payingMicros, value, 10_000, currency) : value;
}

export const PartInput = z.object({ dueOn: LocalDate, amount: LineMoneyInput.optional(), bps: wholeNumber({ min: 1, max: 10_000 }).optional() });
export const PaymentScheduleInput = z.array(PartInput).min(2).max(24);
export type PartsGiven = z.output<typeof PaymentScheduleInput>;

export interface StoredPart {
  id: string;
  dueOn: string;
  amountMicros: number;
  feeMicros: number;
  bps: number | null;
}

const sumOf = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

export function partsStored(given: PartsGiven, totalMicros: number, currency: string, issuedOn: string, path = 'paymentSchedule'): StoredPart[] {
  const shares = given.every((p) => p.bps !== undefined && p.amount === undefined);
  const amounts = given.every((p) => p.amount !== undefined && p.bps === undefined);
  if (!shares && !amounts) throw invalid(path, 'Give every part an amount, or every part bps: one way for the whole schedule.');
  given.forEach((p, i) => {
    if (p.dueOn < issuedOn) throw invalid(`${path}.${i}.dueOn`, `A part cannot be due (${p.dueOn}) before the invoice is issued (${issuedOn}).`);
    const before = given[i - 1];
    if (before !== undefined && p.dueOn <= before.dueOn) throw invalid(`${path}.${i}.dueOn`, 'Each part is due after the one before it.');
  });
  let split: number[];
  if (shares) {
    const bps = given.map((p) => p.bps ?? 0);
    if (sumOf(bps) !== 10_000) throw invalid(path, `The parts' shares come to ${sumOf(bps)} basis points; they must come to 10000 (100%).`);
    split = allot(totalMicros, bps, currency);
  } else {
    split = given.map((p, i) => inCurrency(p.amount ?? { amountMicros: 0 }, currency, `${path}.${i}.amount`));
    const sum = sumOf(split);
    if (sum !== totalMicros) throw invalid(path, `The parts come to ${format(sum, currency)}, and the invoice to ${format(totalMicros, currency)}: they must be the same.`);
  }
  split.forEach((v, i) => {
    if (v <= 0) throw invalid(`${path}.${i}`, 'Each part asks for more than nothing.');
  });
  return given.map((p, i) => ({ id: uuidv7(), dueOn: p.dueOn, amountMicros: split[i] ?? 0, feeMicros: 0, bps: shares ? (p.bps ?? 0) : null }));
}

export function partsGiven(parts: readonly StoredPart[]): PartsGiven {
  return parts.map((p) => (p.bps === null ? { dueOn: p.dueOn, amount: { amountMicros: p.amountMicros } } : { dueOn: p.dueOn, bps: p.bps }));
}

export function partsFor(parts: readonly StoredPart[], totalMicros: number, currency: string, issuedOn: string, path = 'paymentSchedule'): StoredPart[] {
  const again = partsStored(partsGiven(parts), totalMicros, currency, issuedOn, path);
  return again.map((p, i) => ({ ...p, id: parts[i]?.id ?? p.id }));
}

export interface PartState extends StoredPart {
  owedMicros: number;
  coveredMicros: number;
}

export function partStates(parts: readonly StoredPart[], coveredMicros: number): PartState[] {
  let left = coveredMicros;
  return parts.map((p) => {
    const owed = p.amountMicros + p.feeMicros;
    const covered = Math.min(owed, Math.max(0, left));
    left -= covered;
    return { ...p, owedMicros: owed, coveredMicros: covered };
  });
}

function partStatus(p: PartState, today: string, open: boolean): z.output<typeof PaymentPart>['status'] {
  if (p.coveredMicros >= p.owedMicros) return 'paid';
  if (open && p.dueOn < today) return 'overdue';
  if (p.coveredMicros > 0) return 'partly-paid';
  return !open || p.dueOn > today ? 'upcoming' : 'due';
}

export function partsOut(parts: readonly StoredPart[], coveredMicros: number, currency: string, today: string, open: boolean): z.output<typeof PaymentPart>[] {
  return partStates(parts, coveredMicros).map((p) => ({
    id: p.id,
    dueOn: p.dueOn,
    amount: money(p.owedMicros, currency),
    fee: money(p.feeMicros, currency),
    bps: p.bps,
    paid: money(p.coveredMicros, currency),
    status: partStatus(p, today, open),
  }));
}

export function nextPartDue(parts: readonly StoredPart[], coveredMicros: number): string | null {
  return partStates(parts, coveredMicros).find((p) => p.coveredMicros < p.owedMicros)?.dueOn ?? null;
}

export function partAmounts(parts: readonly StoredPart[], coveredMicros: number, today: string): { now: number; ends: number[] } {
  const ends: number[] = [];
  let through = 0;
  let now = 0;
  for (const p of partStates(parts, coveredMicros)) {
    const left = p.owedMicros - p.coveredMicros;
    if (left === 0) continue;
    through += left;
    ends.push(through);
    if (p.dueOn <= today || now === 0) now = through;
  }
  return { now, ends };
}

const feeTerms = {
  graceDays: wholeNumber({ min: 0, max: 365 }).default(0),
  every: FeeEvery.nullable().optional(),
  max: LineMoneyInput.nullable().optional(),
};
export const LateFeeInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('amount'), amount: LineMoneyInput, ...feeTerms }),
  z.object({ kind: z.literal('percent'), bps: wholeNumber({ min: 1, max: 10_000 }), ...feeTerms }),
]);
export type LateFeeGiven = z.output<typeof LateFeeInput>;

export interface StoredLateFee {
  kind: 'none' | 'amount' | 'percent';
  amountMicros?: number;
  bps?: number;
  graceDays?: number;
  every?: { count: number; unit: 'day' | 'month' } | null;
  maxMicros?: number | null;
}

export function lateFeeStored(given: LateFeeGiven | null | undefined, currency: string, path = 'lateFee'): StoredLateFee | null {
  if (given === null || given === undefined) return null;
  if (given.kind === 'none') return { kind: 'none' };
  const terms = { graceDays: given.graceDays, every: given.every ?? null, maxMicros: given.max === null || given.max === undefined ? null : inCurrency(given.max, currency, `${path}.max`) };
  if (given.kind === 'percent') return { kind: 'percent', bps: given.bps, ...terms };
  const amountMicros = inCurrency(given.amount, currency, `${path}.amount`);
  if (amountMicros === 0) throw invalid(`${path}.amount`, 'A late fee is more than nothing; give kind "none" for no late fee.');
  return { kind: 'amount', amountMicros, ...terms };
}

export function lateFeeGiven(stored: StoredLateFee | null): LateFeeGiven | null {
  if (stored === null) return null;
  if (stored.kind === 'none') return { kind: 'none' };
  const terms = { graceDays: stored.graceDays ?? 0, every: stored.every ?? null, max: stored.maxMicros === null || stored.maxMicros === undefined ? null : { amountMicros: stored.maxMicros } };
  return stored.kind === 'percent' ? { kind: 'percent', bps: stored.bps ?? 0, ...terms } : { kind: 'amount', amount: { amountMicros: stored.amountMicros ?? 0 }, ...terms };
}

export function lateFeeOut(stored: StoredLateFee | null, currency: string): z.output<typeof LateFee> | null {
  if (stored === null) return null;
  return {
    kind: stored.kind,
    amount: stored.kind === 'amount' ? money(stored.amountMicros ?? 0, currency) : null,
    bps: stored.kind === 'percent' ? (stored.bps ?? 0) : null,
    graceDays: stored.graceDays ?? 0,
    every: stored.every ?? null,
    max: stored.maxMicros === null || stored.maxMicros === undefined ? null : money(stored.maxMicros, currency),
  };
}

export interface FeePolicy {
  flatMicros: number | null;
  bps: number | null;
  firstDay: number;
  every: { count: number; unit: 'day' | 'month' } | null;
  maxMicros: number | null;
}

export function policyOf(stored: StoredLateFee): FeePolicy | null {
  if (stored.kind === 'none') return null;
  return {
    flatMicros: stored.kind === 'amount' ? (stored.amountMicros ?? 0) : null,
    bps: stored.kind === 'percent' ? (stored.bps ?? 0) : null,
    firstDay: (stored.graceDays ?? 0) + 1,
    every: stored.every ?? null,
    maxMicros: stored.maxMicros ?? null,
  };
}

export function feeAt(policy: FeePolicy, dueOn: string, k: number): number | null {
  const first = dayStart(dueOn) + policy.firstDay * DAY_MS;
  if (k === 0) return first;
  if (policy.every === null) return null;
  return policy.every.unit === 'month' ? monthsAfter(first, policy.every.count * k) : first + policy.every.count * k * DAY_MS;
}

export function feeDue(
  policy: FeePolicy,
  due: { dueOn: string; position: number; remainingMicros: number },
  roomMicros: number | null,
  now: number,
  currency: string,
): { fee: { amountMicros: number; feeNo: number } | null; next: number | null } {
  const none = { fee: null, next: null };
  if (due.remainingMicros <= 0 || (roomMicros !== null && roomMicros <= 0)) return none;
  let k = due.position;
  const first = feeAt(policy, due.dueOn, k);
  if (first === null) return none;
  if (first > now) return { fee: null, next: first };
  for (let i = 0; i < 3660; i++) {
    const after = feeAt(policy, due.dueOn, k + 1);
    if (after === null || after > now) break;
    k++;
  }
  let amountMicros = policy.flatMicros ?? share(due.remainingMicros, policy.bps ?? 0, 10_000, currency);
  if (roomMicros !== null) amountMicros = Math.min(amountMicros, roomMicros);
  if (amountMicros <= 0) return none;
  const spent = roomMicros !== null && roomMicros - amountMicros <= 0;
  return { fee: { amountMicros, feeNo: k }, next: spent ? null : feeAt(policy, due.dueOn, k + 1) };
}
