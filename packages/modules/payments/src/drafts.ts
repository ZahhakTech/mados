// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Place } from '@mados/record-core';
import { sameValue, type ToolContext } from '@mados/tools';
import { type Deps, KIND_TABLES, dbOf, invalid, logRow, snap } from './common.ts';
import type { DiscountGiven } from './invoice-terms.ts';
import { type Priced, priceLines } from './pricing.ts';
import { Id, LineInput, type z } from './schemas.ts';
import type { StoredLine } from './store.ts';
import { contactBuyer, taxBook } from './tax.ts';

export const DraftLine = LineInput.extend({ id: Id.optional(), taxRateId: Id.nullable().optional() });
export type DraftLine = z.output<typeof DraftLine>;

export async function draftLines(
  context: ToolContext,
  deps: Deps,
  place: Place,
  sale: { contactId: string; paymentAccountId: string | null; automaticTax?: boolean | null; discount?: DiscountGiven | null },
  given: readonly DraftLine[] | undefined,
  document: string,
  current: readonly StoredLine[] = [],
  currency?: string,
): Promise<Priced | null> {
  if (given === undefined) return null;
  if (given.length === 0) throw invalid('lines', `${document} needs at least one line.`);
  const db = dbOf(context);
  const lines = given.map(({ taxRateId, ...line }) => {
    const rate = taxRateId === undefined ? (current.find((l) => l.id === line.id)?.taxRateId ?? null) : taxRateId;
    return rate === null ? line : { ...line, taxRateId: rate };
  });
  return priceLines(db, place, lines, await contactBuyer(db, place, sale.contactId), await taxBook(db, place, { deps, paymentAccountId: sale.paymentAccountId, automatic: sale.automaticTax ?? null }), 'lines', {
    discount: sale.discount ?? null,
    currency,
  });
}

export function sameLines(priced: Priced | null, lines: readonly StoredLine[]): boolean {
  return priced === null || sameValue(priced.lines, lines);
}

export async function changeDraft(context: ToolContext, kind: 'invoice' | 'estimate', place: Place, id: string, columns: Readonly<Record<string, unknown>>): Promise<void> {
  const db = dbOf(context);
  const names = Object.keys(columns);
  const before = await snap(db, kind, place, id);
  await db.query(
    `UPDATE payments.${KIND_TABLES[kind]} SET ${names.map((name, i) => `${name} = $${i + 4}`).join(', ')}, version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, id, ...names.map((name) => columns[name])],
  );
  await logRow(context, kind, place, id, before);
}
