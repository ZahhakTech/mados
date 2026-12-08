// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { kept, sameValue, uuidv7, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import {
  CATALOGUE,
  type Deps,
  type Snap,
  dbOf,
  invalid,
  logRow,
  methodsOf,
  notFound,
  one,
  payTool,
  placeOf,
  rows,
  salesAccount,
  settingsOf,
  snap,
} from '../common.ts';
import { keepCouponExpiry } from '../coupons.ts';
import { placeCurrency } from '@mados/record-core';
import { LateFeeInput } from '../invoice-terms.ts';
import { InvoicingInput, SettingsOut, invoicingOut, invoicingWith } from '../invoicing.ts';
import { format, isWholeMinor } from '../money.ts';
import { addProductRecord, mirrorProductTrash } from '../records.ts';
import { PRODUCT_TOKEN } from '../product-reviews.ts';
import { Bps, CountryCode, Coupon, EXAMPLE_ID, Id, Instant, MoneyInput, PaymentMethodKind, PriceInput, Product, ShippingRate, TaxRate, Variant, usd, z } from '../schemas.ts';
import {
  type CouponRow,
  type ProductDetails,
  type PriceRow,
  type ShippingRow,
  type TaxRateRow,
  type VariantRow,
  couponOut,
  productOut,
  productRow,
  settingsOut,
  shippingOut,
  taxRateOut,
  taxRates,
  variantOut,
} from '../store.ts';

function checkAmount(path: string, amount: { amountMicros: number; currency: string }, what: string): void {
  if (amount.amountMicros < 0) throw invalid(path, `${what} cannot be negative (${format(amount.amountMicros, amount.currency)}).`);
  if (!isWholeMinor(amount.amountMicros, amount.currency)) throw invalid(path, `${what} must be a whole number of the currency's smallest unit, such as cents.`);
}

async function priceUsed(db: ClientBase, place: Place, priceId: string): Promise<boolean> {
  const found = await one<{ used: boolean }>(
    db,
    `SELECT EXISTS (SELECT 1 FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND lines @> jsonb_build_array(jsonb_build_object('priceId', $3::text)))
         OR EXISTS (SELECT 1 FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND lines @> jsonb_build_array(jsonb_build_object('priceId', $3::text)))
         OR EXISTS (SELECT 1 FROM payments.subscriptions WHERE sub_account_id = $1 AND account_id = $2 AND price_id = $3::uuid)
         OR EXISTS (SELECT 1 FROM payments.links WHERE sub_account_id = $1 AND account_id = $2 AND items @> jsonb_build_array(jsonb_build_object('priceId', $3::text)))
         OR EXISTS (SELECT 1 FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND lines @> jsonb_build_array(jsonb_build_object('priceId', $3::text))) AS used`,
    [place.subAccountId, place.accountId, priceId],
  );
  return found?.used === true;
}

async function insertPrice(context: ToolContext, place: Place, productId: string, price: z.output<typeof PriceInput>, position: number): Promise<string> {
  const id = uuidv7();
  await dbOf(context).query(
    `INSERT INTO payments.prices (sub_account_id, account_id, id, product_id, amount_micros, currency, interval, every, active, position, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp())`,
    [place.subAccountId, place.accountId, id, productId, price.amount.amountMicros, price.amount.currency, price.recurring?.interval ?? null, price.recurring?.every ?? null, price.active ?? true, position],
  );
  await addPublicToken(dbOf(context), { kind: 'payments.price', value: id });
  await logRow(context, 'price', place, id, null);
  return id;
}

function skuFor(name: string, options: Record<string, string>): string {
  const base = [name, ...Object.values(options)]
    .join('-')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${base}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

const sameOptions = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);

const ProductDetailsInput = {
  imageUrl: z.url().max(2000).nullable().optional().describe("Its picture: a media library file's address."),
  collection: z.string().trim().min(1).max(100).nullable().optional().describe('The collection it is listed under.'),
  taxCode: z.string().trim().min(1).max(100).nullable().optional().describe("Its tax code as the payment provider names it. Kept and answered; tax is not worked out from it yet."),
  seo: z
    .object({
      title: z.string().trim().max(200).nullable().optional(),
      description: z.string().trim().max(500).nullable().optional(),
      handle: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'A handle is lower-case letters and digits joined by hyphens.').max(200).nullable().optional(),
    })
    .optional(),
};
type DetailsGiven = { [K in keyof typeof ProductDetailsInput]?: z.output<(typeof ProductDetailsInput)[K]> };

function detailsWith(current: ProductDetails, given: DetailsGiven): ProductDetails {
  const next: ProductDetails = { ...current, ...(current.seo ? { seo: { ...current.seo } } : {}) };
  for (const key of ['imageUrl', 'collection', 'taxCode'] as const) {
    const value = given[key];
    if (value === undefined) continue;
    if (value === null || value === '') delete next[key];
    else next[key] = value;
  }
  if (given.seo !== undefined) {
    const seo: NonNullable<ProductDetails['seo']> = { ...(next.seo ?? {}) };
    for (const key of ['title', 'description', 'handle'] as const) {
      const value = given.seo[key];
      if (value === undefined) continue;
      if (value === null || value === '') delete seo[key];
      else seo[key] = value;
    }
    if (Object.keys(seo).length === 0) delete next.seo;
    else next.seo = seo;
  }
  return next;
}

