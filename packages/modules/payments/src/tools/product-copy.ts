// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import { CATALOGUE, dbOf, invalid, notFound, payTool, placeOf, rows, salesAccount } from '../common.ts';
import { EXAMPLE_ID, Id, Money, MoneyInput, Product, ProductSeo, Recurring, usd, z } from '../schemas.ts';
import { productOut, productRow, type PriceRow } from '../store.ts';
import { addProduct, changeProduct, handleTaken } from './catalogue.ts';

const Key = z.string().min(1).max(100);
const Options = z.array(z.object({ option: z.string().min(1), values: z.array(z.string().min(1)).min(1) }));

const DetailsAnswered = { collection: z.string().nullable().default(null), taxCode: z.string().nullable().default(null), seo: ProductSeo.default({ title: null, description: null, handle: null }) };
const DetailsGiven = { collection: z.string().nullable().optional(), taxCode: z.string().nullable().optional(), seo: ProductSeo.partial().optional() };

function definitionOf<M extends z.ZodType, D extends typeof DetailsAnswered | typeof DetailsGiven>(money: M, details: D) {
  return z.object({
    name: z.string().trim().min(1),
    description: z.string().nullable().default(null),
    allowBackorders: z.boolean().default(false),
    ...details,
    prices: z.array(z.object({ key: Key.optional(), amount: money, recurring: Recurring.nullable().default(null) })),
    options: Options.default([]),
    variants: z.array(z.object({ options: z.record(z.string(), z.string()), stock: wholeNumber({ min: 0 }).nullable().default(null), price: money.nullable().default(null) })).default([]),
  });
}
export const ProductDefinition = definitionOf(Money, DetailsAnswered);
const ProductDefinitionInput = definitionOf(MoneyInput, DetailsGiven);
type Definition = z.output<typeof ProductDefinitionInput>;

async function exportProduct(context: ToolContext, id: string): Promise<z.output<typeof ProductDefinition>> {
  const place = placeOf(context);
  const db = dbOf(context);
  const row = await productRow(db, place, id);
  if (!row) throw notFound();
  const p = await productOut(db, place, row, context.visibility);
  return {
    name: p.name,
    description: p.description,
    allowBackorders: p.allowBackorders,
    collection: p.collection,
    taxCode: p.taxCode,
    seo: p.seo,
    prices: p.prices.filter((x) => x.active).map((x) => ({ key: x.id, amount: x.amount, recurring: x.recurring })),
    options: p.options,
    variants: p.variants.map((v) => ({ options: v.options, stock: v.stock, price: v.price })),
  };
}

const sameCycle = (a: { interval: string; every: number } | null, row: PriceRow) => (a === null ? row.interval === null : row.interval === a.interval && (row.every ?? 1) === a.every);

