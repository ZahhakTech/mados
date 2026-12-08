// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { wholeNumber } from '@mados/tools';
import { NUMBER_PREFIX, type SettingsRow, invalid } from './common.ts';
import { type FeePolicy, type StoredLateFee, type StoredTips, LateFeeInput, TipsInput, lateFeeOut, lateFeeStored, policyOf, tipsOut, tipsStored } from './invoice-terms.ts';
import { LateFee, Settings, Tips, z } from './schemas.ts';

export const DUE_DAYS = 14;

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const Prefix = z.string().regex(NUMBER_PREFIX, 'A prefix is 1 to 20 letters, digits, spaces or . _ / # -, and does not end in a digit.').nullable().optional();

export const InvoicingInput = z.object({
  business: z.object({ name: text(200), logoUrl: z.url().max(2000).nullable().optional(), address: text(1000), phone: text(50), website: text(500) }).optional(),
  sender: z.object({ fromName: text(200), fromEmail: z.email().max(320).nullable().optional(), fromNumber: text(50) }).optional(),
  invoices: z.object({ title: text(100), terms: text(20_000), prefix: Prefix, dueDays: wholeNumber({ min: 0, max: 3650 }).nullable().optional() }).optional(),
  estimates: z.object({ title: text(100), terms: text(20_000), prefix: Prefix, expiryDays: wholeNumber({ min: 1, max: 3650 }).nullable().optional() }).optional(),
  partialPayments: z.object({ allowed: z.boolean().optional(), minimumBps: wholeNumber({ min: 1, max: 10_000 }).nullable().optional() }).optional(),
  tips: TipsInput.nullable().optional(),
  lateFee: z
    .preprocess((v) => (v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !((k === 'amount' || k === 'bps') && x === null))) : v), LateFeeInput)
    .nullable()
    .optional(),
  receipts: z.object({ title: text(100), prefix: Prefix, startNumber: wholeNumber({ min: 1 }).nullable().optional(), subject: text(300) }).optional(),
});
export type InvoicingGiven = z.output<typeof InvoicingInput>;

export const Invoicing = z.object({
  business: z.object({ name: z.string().nullable(), logoUrl: z.string().nullable(), address: z.string().nullable(), phone: z.string().nullable(), website: z.string().nullable() }),
  sender: z.object({ fromName: z.string().nullable(), fromEmail: z.string().nullable(), fromNumber: z.string().nullable() }),
  invoices: z.object({ title: z.string().nullable(), terms: z.string().nullable(), prefix: z.string(), dueDays: z.number().int() }),
  estimates: z.object({ title: z.string().nullable(), terms: z.string().nullable(), prefix: z.string(), expiryDays: z.number().int().nullable() }),
  partialPayments: z.object({ allowed: z.boolean(), minimumBps: z.number().int().nullable() }),
  lateFee: LateFee.nullable(),
  tips: Tips.nullable(),
  receipts: z.object({ title: z.string().nullable(), prefix: z.string().nullable(), startNumber: z.number().int().nullable(), subject: z.string().nullable() }),
});

export interface InvoicingStored {
  business?: { name?: string | null; logoUrl?: string | null; address?: string | null; phone?: string | null; website?: string | null };
  sender?: { fromName?: string | null; fromEmail?: string | null; fromNumber?: string | null };
  invoices?: { title?: string | null; terms?: string | null; prefix?: string | null; dueDays?: number | null };
  estimates?: { title?: string | null; terms?: string | null; prefix?: string | null; expiryDays?: number | null };
  partialPayments?: { allowed?: boolean; minimumBps?: number | null };
  lateFee?: (StoredLateFee & { currency: string }) | null;
  tips?: (StoredTips & { currency: string }) | null;
  receipts?: { title?: string | null; prefix?: string | null; startNumber?: number | null; subject?: string | null };
}

const kept = (settings: Pick<SettingsRow, 'invoicing'>): InvoicingStored => settings.invoicing ?? {};
const filled = (value: string | null | undefined): string | null => (value === undefined || value === null || value === '' ? null : value);

export const invoicePrefix = (settings: Pick<SettingsRow, 'invoicing'>): string => filled(kept(settings).invoices?.prefix) ?? 'INV-';
export const estimatePrefix = (settings: Pick<SettingsRow, 'invoicing'>): string => filled(kept(settings).estimates?.prefix) ?? 'EST-';
export const dueDaysOf = (settings: Pick<SettingsRow, 'invoicing'>): number => kept(settings).invoices?.dueDays ?? DUE_DAYS;
export const expiryDaysOf = (settings: Pick<SettingsRow, 'invoicing'>): number | null => kept(settings).estimates?.expiryDays ?? null;
export const invoiceTerms = (settings: Pick<SettingsRow, 'invoicing'>): string | null => filled(kept(settings).invoices?.terms);
export const estimateTitle = (settings: Pick<SettingsRow, 'invoicing'>): string | null => filled(kept(settings).estimates?.title);
export const estimateTerms = (settings: Pick<SettingsRow, 'invoicing'>): string | null => filled(kept(settings).estimates?.terms);
export const partialAllowed = (settings: Pick<SettingsRow, 'invoicing'>): boolean => kept(settings).partialPayments?.allowed ?? false;
export const partialMinimumBps = (settings: Pick<SettingsRow, 'invoicing'>): number | null => kept(settings).partialPayments?.minimumBps ?? null;