export async function handleTaken(db: ClientBase, place: Place, handle: string, exceptId: string | null): Promise<boolean> {
  const held = await one<{ id: string }>(
    db,
    "SELECT id FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND details -> 'seo' ->> 'handle' = $3 AND ($4::uuid IS NULL OR id <> $4) LIMIT 1",
    [place.subAccountId, place.accountId, handle, exceptId],
  );
  return held !== undefined;
}

async function claimHandle(db: ClientBase, place: Place, handle: string | undefined, productId: string | null): Promise<void> {
  if (handle === undefined) return;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`payments.product-handle:${place.subAccountId}:${handle}`]);
  if (await handleTaken(db, place, handle, productId)) throw invalid('seo.handle', `Another product's page address already ends with "${handle}". Choose another handle.`);
}

const ProductAdd = z.object({ name: z.string().trim().min(1), description: z.string().optional(), prices: z.array(PriceInput).min(1), allowBackorders: z.boolean().optional(), ...ProductDetailsInput });

export const ProductChange = z.object({
  id: Id,
  name: z.string().trim().min(1).optional(),
  description: z.string().nullable().optional(),
  prices: z.array(PriceInput).optional(),
  options: z.array(z.object({ option: z.string().min(1), values: z.array(z.string().min(1)).min(1) })).optional(),
  variants: z
    .array(z.object({ options: z.record(z.string(), z.string()), sku: z.string().optional(), stock: wholeNumber({ min: 0 }).nullable().optional(), price: MoneyInput.optional() }))
    .optional(),
  allowBackorders: z.boolean().optional(),
  ...ProductDetailsInput,
});

export async function addProduct(context: ToolContext, input: z.output<typeof ProductAdd>): Promise<{ id: string; priceIds: string[] }> {
  const place = placeOf(context);
  const db = dbOf(context);
  input.prices.forEach((p, i) => checkAmount(`prices.${i}.amount`, p.amount, `The price ${format(p.amount.amountMicros, p.amount.currency)}`));
  const id = uuidv7();
  const details = detailsWith({}, input);
  await claimHandle(db, place, details.seo?.handle, null);
  await db.query(
    `INSERT INTO payments.products (sub_account_id, account_id, id, name, description, allow_backorders, details, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())`,
    [place.subAccountId, place.accountId, id, input.name, input.description ?? null, input.allowBackorders ?? false, JSON.stringify(details)],
  );
  await addProductRecord(db, place, id);
  await addPublicToken(db, { kind: PRODUCT_TOKEN, value: id });
  await logRow(context, 'product', place, id, null);
  let position = 0;
  const priceIds: string[] = [];
  for (const price of input.prices) priceIds.push(await insertPrice(context, place, id, { ...price, active: price.active ?? true }, position++));
  return { id, priceIds };
}