export function productCopyTools(): AnyTool[] {
  const exportTool = payTool({
    name: 'payments.products.export',
    title: 'Export a product',
    description:
      "A product as Snapshots carry it: its name, description, prices on sale (in their own currency, one-time or recurring; none when nothing is on sale), options, variants with their stock and price, and whether it takes backorders. Never its sales, tags, custom-field values, SKUs or the Payment account it sells through. payments.products.copy makes a product from it.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, definition: ProductDefinition }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: CATALOGUE,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      return { id: input.id, definition: await exportProduct(context, input.id) };
    },
  });

  const copy = payTool({
    name: 'payments.products.copy',
    title: 'Copy a product',
    description:
      "Makes a product here, on sale at once: a copy of one of this Sub-account's products (id), or from a definition payments.products.export answered (a Snapshot's), with its prices in their own currency, options and variants (each with a SKU of its own). It sells through this Sub-account's Payment account (paymentAccountId), and warnings says when none is ready yet. With into, the definition replaces that product's name, description, prices, options and variants instead (a Snapshot applied again): parts names the prices it copied before by key, which it keeps, and a new amount on a price already sold makes a new price while the old one stops selling, as payments.products.update does; that needs edit in Payments. Undo takes the copy away.",
    input: z.object({
      id: Id.optional(),
      definition: ProductDefinitionInput.optional(),
      name: z.string().trim().min(1).optional(),
      into: Id.optional().describe('A product of this Sub-account to change to match the definition, instead of making one.'),
      parts: z.record(Key, Id).optional().describe("With into: the product's own price ids from before, by the definition's price keys, so those prices are kept."),
    }),
    output: Product.extend({ parts: z.record(z.string(), Id), paymentAccountId: Id.nullable(), warnings: z.array(z.string()) }),
    tables: ['payments.products', 'payments.prices', 'payments.variants', 'records', 'record_state'],
    actionClass: 'reversible',
    action: 'create',
    needs: [{ action: 'edit', for: 'changing a product (into)', when: (input) => input.into !== undefined }],
    copy: CATALOGUE,
    examples: [{ id: EXAMPLE_ID }, { definition: { name: 'Starter kit', prices: [{ amount: usd(49) }, { amount: usd(19), recurring: { interval: 'month', every: 1 } }] } }],
    async handler(input, context) {
      if ((input.id === undefined) === (input.definition === undefined)) throw invalid(input.id === undefined ? 'definition' : 'id', 'Name the product to copy (id) or give its definition, not both.');
      const place = placeOf(context);
      const db = dbOf(context);
      const definition: Definition = input.definition ?? (await exportProduct(context, input.id ?? ''));
      const name = input.name ?? (input.id === undefined ? definition.name : `${definition.name} (copy)`);
      const keys = definition.prices.map((p, i) => p.key ?? `price-${i}`);
      let id: string;
      let priceIds: string[];
      let changed = true;
      const s = definition.seo;
      const handleFree = typeof s?.handle !== 'string' || !(await handleTaken(db, place, s.handle, input.into ?? null));
      const seo = s === undefined ? undefined : { ...(s.title === undefined ? {} : { title: s.title }), ...(s.description === undefined ? {} : { description: s.description }), ...(s.handle === undefined || !handleFree ? {} : { handle: s.handle }) };
      const details = {
        ...(definition.collection === undefined ? {} : { collection: definition.collection }),
        ...(definition.taxCode === undefined ? {} : { taxCode: definition.taxCode }),
        ...(seo === undefined ? {} : { seo }),
      };
      if (input.into === undefined) {
        const made = await addProduct(context, {
          name,
          ...(definition.description === null ? {} : { description: definition.description }),
          prices: definition.prices.map((p) => ({ amount: p.amount, ...(p.recurring === null ? {} : { recurring: p.recurring }) })),
          allowBackorders: definition.allowBackorders,
          ...details,
        });
        id = made.id;
        priceIds = made.priceIds;
        if (definition.options.length > 0 || definition.variants.length > 0) await changeProduct(context, { id, options: definition.options, variants: variantsOf(definition) });
      } else {
        const product = await productRow(db, place, input.into, { lock: true });
        if (!product) throw notFound();
        const own = await rows<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, product.id]);
        const prices = definition.prices.map((p, i) => {
          const earlier = own.find((row) => row.id === input.parts?.[keys[i] ?? '']);
          const keep = earlier !== undefined && sameCycle(p.recurring, earlier);
          return { ...(keep ? { id: earlier.id } : {}), amount: p.amount, ...(p.recurring === null ? {} : { recurring: p.recurring }), active: true };
        });
        const done = await changeProduct(context, {
          id: product.id,
          name,
          description: definition.description,
          prices,
          options: definition.options,
          variants: variantsOf(definition),
          allowBackorders: definition.allowBackorders,
          ...details,
        });
        id = done.id;
        priceIds = done.priceIds;
        changed = done.changes > 0;
      }
      const row = await productRow(db, place, id);
      if (!row) throw notFound();
      const account = await salesAccount(db, place);
      const parts: Record<string, string> = {};
      keys.forEach((key, i) => {
        const priceId = priceIds[i];
        if (priceId !== undefined) parts[key] = priceId;
      });
      const out = {
        ...(await productOut(db, place, row, context.visibility)),
        parts,
        paymentAccountId: account?.id ?? null,
        warnings: account === null ? [`No Payment account here is ready to take payments, so "${row.name}" sells nowhere until one is connected in Payments.`] : [],
      };
      return changed ? out : kept(context, out);
    },
  });

  return [exportTool, copy];
}

function variantsOf(definition: Definition) {
  return definition.variants.map((v) => ({ options: v.options, stock: v.stock, ...(v.price === null ? {} : { price: v.price }) }));
}
