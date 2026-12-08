// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7 } from '@mados/tools';
import { placeCurrency, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { invalid, one } from './common.ts';
import { type DiscountGiven, discountOff } from './invoice-terms.ts';
import { allot, format, isWholeMinor, sum, times } from './money.ts';
import type { LineInput } from './schemas.ts';
import { type StoredLine, type TaxRateRow, type VariantRow, sellingPrice, variantUnit } from './store.ts';
import { type Buyer, type TaxBook, saleTax, withTax } from './tax.ts';

export interface Priced {
  lines: StoredLine[];
  currency: string;
  subtotal: number;
  tax: number;
  total: number;
  discount: number;
}

export function totals(lines: readonly StoredLine[], currency: string): Priced {
  const counted = lines.filter((l) => !l.optional || l.chosen === true);
  const total = sum(currency, counted.map((l) => ({ amountMicros: l.totalMicros, currency })), 'lines').amountMicros;
  const tax = sum(currency, counted.map((l) => ({ amountMicros: l.taxMicros, currency })), 'lines').amountMicros;
  const discount = sum(currency, counted.map((l) => ({ amountMicros: l.discountMicros ?? 0, currency })), 'lines').amountMicros;
  return { lines: [...lines], currency, subtotal: total - tax, tax, total, discount };
}

export type KeptLine<L> = Omit<L, 'unitAmount'> & { unitAmount?: { amountMicros: number; currency: string } };

export function withLineCurrency<L extends { unitAmount?: { amountMicros: number; currency?: string | undefined } | undefined }>(lines: readonly L[], currency: string): KeptLine<L>[] {
  return lines.map((line) => {
    const { unitAmount, ...rest } = line;
    return unitAmount === undefined ? rest : { ...rest, unitAmount: { amountMicros: unitAmount.amountMicros, currency: unitAmount.currency ?? currency } };
  });
}

export async function priceLines(
  db: ClientBase,
  place: Place,
  given: readonly (LineInput & { id?: string | undefined })[],
  buyer: Buyer,
  book: TaxBook,
  path = 'lines',
  options: { discount?: DiscountGiven | null | undefined; currency?: string | undefined } = {},
): Promise<Priced> {
  const found: { line: LineInput & { id?: string | undefined }; at: string; unit: number; productId: string | null; description: string; rate: TaxRateRow | undefined; gross: number }[] = [];
  let currency: string | null = null;
  for (const [i, line] of given.entries()) {
    const at = `${path}.${i}`;
    let unit: number;
    let lineCurrency: string;
    let productId: string | null = null;
    let description = line.description;
    if (line.priceId !== undefined) {
      const price = await sellingPrice(db, place, line.priceId);
      if (!price || price.product_trashed !== null) throw invalid(`${at}.priceId`, 'That price is not in the catalogue.');
      productId = price.product_id;
      unit = Number(price.amount_micros);
      lineCurrency = price.currency;
      description ??= price.product_name;
      if (line.variantId !== undefined) {
        const variant = await one<VariantRow>(db, 'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND product_id = $4 AND deleted_at IS NULL', [
          place.subAccountId,
          place.accountId,
          line.variantId,
          price.product_id,
        ]);
        if (!variant) throw invalid(`${at}.variantId`, 'That variant is not one of the product\'s.');
        unit = variantUnit(price, variant);
        const named = ` (${Object.values(variant.options).join(', ')})`;
        if (!description.endsWith(named)) description = `${description}${named}`;
      }
      if (line.unitAmount !== undefined) {
        if (line.unitAmount.currency !== undefined && line.unitAmount.currency !== price.currency) throw invalid(`${at}.unitAmount`, `This line's catalogue price is in ${price.currency}, so its amount cannot be in ${line.unitAmount.currency}.`);
        unit = line.unitAmount.amountMicros;
      }
    } else {
      if (line.unitAmount === undefined) throw invalid(`${at}.unitAmount`, 'A line without a catalogue price needs an amount.');
      unit = line.unitAmount.amountMicros;
      lineCurrency = line.unitAmount.currency ?? currency ?? options.currency ?? (await placeCurrency(db, place));
    }
    if (unit < 0) throw invalid(`${at}.unitAmount`, `A line cannot cost less than nothing (${format(unit, lineCurrency)}).`);
    if (!isWholeMinor(unit, lineCurrency)) throw invalid(`${at}.unitAmount`, 'A line amount must be a whole number of the currency\'s smallest unit, such as cents.');
    if (currency !== null && lineCurrency !== currency) throw invalid(`${at}`, `Every line of one document is in one currency; this line is in ${lineCurrency}, the others in ${currency}.`);
    currency = lineCurrency;
    let rate: TaxRateRow | undefined;
    if (line.taxRateId !== undefined) {
      rate = book.rates.find((r) => r.id === line.taxRateId);
      if (!rate) throw invalid(`${at}.taxRateId`, 'No such tax rate in this Sub-account.');
    }
    const gross = times({ amountMicros: unit, currency: lineCurrency }, line.quantity, `${at}.quantity`).amountMicros;
    found.push({ line, at, unit, productId, description: description ?? 'Item', rate, gross });
  }
  const c = currency ?? 'USD';
  const weights = found.map((f) => (f.line.optional ? 0 : f.gross));
  const base = sum(c, weights.map((amountMicros) => ({ amountMicros, currency: c })), path).amountMicros;
  const off = options.discount ? discountOff(options.discount, base, c) : 0;
  const shares = allot(off, weights, c);
  const lines: StoredLine[] = [];
  for (const [i, f] of found.entries()) {
    const share = shares[i] ?? 0;
    const net = f.gross - share;
    const tax = await saleTax(book, { productId: f.productId, amountMicros: net, currency: c, ...(f.rate === undefined ? {} : { rate: f.rate }) }, buyer);
    lines.push({
      id: f.line.id ?? uuidv7(),
      kind: 'item',
      productId: f.productId,
      priceId: f.line.priceId ?? null,
      variantId: f.line.variantId ?? null,
      description: f.description,
      quantity: f.line.quantity,
      unitMicros: f.unit,
      discountMicros: share === 0 ? null : share,
      taxRateBps: tax.rateBps,
      taxMicros: tax.amountMicros,
      totalMicros: withTax(net, tax, c, f.at),
      optional: f.line.optional ?? false,
      ...(f.rate === undefined ? {} : { taxRateId: f.rate.id }),
    });
  }
  return totals(lines, c);
}

export function inputsOf(lines: readonly StoredLine[], currency: string): (LineInput & { id: string })[] {
  return lines
    .filter((l) => l.kind === 'item')
    .map((l) => ({
      id: l.id,
      ...(l.priceId === null ? {} : { priceId: l.priceId }),
      ...(l.variantId === null ? {} : { variantId: l.variantId }),
      unitAmount: { amountMicros: l.unitMicros, currency },
      description: l.description,
      quantity: l.quantity,
      ...(typeof l.taxRateId === 'string' ? { taxRateId: l.taxRateId } : {}),
      ...(l.optional ? { optional: true } : {}),
    }));
}