export async function changeProduct(context: ToolContext, input: z.output<typeof ProductChange>): Promise<{ id: string; changes: number; priceIds: string[] }> {
  const place = placeOf(context);
  const db = dbOf(context);
  const product = await productRow(db, place, input.id, { lock: true });
  if (!product) throw notFound();
  let changes = 0;
  const productBefore = await snap(db, 'product', place, product.id);
  const nextName = input.name ?? product.name;
  const nextDescription = input.description === undefined ? product.description : input.description;
  const nextOptions = input.options ?? product.options;
  const nextBackorders = input.allowBackorders ?? product.allow_backorders;
  const nextDetails = detailsWith(product.details ?? {}, input);
  if (nextDetails.seo?.handle !== product.details?.seo?.handle) await claimHandle(db, place, nextDetails.seo?.handle, product.id);
  const productChanged =
    nextName !== product.name || nextDescription !== product.description || !sameValue(nextOptions, product.options) || nextBackorders !== product.allow_backorders || !sameValue(nextDetails, product.details ?? {});
  if (productChanged) {
    await db.query(
      'UPDATE payments.products SET name = $4, description = $5, options = $6, allow_backorders = $7, details = $8, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
      [place.subAccountId, place.accountId, product.id, nextName, nextDescription, JSON.stringify(nextOptions), nextBackorders, JSON.stringify(nextDetails)],
    );
    await logRow(context, 'product', place, product.id, productBefore);
    changes++;
  }

  const priceIds: string[] = [];
  if (input.prices) {
    input.prices.forEach((p, i) => checkAmount(`prices.${i}.amount`, p.amount, `The price ${format(p.amount.amountMicros, p.amount.currency)}`));
    const existing = await rows<PriceRow>(
      db,
      'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL ORDER BY position, id FOR UPDATE',
      [place.subAccountId, place.accountId, product.id],
    );
    const keptIds = new Set<string>();
    let position = existing.reduce((max, p) => Math.max(max, p.position + 1), 0);
    for (const [i, given] of input.prices.entries()) {
      if (given.id === undefined) {
        priceIds.push(await insertPrice(context, place, product.id, given, position++));
        changes++;
        continue;
      }
      const old = existing.find((p) => p.id === given.id);
      if (!old) throw invalid(`prices.${i}.id`, 'No such price on this product.');
      keptIds.add(old.id);
      priceIds.push(old.id);
      const recurring = given.recurring ?? (old.interval === null ? undefined : { interval: old.interval, every: old.every ?? 1 });
      const sameAmount = Number(old.amount_micros) === given.amount.amountMicros && old.currency === given.amount.currency;
      const sameRecurring = (recurring?.interval ?? null) === old.interval && (recurring?.every ?? null) === (old.interval === null ? null : (old.every ?? 1));
      const active = given.active ?? true;
      if (sameAmount && sameRecurring) {
        if (active !== old.active) {
          const before = await snap(db, 'price', place, old.id);
          await db.query('UPDATE payments.prices SET active = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
            place.subAccountId,
            place.accountId,
            old.id,
            active,
          ]);
          await logRow(context, 'price', place, old.id, before);
          changes++;
        }
        continue;
      }
      if (await priceUsed(db, place, old.id)) {
        if (old.active) {
          const before = await snap(db, 'price', place, old.id);
          await db.query('UPDATE payments.prices SET active = false, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
            place.subAccountId,
            place.accountId,
            old.id,
          ]);
          await logRow(context, 'price', place, old.id, before);
        }
        priceIds[priceIds.length - 1] = await insertPrice(context, place, product.id, { amount: given.amount, ...(recurring ? { recurring } : {}), active }, position++);
      } else {
        const before = await snap(db, 'price', place, old.id);
        await db.query(
          'UPDATE payments.prices SET amount_micros = $4, currency = $5, interval = $6, every = $7, active = $8, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
          [place.subAccountId, place.accountId, old.id, given.amount.amountMicros, given.amount.currency, recurring?.interval ?? null, recurring?.every ?? null, active],
        );
        await logRow(context, 'price', place, old.id, before);
      }
      changes++;
    }
    for (const old of existing) {
      if (keptIds.has(old.id) || !old.active) continue;
      const before = await snap(db, 'price', place, old.id);
      await db.query('UPDATE payments.prices SET active = false, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        old.id,
      ]);
      await logRow(context, 'price', place, old.id, before);
      changes++;
    }
  }

  if (input.variants) {
    const options = nextOptions;
    input.variants.forEach((v, i) => {
      for (const [option, value] of Object.entries(v.options)) {
        const known = options.find((o) => o.option === option);
        if (!known || !known.values.includes(value)) throw invalid(`variants.${i}.options`, `"${option}: ${value}" is not one of the product's options.`);
      }
      if (v.price) checkAmount(`variants.${i}.price`, v.price, 'A variant price');
    });
    const existing = await rows<VariantRow>(
      db,
      'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE',
      [place.subAccountId, place.accountId, product.id],
    );
    const keptIds = new Set<string>();
    for (const v of input.variants) {
      const old = existing.find((e) => sameOptions(e.options, v.options));
      if (!old) {
        const id = uuidv7();
        await db.query(
          `INSERT INTO payments.variants (sub_account_id, account_id, id, product_id, options, sku, stock, price_micros, currency, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())`,
          [place.subAccountId, place.accountId, id, product.id, JSON.stringify(v.options), v.sku ?? skuFor(nextName, v.options), v.stock ?? null, v.price?.amountMicros ?? null, v.price?.currency ?? null],
        );
        await logRow(context, 'variant', place, id, null);
        keptIds.add(id);
        changes++;
        continue;
      }
      keptIds.add(old.id);
      const sku = v.sku ?? old.sku;
      const stock = v.stock === undefined ? old.stock : v.stock;
      const price = v.price === undefined ? old.price_micros : String(v.price.amountMicros);
      const currency = v.price === undefined ? old.currency : v.price.currency;
      if (sku === old.sku && stock === old.stock && price === old.price_micros && currency === old.currency) continue;
      const before = await snap(db, 'variant', place, old.id);
      await db.query(
        'UPDATE payments.variants SET sku = $4, stock = $5, price_micros = $6, currency = $7, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, old.id, sku, stock, price, currency],
      );
      await logRow(context, 'variant', place, old.id, before);
      changes++;
    }
    for (const old of existing) {
      if (keptIds.has(old.id)) continue;
      const before = await snap(db, 'variant', place, old.id);
      await db.query('UPDATE payments.variants SET deleted_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        old.id,
      ]);
      await logRow(context, 'variant', place, old.id, before);
      changes++;
    }
  }
  return { id: product.id, changes, priceIds };
}

async function ownProducts(context: ToolContext, place: Place, ids: readonly string[] | undefined, path = 'productIds'): Promise<void> {
  for (const [i, id] of (ids ?? []).entries()) {
    if (!(await productRow(dbOf(context), place, id))) throw invalid(`${path}.${i}`, 'No such product in this Sub-account.');
  }
}

const CouponName = z.string().trim().min(1).max(200);

