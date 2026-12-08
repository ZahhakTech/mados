// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { CATALOGUE, type AccountRow, type Deps, accountOf, canTakePayments, dbOf, invalid, logRow, notFound, one, payTool, placeOf, providerOf, rows, salesAccount, snap } from '../common.ts';
import { isWholeMinor } from '../money.ts';
import { ProviderRefusal, type ProviderPrice, type ProviderProduct } from '../providers.ts';
import { Id, z } from '../schemas.ts';
import type { PriceRow } from '../store.ts';
import { addProduct, changeProduct } from './catalogue.ts';

const keyOf = (account: AccountRow, id: string): string => `${account.provider}:${account.provider_account_id}:${id}`;

type PriceIn = { amount: { amountMicros: number; currency: string }; recurring?: { interval: 'day' | 'week' | 'month' | 'year'; every: number } };

const priceIn = (p: ProviderPrice): PriceIn => ({ amount: { amountMicros: p.amountMicros, currency: p.currency }, ...(p.recurring === null ? {} : { recurring: p.recurring }) });

async function keep(context: ToolContext, db: ClientBase, place: Place, kind: 'product' | 'price', id: string, key: string): Promise<void> {
  const before = await snap(db, kind, place, id);
  await db.query(`UPDATE payments.${kind === 'product' ? 'products' : 'prices'} SET import_key = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, key]);
  await logRow(context, kind, place, id, before);
}

export function providerImportTools(deps: Deps): AnyTool[] {
  const importProducts = payTool({
    name: 'payments.products.import',
    title: 'Import products from the payment provider',
    description:
      "Brings in the products a Payment account already has at its provider (Stripe), a page at a time: each product on sale there with its prices on sale, in their own currency, one-time or recurring with their interval. A product imported before is not made again and keeps its name, description and prices as they are here; it only gains the prices the provider has added since. A price that is tiered, metered or has no fixed amount is left out, and a product with no price to bring is skipped, with the reason. Nothing changes at the provider. Pass the cursor answered to bring the next page; null means all were read.",
    input: z.object({
      paymentAccountId: Id.optional().describe('The Payment account to import from; left out, the one new sales use.'),
      cursor: z.string().min(1).max(200).optional(),
      limit: wholeNumber({ min: 1, max: 50 }).default(20),
    }),
    output: z.object({
      products: z.array(z.object({ id: Id, providerProductId: z.string(), name: z.string(), result: z.enum(['created', 'prices-added', 'unchanged']), pricesAdded: z.number().int() })),
      skipped: z.array(z.object({ providerProductId: z.string(), name: z.string(), reason: z.string() })),
      cursor: z.string().nullable(),
    }),
    tables: ['payments.products', 'payments.prices', 'records', 'record_state'],
    actionClass: 'reversible',
    action: 'create',
    copy: CATALOGUE,
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const account = input.paymentAccountId === undefined ? await salesAccount(db, place) : await accountOf(db, context.tenant, input.paymentAccountId);
      if (!account) {
        if (input.paymentAccountId !== undefined) throw notFound();
        throw invalid('paymentAccountId', 'This Sub-account has no ready Payment account to import products from: connect one in Payments first.');
      }
      if (!canTakePayments(account)) throw invalid('paymentAccountId', 'That Payment account is not ready, so its products cannot be read yet.');
      const provider = providerOf(deps, account.provider);
      if (!provider.listProducts) throw invalid('paymentAccountId', `${provider.title} keeps no catalogue that can be imported here.`);
      let page: { products: ProviderProduct[]; cursor: string | null };
      try {
        page = await provider.listProducts({ providerAccountId: account.provider_account_id, limit: input.limit, ...(input.cursor === undefined ? {} : { cursor: input.cursor }) });
      } catch (error) {
        if (error instanceof ProviderRefusal) throw invalid(input.cursor === undefined ? 'paymentAccountId' : 'cursor', `${provider.title} would not list the products: ${error.message}`);
        throw error;
      }
      const products: { id: string; providerProductId: string; name: string; result: 'created' | 'prices-added' | 'unchanged'; pricesAdded: number }[] = [];
      const skipped: { providerProductId: string; name: string; reason: string }[] = [];
      for (const theirs of page.products) {
        const prices = theirs.prices.filter((p) => p.amountMicros >= 0 && isWholeMinor(p.amountMicros, p.currency));
        const productKey = keyOf(account, theirs.id);
        const ours = await one<{ id: string; name: string; trashed_at: Date | null }>(db, 'SELECT id, name, trashed_at FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND import_key = $3 AND deleted_at IS NULL FOR UPDATE', [
          place.subAccountId,
          place.accountId,
          productKey,
        ]);
        if (!ours) {
          if (prices.length === 0) {
            skipped.push({ providerProductId: theirs.id, name: theirs.name, reason: theirs.prices.length === 0 ? 'It has no price on sale with a fixed amount.' : 'Its prices are not whole amounts of their currency.' });
            continue;
          }
          const made = await addProduct(context, { name: theirs.name, ...(theirs.description === null ? {} : { description: theirs.description }), prices: prices.map(priceIn) });
          await keep(context, db, place, 'product', made.id, productKey);
          for (const [i, price] of prices.entries()) {
            const id = made.priceIds[i];
            if (id !== undefined) await keep(context, db, place, 'price', id, keyOf(account, price.id));
          }
          products.push({ id: made.id, providerProductId: theirs.id, name: theirs.name, result: 'created', pricesAdded: prices.length });
          continue;
        }
        const known = await rows<PriceRow & { import_key: string | null; deleted_at: Date | null }>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 ORDER BY position, id', [place.subAccountId, place.accountId, ours.id]);
        const keys = new Set(known.flatMap((p) => (p.import_key === null ? [] : [p.import_key])));
        const fresh = prices.filter((p) => !keys.has(keyOf(account, p.id)));
        if (fresh.length === 0 || ours.trashed_at !== null) {
          products.push({ id: ours.id, providerProductId: theirs.id, name: ours.name, result: 'unchanged', pricesAdded: 0 });
          continue;
        }
        const onSale = known.filter((p) => p.deleted_at === null && p.active);
        const changed = await changeProduct(context, {
          id: ours.id,
          prices: [
            ...onSale.map((p) => ({ id: p.id, amount: { amountMicros: Number(p.amount_micros), currency: p.currency }, ...(p.interval === null ? {} : { recurring: { interval: p.interval, every: p.every ?? 1 } }), active: true })),
            ...fresh.map(priceIn),
          ],
        });
        for (const [i, price] of fresh.entries()) {
          const id = changed.priceIds[onSale.length + i];
          if (id !== undefined) await keep(context, db, place, 'price', id, keyOf(account, price.id));
        }
        products.push({ id: ours.id, providerProductId: theirs.id, name: ours.name, result: 'prices-added', pricesAdded: fresh.length });
      }
      const out = { products, skipped, cursor: page.cursor };
      return products.some((p) => p.result !== 'unchanged') ? out : kept(context, out);
    },
  });

  return [importProducts];
}
