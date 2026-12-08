// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Problem } from '../format.ts';
import type { Definition } from './definition.ts';

export const SUBMISSION_REFERENCE = 'sites.submission';

const MOST = 1000;

export type CheckoutItem =
  | { priceId: string; quantity: number }
  | { amount: { amountMicros: number; currency: string }; name: string; reference: { kind: string; id: string }; quantity: number };

export interface Sale {
  items: CheckoutItem[];
  answers: Record<string, unknown>;
  taxed: boolean;
}

function minorDigits(currency: string): number | null {
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  try {
    const digits: number | undefined = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
    return digits ?? 2;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function saleOf(definition: Definition, answers: Readonly<Record<string, unknown>>, submissionId: string): { sale: Sale; problems: Problem[] } {
  const items: CheckoutItem[] = [];
  const kept: Record<string, unknown> = {};
  const problems: Problem[] = [];
  let taxed = false;
  for (const field of definition.fields) {
    if (field.type !== 'payment' || field.payment === undefined) continue;
    const value = answers[field.key];
    if (value === undefined || value === null || value === false) continue;
    const at = `answers.${field.key}`;
    const payment = field.payment;
    if (payment.tax === true) taxed = true;
    if (payment.priceIds !== undefined && payment.priceIds.length > 0) {
      const offered = payment.priceIds;
      const list: unknown[] = Array.isArray(value) ? value : [value];
      const picked: unknown[] = value === true ? offered.map((priceId) => ({ priceId })) : list.map((v) => (typeof v === 'string' ? { priceId: v } : v));
      const bought: { priceId: string; quantity: number }[] = [];
      for (const pick of picked) {
        if (!isRecord(pick) || typeof pick['priceId'] !== 'string') {
          problems.push({ path: at, message: `Choose what to buy in ${field.label}: ${offered.length === 1 ? 'tick it' : 'one of the prices it offers'}.` });
          continue;
        }
        const priceId = pick['priceId'];
        if (!offered.includes(priceId)) {
          problems.push({ path: at, message: `${field.label} does not sell that price.` });
          continue;
        }
        const quantity = pick['quantity'] ?? 1;
        if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MOST) {
          problems.push({ path: at, message: `Buy between 1 and ${MOST} of each item in ${field.label}.` });
          continue;
        }
        bought.push({ priceId, quantity });
      }
      for (const entry of bought) items.push(entry);
      kept[field.key] = bought;
      continue;
    }
    if (payment.donation !== undefined) {
      const minimum = payment.donation.minimum;
      const gift = isRecord(value) ? value : null;
      const micros = gift?.['amountMicros'];
      const currency = gift?.['currency'];
      const digits = typeof currency === 'string' ? minorDigits(currency) : null;
      if (typeof micros !== 'number' || !Number.isInteger(micros) || typeof currency !== 'string' || digits === null) {
        problems.push({ path: at, message: `${field.label} must be an amount, such as ${(minimum.amountMicros / 1e6).toFixed(2)} ${minimum.currency}.` });
      } else if (currency !== minimum.currency) {
        problems.push({ path: at, message: `${field.label} is given in ${minimum.currency}, not ${currency}.` });
      } else if (micros < minimum.amountMicros) {
        problems.push({ path: at, message: `${field.label} must be at least ${(minimum.amountMicros / 1e6).toFixed(digits)} ${minimum.currency}.` });
      } else if (micros % 10 ** (6 - digits) !== 0) {
        problems.push({ path: at, message: `${field.label} must be a whole number of ${digits === 0 ? 'units' : 'cents'}.` });
      } else {
        items.push({ amount: { amountMicros: micros, currency }, name: field.label, reference: { kind: SUBMISSION_REFERENCE, id: submissionId }, quantity: 1 });
        kept[field.key] = { amountMicros: micros, currency };
      }
      continue;
    }
    if (payment.amount !== undefined && payment.amount.amountMicros > 0) {
      items.push({ amount: payment.amount, name: field.label, reference: { kind: SUBMISSION_REFERENCE, id: submissionId }, quantity: 1 });
      kept[field.key] = true;
    }
  }
  return { sale: { items, answers: kept, taxed }, problems };
}

export function taxAddress(raw: unknown): { address: { lines: string[]; city: string | null; region: string | null; postalCode: string; country: string } | null; problems: Problem[] } {
  const a = isRecord(raw) ? raw : {};
  const text = (key: string) => {
    const value = a[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const problems: Problem[] = [];
  const country = text('country')?.toUpperCase() ?? null;
  const postalCode = text('postalCode');
  if (country === null || !/^[A-Z]{2}$/.test(country)) problems.push({ path: 'address.country', message: 'Give the country of the address, such as FR, to work out the tax.' });
  if (postalCode === null) problems.push({ path: 'address.postalCode', message: 'Give the postcode of the address to work out the tax.' });
  if (country === null || postalCode === null || problems.length > 0) return { address: null, problems };
  const lines = Array.isArray(a['lines']) ? a['lines'].filter((l): l is string => typeof l === 'string' && l.trim() !== '').map((l) => l.trim()) : [];
  return { address: { lines, city: text('city'), region: text('region'), postalCode, country }, problems };
}