export function catalogueTools(deps: Deps): AnyTool[] {
  const create = payTool({
    name: 'payments.products.create',
    title: 'Add a product',
    description: 'Adds a product to the catalogue with one or more prices, one-time or recurring, in whole minor units, and optionally its picture (a media library address), collection, tax code and how it shows to search engines (seo: title, description, handle). It sells at once.',
    input: ProductAdd,
    output: Product,
    tables: ['payments.products', 'payments.prices', 'records', 'record_state'],
    actionClass: 'reversible',
    action: 'create',
    copy: CATALOGUE,
    examples: [{ name: 'Starter kit', prices: [{ amount: usd(49) }, { amount: usd(19), recurring: { interval: 'month', every: 1 } }] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const { id } = await addProduct(context, input);
      const row = await productRow(db, place, id);
      if (!row) throw notFound();
      return productOut(db, place, row, context.visibility);
    },
  });

  const update = payTool({
    name: 'payments.products.update',
    title: 'Change a product',
    description:
      "Changes a product's name, description, picture, collection, tax code, search-engine title, description and handle (null clears one), prices, options and variants. Prices listed replace the active set: a listed id keeps that price, a new amount on a price already sold makes a new price (the old one stops selling), and a price left out stops selling. Variants are given by their options, with stock, an optional SKU and an optional price.",
    input: ProductChange,
    output: Product,
    tables: ['payments.products', 'payments.prices', 'payments.variants'],
    actionClass: 'reversible',
    action: 'edit',
    copy: CATALOGUE,
    examples: [{ id: EXAMPLE_ID, name: 'Starter kit plus' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const { id, changes } = await changeProduct(context, input);
      const row = await productRow(db, place, id);
      if (!row) throw notFound();
      return changes === 0 ? kept(context, await productOut(db, place, row, context.visibility)) : productOut(db, place, row, context.visibility);
    },
  });

  const remove = payTool({
    name: 'payments.products.delete',
    title: 'Delete a product',
    description: 'Puts a product in the trash: it sells nothing new, and past orders, invoices and subscriptions keep their lines and prices. Undo puts it back.',
    input: z.object({ id: Id }),
    output: Product,
    tables: ['payments.products', 'records'],
    actionClass: 'reversible',
    action: 'delete',
    copy: CATALOGUE,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const product = await productRow(db, place, input.id, { lock: true });
      if (!product) throw notFound();
      const before = await snap(db, 'product', place, product.id);
      await db.query('UPDATE payments.products SET trashed_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        product.id,
      ]);
      await logRow(context, 'product', place, product.id, before);
      await mirrorProductTrash(db, place, [product.id]);
      const row = await productRow(db, place, product.id, { trashed: true });
      if (!row) throw notFound();
      return productOut(db, place, row, context.visibility);
    },
  });

  const adjust = payTool({
    name: 'payments.inventory.adjust',
    title: 'Adjust stock',
    description: "Adds stock to a variant by hand, or with a negative change takes it off. Stock never goes below zero.",
    input: z.object({ variantId: Id, change: wholeNumber() }),
    output: Variant,
    tables: ['payments.variants'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ variantId: EXAMPLE_ID, change: 5 }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const variant = await one<VariantRow>(db, 'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        input.variantId,
      ]);
      if (!variant) throw notFound();
      if (input.change === 0) return kept(context, variantOut(variant));
      const stock = variant.stock ?? 0;
      if (stock + input.change < 0) throw invalid('change', `Stock cannot go below zero: there ${stock === 1 ? 'is 1' : `are ${stock}`} in stock.`);
      const before = await snap(db, 'variant', place, variant.id);
      await db.query('UPDATE payments.variants SET stock = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        variant.id,
        stock + input.change,
      ]);
      await logRow(context, 'variant', place, variant.id, before);
      const row = await one<VariantRow>(db, 'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, variant.id]);
      if (!row) throw notFound();
      return variantOut(row);
    },
  });

  const taxCreate = payTool({
    name: 'payments.taxes.create',
    title: 'Add a tax rate',
    description: 'Adds a tax rate in basis points (2000 is 20%), for buyers in a region (or everywhere) and for some products (or all). Lines keep the rate they were made with.',
    input: z.object({
      label: z.string().trim().min(1),
      rateBps: Bps,
      region: z.object({ country: CountryCode, city: z.string().optional(), region: z.string().optional() }).optional(),
      productIds: z.array(Id).optional(),
    }),
    output: TaxRate,
    tables: ['payments.tax_rates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: CATALOGUE,
    examples: [{ label: 'VAT', rateBps: 2000 }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.rateBps < 0 || input.rateBps > 10_000) throw invalid('rateBps', `The rate ${input.rateBps / 100}% is not between 0% and 100%.`);
      await ownProducts(context, place, input.productIds);
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.tax_rates (sub_account_id, account_id, id, label, rate_bps, country, city, region, product_ids, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())`,
        [place.subAccountId, place.accountId, id, input.label, input.rateBps, input.region?.country ?? null, input.region?.city ?? null, input.region?.region ?? null, input.productIds ?? []],
      );
      await logRow(context, 'tax-rate', place, id, null);
      const row = await one<TaxRateRow>(db, 'SELECT * FROM payments.tax_rates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (!row) throw notFound();
      return taxRateOut(row);
    },
  });

  const settingsUpdate = payTool({
    name: 'payments.settings.update',
    title: 'Change payment settings',
    description:
      "Changes how prices show tax, tax rates, invoice reminders and the late fee (a flat amount so many days after the due date, or the full one: flat or basis points of what is still due, grace days, every n days or months, a cap), retries of failed renewals, the payment methods offered by default, guest checkout, and the invoice settings (invoicing), a group at a time: only the fields given change, and null clears one. Sent invoices keep the tax they were sent with, and an invoice with a late fee or tips of its own keeps them. Saving the values already set changes nothing.",
    input: z.object({
      pricesIncludeTax: z.boolean().optional(),
      automaticTax: z.boolean().optional(),
      taxRates: z.array(z.object({ id: Id, rateBps: Bps })).optional(),
      reminderDays: z.array(wholeNumber()).optional(),
      lateFee: z.union([LateFeeInput, z.object({ amount: MoneyInput, afterDays: wholeNumber() })]).nullable().optional(),
      invoicing: InvoicingInput.optional(),
      retries: z.object({ afterDays: z.array(wholeNumber({ min: 1 })), thenCancel: z.boolean() }).optional(),
      methods: z.object({ invoices: z.array(PaymentMethodKind).optional(), links: z.array(PaymentMethodKind).optional(), forms: z.array(PaymentMethodKind).optional() }).optional(),
      guestCheckout: z.boolean().optional(),
    }),
    output: SettingsOut,
    tables: ['payments.settings', 'payments.tax_rates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: CATALOGUE,
    sensitive: {
      kind: 'keys-permissions-payments',
      appliesTo: (input) => input.methods !== undefined || input.taxRates !== undefined || input.pricesIncludeTax !== undefined || input.automaticTax !== undefined,
    },
    examples: [{ reminderDays: [3] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const feeGiven = input.lateFee !== undefined ? input.lateFee : input.invoicing?.lateFee;
      const flatFee = feeGiven !== null && feeGiven !== undefined && !('kind' in feeGiven) ? feeGiven : null;
      const fullFee = feeGiven === undefined ? undefined : feeGiven !== null && 'kind' in feeGiven ? feeGiven : null;
      if (flatFee) {
        if (flatFee.amount.amountMicros < 0) throw invalid('lateFee.amount', `The late fee cannot be negative (${format(flatFee.amount.amountMicros, flatFee.amount.currency)}).`);
        checkAmount('lateFee.amount', flatFee.amount, 'The late fee');
      }
      const rates = await taxRates(db, place);
      for (const [i, r] of (input.taxRates ?? []).entries()) {
        if (!rates.some((x) => x.id === r.id)) throw invalid(`taxRates.${i}.id`, 'No such tax rate in this Sub-account.');
        if (r.rateBps < 0 || r.rateBps > 10_000) throw invalid(`taxRates.${i}.rateBps`, `The rate ${r.rateBps / 100}% is not between 0% and 100%.`);
      }
      const account = await salesAccount(db, place);
      const supported = methodsOf(deps, account);
      for (const kind of ['invoices', 'links', 'forms'] as const) {
        for (const [i, m] of (input.methods?.[kind] ?? []).entries()) {
          if (!supported.includes(m)) throw invalid(`methods.${kind}.${i}`, `The Payment account does not support ${m}; it supports ${supported.join(', ')}.`);
        }
      }
      let changes = 0;
      for (const r of input.taxRates ?? []) {
        const old = rates.find((x) => x.id === r.id);
        if (!old || old.rate_bps === r.rateBps) continue;
        const before = await snap(db, 'tax-rate', place, r.id, { lock: true });
        await db.query('UPDATE payments.tax_rates SET rate_bps = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          r.id,
          r.rateBps,
        ]);
        await logRow(context, 'tax-rate', place, r.id, before);
        changes++;
      }
      const current = await settingsOf(db, place, { lock: true });
      const next = {
        prices_include_tax: input.pricesIncludeTax ?? current.prices_include_tax,
        automatic_tax: input.automaticTax ?? current.automatic_tax,
        reminder_days: input.reminderDays ?? current.reminder_days,
        late_fee_micros: feeGiven === undefined ? current.late_fee_micros : flatFee === null ? null : String(flatFee.amount.amountMicros),
        late_fee_currency: feeGiven === undefined ? current.late_fee_currency : flatFee === null ? null : flatFee.amount.currency,
        late_fee_after_days: feeGiven === undefined ? current.late_fee_after_days : flatFee === null ? null : flatFee.afterDays,
        invoicing: invoicingWith(current.invoicing ?? {}, input.invoicing, fullFee, await placeCurrency(db, place)),
        retry_days: input.retries ? [...new Set(input.retries.afterDays)].sort((a, b) => a - b) : current.retry_days,
        retry_then_cancel: input.retries?.thenCancel ?? current.retry_then_cancel,
        methods: { ...current.methods, ...Object.fromEntries(Object.entries(input.methods ?? {}).filter(([, v]) => v !== undefined)) },
        guest_checkout: input.guestCheckout ?? current.guest_checkout,
      };
      if (sameValue(invoicingOut({ ...current, ...next }), invoicingOut(current))) next.invoicing = current.invoicing ?? {};
      const same =
        next.prices_include_tax === current.prices_include_tax &&
        next.automatic_tax === current.automatic_tax &&
        sameValue(next.reminder_days, current.reminder_days) &&
        (next.late_fee_micros === null ? null : Number(next.late_fee_micros)) === (current.late_fee_micros === null ? null : Number(current.late_fee_micros)) &&
        next.late_fee_currency === current.late_fee_currency &&
        next.late_fee_after_days === current.late_fee_after_days &&
        sameValue(next.retry_days, current.retry_days) &&
        next.retry_then_cancel === current.retry_then_cancel &&
        sameValue(next.methods, current.methods) &&
        next.guest_checkout === current.guest_checkout &&
        sameValue(next.invoicing, current.invoicing ?? {});
      if (!same) {
        let id = current.id;
        if (id === null) {
          id = uuidv7();
          await db.query('INSERT INTO payments.settings (sub_account_id, account_id, id) VALUES ($1, $2, $3)', [place.subAccountId, place.accountId, id]);
        }
        const before: Snap | null = await snap(db, 'payment-settings', place, id);
        await db.query(
          `UPDATE payments.settings SET prices_include_tax = $3, automatic_tax = $4, reminder_days = $5, late_fee_micros = $6, late_fee_currency = $7,
             late_fee_after_days = $8, retry_days = $9, retry_then_cancel = $10, methods = $11, guest_checkout = $12, invoicing = $13, version = version + 1
           WHERE sub_account_id = $1 AND account_id = $2`,
          [
            place.subAccountId,
            place.accountId,
            next.prices_include_tax,
            next.automatic_tax,
            next.reminder_days,
            next.late_fee_micros,
            next.late_fee_currency,
            next.late_fee_after_days,
            next.retry_days,
            next.retry_then_cancel,
            JSON.stringify(next.methods),
            next.guest_checkout,
            JSON.stringify(next.invoicing),
          ],
        );
        await logRow(context, 'payment-settings', place, id, before);
        changes++;
      }
      if (changes === 0) {
        context.activity.event({ type: 'payments.settings.saved', schemaVersion: 1, data: { changed: false } });
      }
      return settingsOut(db, place);
    },
  });

  const couponCreate = payTool({
    name: 'payments.coupons.create',
    title: 'Add a coupon',
    description: 'Adds a coupon code, with a name of its own to tell it by, for a percentage or an amount off, for some products or all, with optional start and end dates, a redemption limit and a per-customer limit.',
    input: z.object({
      code: z.string().trim().min(1),
      name: CouponName.optional(),
      percentOffBps: Bps.optional(),
      amountOff: MoneyInput.optional(),
      productIds: z.array(Id).optional(),
      startsAt: Instant.optional(),
      endsAt: Instant.optional(),
      maxRedemptions: wholeNumber({ min: 1 }).optional(),
      perCustomer: wholeNumber({ min: 1 }).optional(),
      duration: z.enum(['once', 'repeating', 'forever']).default('once'),
      cycles: wholeNumber({ min: 1 }).optional(),
    }),
    output: Coupon,
    tables: ['payments.coupons'],
    actionClass: 'reversible',
    action: 'create',
    copy: CATALOGUE,
    examples: [{ code: 'SPRING10', percentOffBps: 1000 }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if ((input.percentOffBps === undefined) === (input.amountOff === undefined)) throw invalid('percentOffBps', 'Give either a percentage off or an amount off, not both and not neither.');
      if (input.percentOffBps !== undefined && (input.percentOffBps < 1 || input.percentOffBps > 10_000)) throw invalid('percentOffBps', 'A percentage off is between 0.01% and 100%.');
      if (input.amountOff && input.amountOff.amountMicros <= 0) throw invalid('amountOff', 'An amount off is more than zero.');
      if (input.amountOff) checkAmount('amountOff', input.amountOff, 'The amount off');
      await ownProducts(context, place, input.productIds);
      if (input.startsAt && input.endsAt && Date.parse(input.endsAt) < Date.parse(input.startsAt)) {
        throw invalid('endsAt', `The coupon would end (${input.endsAt.slice(0, 10)}) before it starts (${input.startsAt.slice(0, 10)}).`);
      }
      const taken = await one<CouponRow>(db, 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND upper(code) = upper($3) AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
        input.code,
      ]);
      if (taken) {
        const at = (value: string | null | undefined) => (value === null || value === undefined ? null : Date.parse(value));
        const was = couponOut(taken);
        const same =
          was.code === input.code &&
          was.name === (input.name ?? null) &&
          was.percentOffBps === (input.percentOffBps ?? null) &&
          sameValue(was.amountOff, input.amountOff ?? null) &&
          sameValue([...was.productIds].sort(), [...(input.productIds ?? [])].sort()) &&
          at(was.startsAt) === at(input.startsAt) &&
          at(was.endsAt) === at(input.endsAt) &&
          was.maxRedemptions === (input.maxRedemptions ?? null) &&
          was.perCustomer === (input.perCustomer ?? null) &&
          was.duration === input.duration &&
          was.cycles === (input.cycles ?? null);
        if (same) return kept(context, was);
        throw invalid('code', `The code ${input.code} is taken.`);
      }
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.coupons (sub_account_id, account_id, id, code, percent_off_bps, amount_off_micros, currency, product_ids, starts_at, ends_at, max_redemptions,
           per_customer, duration, cycles, name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, clock_timestamp())`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.code,
          input.percentOffBps ?? null,
          input.amountOff?.amountMicros ?? null,
          input.amountOff?.currency ?? null,
          input.productIds ?? [],
          input.startsAt ?? null,
          input.endsAt ?? null,
          input.maxRedemptions ?? null,
          input.perCustomer ?? null,
          input.duration,
          input.cycles ?? null,
          input.name ?? null,
        ],
      );
      await logRow(context, 'coupon', place, id, null);
      const row = await one<CouponRow>(db, 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (!row) throw notFound();
      await keepCouponExpiry(context, row);
      return couponOut(row);
    },
  });

  const couponUpdate = payTool({
    name: 'payments.coupons.update',
    title: 'Change a coupon',
    description:
      "Changes a coupon. Always: its name, whether it is on, when it starts and ends, how many times it may be used in all (never fewer than it was used already) and per customer. Only while it was never used: its code, what it takes off (a percentage or an amount), the products it is for, and how long it lasts on a subscription (duration, cycles), because those were the terms of every sale that used it.",
    input: z.object({
      id: Id,
      name: CouponName.nullable().optional(),
      active: z.boolean().optional(),
      startsAt: Instant.nullable().optional(),
      endsAt: Instant.nullable().optional(),
      maxRedemptions: wholeNumber({ min: 1 }).nullable().optional(),
      perCustomer: wholeNumber({ min: 1 }).nullable().optional(),
      code: z.string().trim().min(1).optional(),
      percentOffBps: Bps.optional(),
      amountOff: MoneyInput.optional(),
      productIds: z.array(Id).optional(),
      duration: z.enum(['once', 'repeating', 'forever']).optional(),
      cycles: wholeNumber({ min: 1 }).nullable().optional(),
    }),
    output: Coupon,
    tables: ['payments.coupons'],
    actionClass: 'reversible',
    action: 'edit',
    copy: CATALOGUE,
    examples: [{ id: EXAMPLE_ID, active: false }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await one<CouponRow>(db, 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!row) throw notFound();
      const time = (value: Date | string | null): number | null => (value === null ? null : new Date(value).getTime());
      const when = (given: string | null | undefined, kept: Date | null): Date | null => (given === undefined ? kept : given === null ? null : new Date(given));
      if (input.percentOffBps !== undefined && input.amountOff !== undefined) throw invalid('percentOffBps', 'Give either a percentage off or an amount off, not both.');
      if (input.percentOffBps !== undefined && (input.percentOffBps < 1 || input.percentOffBps > 10_000)) throw invalid('percentOffBps', 'A percentage off is between 0.01% and 100%.');
      if (input.amountOff && input.amountOff.amountMicros <= 0) throw invalid('amountOff', 'An amount off is more than zero.');
      if (input.amountOff) checkAmount('amountOff', input.amountOff, 'The amount off');
      await ownProducts(context, place, input.productIds);
      const next = {
        name: input.name === undefined ? (row.name ?? null) : input.name,
        active: input.active ?? row.active,
        starts_at: when(input.startsAt, row.starts_at),
        ends_at: when(input.endsAt, row.ends_at),
        max_redemptions: input.maxRedemptions === undefined ? row.max_redemptions : input.maxRedemptions,
        per_customer: input.perCustomer === undefined ? row.per_customer : input.perCustomer,
        code: input.code ?? row.code,
        percent_off_bps: input.amountOff !== undefined ? null : (input.percentOffBps ?? row.percent_off_bps),
        amount_off_micros: input.percentOffBps !== undefined ? null : input.amountOff !== undefined ? String(input.amountOff.amountMicros) : row.amount_off_micros,
        currency: input.percentOffBps !== undefined ? null : input.amountOff !== undefined ? input.amountOff.currency : row.currency,
        product_ids: input.productIds ?? row.product_ids,
        duration: input.duration ?? row.duration,
        cycles: input.cycles === undefined ? row.cycles : input.cycles,
      };
      const terms: readonly [string, boolean][] = [
        ['code', next.code !== row.code],
        ['percentOffBps', next.percent_off_bps !== row.percent_off_bps],
        ['amountOff', (next.amount_off_micros === null ? null : Number(next.amount_off_micros)) !== (row.amount_off_micros === null ? null : Number(row.amount_off_micros)) || next.currency !== row.currency],
        ['productIds', !sameValue([...next.product_ids].sort(), [...row.product_ids].sort())],
        ['duration', next.duration !== row.duration],
        ['cycles', next.cycles !== row.cycles],
      ];
      const changedTerm = terms.find(([, changed]) => changed)?.[0];
      if (changedTerm !== undefined && row.redemptions > 0) {
        throw invalid(changedTerm, `This coupon was used ${row.redemptions} ${row.redemptions === 1 ? 'time' : 'times'}, so its code, what it takes off, its products and how long it lasts stay: switch it off and add a new one instead.`);
      }
      if (next.starts_at && next.ends_at && next.ends_at.getTime() < next.starts_at.getTime()) throw invalid(input.endsAt === undefined ? 'startsAt' : 'endsAt', 'The coupon would end before it starts.');
      if (next.max_redemptions !== null && next.max_redemptions < row.redemptions) throw invalid('maxRedemptions', `This coupon was used ${row.redemptions} times already, so it cannot be limited to fewer.`);
      if (next.code !== row.code) {
        const taken = await one<{ id: string }>(db, 'SELECT id FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND upper(code) = upper($3) AND id <> $4 AND deleted_at IS NULL', [place.subAccountId, place.accountId, next.code, row.id]);
        if (taken) throw invalid('code', `The code ${next.code} is taken.`);
      }
      const same =
        changedTerm === undefined &&
        next.name === (row.name ?? null) &&
        next.active === row.active &&
        time(next.starts_at) === time(row.starts_at) &&
        time(next.ends_at) === time(row.ends_at) &&
        next.max_redemptions === row.max_redemptions &&
        next.per_customer === row.per_customer;
      if (same) return kept(context, couponOut(row));
      const before = await snap(db, 'coupon', place, row.id);
      await db.query(
        `UPDATE payments.coupons SET name = $4, active = $5, starts_at = $6, ends_at = $7, max_redemptions = $8, per_customer = $9, code = $10, percent_off_bps = $11,
           amount_off_micros = $12, currency = $13, product_ids = $14, duration = $15, cycles = $16, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, row.id, next.name, next.active, next.starts_at, next.ends_at, next.max_redemptions, next.per_customer, next.code, next.percent_off_bps, next.amount_off_micros, next.currency, next.product_ids, next.duration, next.cycles],
      );
      await logRow(context, 'coupon', place, row.id, before);
      const after = await one<CouponRow>(db, 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
      if (!after) throw notFound();
      await keepCouponExpiry(context, after, row.ends_at);
      return couponOut(after);
    },
  });

  const shippingCreate = payTool({
    name: 'payments.shipping.create',
    title: 'Add a shipping rate',
    description: 'Adds a shipping rate for some countries: a flat amount, by weight or by order total, optionally free above an order total, or pickup in store.',
    input: z.object({ label: z.string().min(1), countries: z.array(CountryCode).default([]), kind: z.enum(['flat', 'weight', 'total', 'pickup']), amount: MoneyInput.optional(), freeAbove: MoneyInput.optional() }),
    output: ShippingRate,
    tables: ['payments.shipping_rates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: CATALOGUE,
    examples: [{ label: 'France flat', countries: ['FR'], kind: 'flat', amount: usd(5) }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.kind === 'flat' && input.amount === undefined) throw invalid('amount', 'A flat rate needs an amount.');
      if (input.amount) checkAmount('amount', input.amount, 'The shipping amount');
      if (input.freeAbove) checkAmount('freeAbove', input.freeAbove, 'The free-shipping threshold');
      if (input.amount && input.freeAbove && input.freeAbove.currency !== input.amount.currency) throw invalid('freeAbove', `A shipping rate is in one currency: its amount is in ${input.amount.currency}, so its free-shipping threshold cannot be in ${input.freeAbove.currency}.`);
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.shipping_rates (sub_account_id, account_id, id, label, countries, kind, amount_micros, free_above_micros, currency, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.label,
          input.countries,
          input.kind,
          input.amount?.amountMicros ?? (input.kind === 'pickup' ? 0 : null),
          input.freeAbove?.amountMicros ?? null,
          input.amount?.currency ?? input.freeAbove?.currency ?? (await placeCurrency(db, place)),
        ],
      );
      await logRow(context, 'shipping-rate', place, id, null);
      const row = await one<ShippingRow>(db, 'SELECT * FROM payments.shipping_rates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (!row) throw notFound();
      return shippingOut(row);
    },
  });

  const shippingUpdate = payTool({
    name: 'payments.shipping.update',
    title: 'Change a shipping rate',
    description: "Changes a shipping rate's amount or free-shipping threshold, or switches it off.",
    input: z.object({ id: Id, amount: MoneyInput.optional(), freeAbove: MoneyInput.nullable().optional(), active: z.boolean().optional() }),
    output: ShippingRate,
    tables: ['payments.shipping_rates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: CATALOGUE,
    examples: [{ id: EXAMPLE_ID, active: false }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await one<ShippingRow>(db, 'SELECT * FROM payments.shipping_rates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!row) throw notFound();
      if (input.amount) checkAmount('amount', input.amount, 'The shipping amount');
      if (input.freeAbove) checkAmount('freeAbove', input.freeAbove, 'The free-shipping threshold');
      for (const [path, given] of [['amount', input.amount], ['freeAbove', input.freeAbove]] as const) {
        if (given && given.currency !== row.currency) throw invalid(path, `This shipping rate is in ${row.currency}, so it cannot be changed to an amount in ${given.currency}.`);
      }
      const amount = input.amount ? String(input.amount.amountMicros) : row.amount_micros;
      const freeAbove = input.freeAbove === undefined ? row.free_above_micros : input.freeAbove === null ? null : String(input.freeAbove.amountMicros);
      const active = input.active ?? row.active;
      if (amount === row.amount_micros && freeAbove === row.free_above_micros && active === row.active) return kept(context, shippingOut(row));
      const before = await snap(db, 'shipping-rate', place, row.id);
      await db.query('UPDATE payments.shipping_rates SET amount_micros = $4, free_above_micros = $5, active = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        row.id,
        amount,
        freeAbove,
        active,
      ]);
      await logRow(context, 'shipping-rate', place, row.id, before);
      const after = await one<ShippingRow>(db, 'SELECT * FROM payments.shipping_rates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
      if (!after) throw notFound();
      return shippingOut(after);
    },
  });

  return [create, update, remove, adjust, taxCreate, settingsUpdate, couponCreate, couponUpdate, shippingCreate, shippingUpdate];
}