export function defaultTips(settings: Pick<SettingsRow, 'invoicing'>, currency: string): StoredTips | null {
  const tips = kept(settings).tips ?? null;
  if (tips === null || (tips.kind === 'amount' && tips.currency !== currency)) return null;
  return { kind: tips.kind, values: tips.values };
}

export function defaultFeePolicy(settings: SettingsRow, currency: string): FeePolicy | null {
  const full = kept(settings).lateFee ?? null;
  if (full !== null) {
    const amounts = full.kind === 'amount' || (full.maxMicros ?? null) !== null;
    return amounts && full.currency !== currency ? null : policyOf(full);
  }
  if (settings.late_fee_micros === null || Number(settings.late_fee_micros) <= 0 || settings.late_fee_after_days === null || (settings.late_fee_currency ?? currency) !== currency) return null;
  return { flatMicros: Number(settings.late_fee_micros), bps: null, firstDay: settings.late_fee_after_days, every: null, maxMicros: null };
}

function defaultFeeOut(settings: SettingsRow): z.output<typeof LateFee> | null {
  const full = kept(settings).lateFee ?? null;
  if (full !== null) return lateFeeOut(full, full.currency);
  if (settings.late_fee_micros === null || settings.late_fee_after_days === null) return null;
  const currency = settings.late_fee_currency ?? 'USD';
  return { kind: 'amount', amount: { amountMicros: Number(settings.late_fee_micros), currency }, bps: null, graceDays: Math.max(0, settings.late_fee_after_days - 1), every: null, max: null };
}

export function invoicingOut(settings: SettingsRow): z.output<typeof Invoicing> {
  const s = kept(settings);
  const tips = s.tips ?? null;
  return {
    business: { name: filled(s.business?.name), logoUrl: filled(s.business?.logoUrl), address: filled(s.business?.address), phone: filled(s.business?.phone), website: filled(s.business?.website) },
    sender: { fromName: filled(s.sender?.fromName), fromEmail: filled(s.sender?.fromEmail), fromNumber: filled(s.sender?.fromNumber) },
    invoices: { title: filled(s.invoices?.title), terms: filled(s.invoices?.terms), prefix: invoicePrefix(settings), dueDays: dueDaysOf(settings) },
    estimates: { title: filled(s.estimates?.title), terms: filled(s.estimates?.terms), prefix: estimatePrefix(settings), expiryDays: expiryDaysOf(settings) },
    partialPayments: { allowed: partialAllowed(settings), minimumBps: partialMinimumBps(settings) },
    lateFee: defaultFeeOut(settings),
    tips: tips === null ? null : tipsOut(tips, tips.currency),
    receipts: { title: filled(s.receipts?.title), prefix: filled(s.receipts?.prefix), startNumber: s.receipts?.startNumber ?? null, subject: filled(s.receipts?.subject) },
  };
}

function over<T extends object>(current: T | undefined, given: Partial<{ [K in keyof T]: T[K] | undefined }> | undefined): T | undefined {
  if (given === undefined) return current;
  const next: Record<string, unknown> = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(given)) {
    if (value === undefined) continue;
    if (value === null || value === '') delete next[key];
    else next[key] = value;
  }
  return next as T;
}

export function invoicingWith(current: InvoicingStored, given: InvoicingGiven | undefined, lateFee: z.output<typeof LateFeeInput> | null | undefined, currency: string): InvoicingStored {
  const next: InvoicingStored = { ...current };
  const set = <K extends keyof InvoicingStored>(key: K, value: InvoicingStored[K] | undefined): void => {
    if (value === undefined || (typeof value === 'object' && value !== null && Object.keys(value).length === 0)) delete next[key];
    else next[key] = value;
  };
  if (given !== undefined) {
    set('business', over(current.business, given.business));
    set('sender', over(current.sender, given.sender));
    set('invoices', over(current.invoices, given.invoices));
    set('estimates', over(current.estimates, given.estimates));
    set('partialPayments', over(current.partialPayments, given.partialPayments));
    set('receipts', over(current.receipts, given.receipts));
    if (given.tips !== undefined) {
      const named = given.tips?.amounts?.find((a) => a.currency !== undefined)?.currency ?? currency;
      const tips = tipsStored(given.tips, named, 'invoicing.tips');
      set('tips', tips === null ? undefined : { ...tips, currency: named });
    }
  }
  if (lateFee !== undefined) {
    if (lateFee === null || lateFee.kind === 'none') delete next.lateFee;
    else {
      const named = (lateFee.kind === 'amount' ? lateFee.amount.currency : undefined) ?? lateFee.max?.currency ?? currency;
      const stored = lateFeeStored(lateFee, named, 'lateFee');
      if (stored === null) throw invalid('lateFee', 'Give a late fee, or null for none.');
      next.lateFee = { ...stored, currency: named };
    }
  }
  return next;
}

export const SettingsOut = Settings.extend({ invoicing: Invoicing });
