// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  IMPORT_COUNTS,
  IMPORT_LINE_VERSION,
  ImportOutcome,
  ImportStatus,
  IMPORT_UNDONE_SQL,
  actingUser,
  addRejectedFile,
  importFileOwner,
  importLineTarget,
  json,
  mappedColumns,
  nothingImported,
  placeMoneyText,
  readImportFile,
  rowCells,
  type FileOwner,
  type FilePut,
  type RecordUndoTarget,
} from '@mados/record-core';
import { queryBoolean, uuidv7, type AnyTool } from '@mados/tools';
import { CATALOGUE, dbOf, invalid, notFound, one, payTool, placeOf, rows } from '../common.ts';
import { format, isWholeMinor } from '../money.ts';
import { EXAMPLE_ID, Id, type Recurring, z } from '../schemas.ts';
import type { PriceRow, ProductRow, VariantRow } from '../store.ts';
import { addProduct, changeProduct, handleTaken } from './catalogue.ts';

export const PRODUCT_IMPORT = 'product-import';
const TABLE = 'payments.product_imports';

export const productImportOwner: FileOwner = importFileOwner(TABLE);
export const productImportUndoTarget: RecordUndoTarget = importLineTarget(TABLE);

const STANDARD = ['name', 'description', 'sku', 'price', 'currency', 'interval', 'every', 'option', 'stock', 'imageUrl', 'collection', 'taxCode', 'seoTitle', 'seoDescription', 'handle', 'allowBackorders'] as const;
type Standard = (typeof STANDARD)[number];

type Money = { amountMicros: number; currency: string };
type Interval = z.output<typeof Recurring>['interval'];
type PriceIn = { amount: Money; recurring?: { interval: Interval; every: number } };

type Outcome = { row: number; outcome: 'added' | 'updated' | 'rejected'; productId: string | null; reason: string | null };

const ImportJob = z.object({
  id: Id,
  status: ImportStatus,
  ...IMPORT_COUNTS,
  rejectedFileId: Id.nullable(),
  undone: z.boolean(),
  results: z.array(z.object({ row: z.number().int(), outcome: ImportOutcome, productId: Id.nullable(), reason: z.string().nullable() })).optional(),
});

const INTERVALS: Readonly<Record<string, Interval | null>> = {
  '': null,
  'one-time': null,
  'one time': null,
  once: null,
  day: 'day',
  daily: 'day',
  week: 'week',
  weekly: 'week',
  month: 'month',
  monthly: 'month',
  year: 'year',
  yearly: 'year',
  annual: 'year',
  annually: 'year',
};
const YES = new Set(['yes', 'y', 'true', '1']);
const NO = new Set(['no', 'n', 'false', '0']);
const HANDLE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface RowIn {
  row: number;
  name?: string;
  description?: string;
  sku?: string;
  price?: PriceIn;
  options: Record<string, string>;
  stock?: number;
  allowBackorders?: boolean;
  imageUrl?: string;
  collection?: string;
  taxCode?: string;
  seoTitle?: string;
  seoDescription?: string;
  handle?: string;
}

interface Planned {
  rows: RowIn[];
  name: string | null;
  handle: string | null;
  prices: PriceIn[];
  options: { option: string; values: string[] }[];
  variants: { options: Record<string, string>; sku?: string; stock?: number; price?: Money }[];
  dropped: { row: number; reason: string }[];
}

const samePrice = (a: PriceIn, b: PriceIn) =>
  a.amount.amountMicros === b.amount.amountMicros && a.amount.currency === b.amount.currency && (a.recurring?.interval ?? null) === (b.recurring?.interval ?? null) && (a.recurring?.every ?? 1) === (b.recurring?.every ?? 1);
const optionsKey = (options: Record<string, string>) => JSON.stringify(Object.entries(options).sort(([a], [b]) => a.localeCompare(b)));

function planOf(rowsIn: readonly RowIn[]): Planned {
  const first = <K extends keyof RowIn>(key: K): RowIn[K] | undefined => rowsIn.find((r) => r[key] !== undefined)?.[key];
  const withOptions = rowsIn.filter((r) => Object.keys(r.options).length > 0);
  const plain = rowsIn.filter((r) => Object.keys(r.options).length === 0);
  const prices: PriceIn[] = [];
  for (const r of plain) if (r.price && !prices.some((p) => samePrice(p, r.price as PriceIn))) prices.push(r.price);
  const firstOptionPrice = withOptions.find((r) => r.price)?.price;
  if (prices.length === 0 && firstOptionPrice) prices.push(firstOptionPrice);
  const base = prices[0];
  const options: { option: string; values: string[] }[] = [];
  const variants: Planned['variants'] = [];
  const dropped: Planned['dropped'] = [];
  const seen = new Map<string, number>();
  for (const r of withOptions) {
    const key = optionsKey(r.options);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      dropped.push({ row: r.row, reason: `Row ${earlier} is the same variant (${Object.entries(r.options).map(([o, v]) => `${o}: ${v}`).join(', ')}).` });
      continue;
    }
    seen.set(key, r.row);
    for (const [option, value] of Object.entries(r.options)) {
      const known = options.find((o) => o.option === option);
      if (!known) options.push({ option, values: [value] });
      else if (!known.values.includes(value)) known.values.push(value);
    }
    const own = r.price && base && (r.price.amount.amountMicros !== base.amount.amountMicros || r.price.amount.currency !== base.amount.currency) ? r.price.amount : undefined;
    variants.push({ options: r.options, ...(r.sku === undefined ? {} : { sku: r.sku }), ...(r.stock === undefined ? {} : { stock: r.stock }), ...(own ? { price: own } : {}) });
  }
  if (withOptions.length === 0) {
    const sku = first('sku');
    const stock = first('stock');
    if (sku !== undefined || stock !== undefined) variants.push({ options: {}, ...(sku === undefined ? {} : { sku }), ...(stock === undefined ? {} : { stock }) });
  }
  return { rows: [...rowsIn], name: first('name') ?? null, handle: first('handle') ?? null, prices, options, variants, dropped };
}

function amountProblem(amount: Money, what: string): string | null {
  if (amount.amountMicros < 0) return `${what} cannot be negative (${format(amount.amountMicros, amount.currency)}).`;
  if (!isWholeMinor(amount.amountMicros, amount.currency)) return `${what} must be a whole number of the currency's smallest unit, such as cents.`;
  return null;
}

export function productImportTools(deps: { files: FilePut | null }): AnyTool[] {
  const start = payTool({
    name: 'payments.products.import.start',
    title: 'Import products from a CSV file',
    description:
      "Imports products from a CSV file (not from the payment provider: that is payments.products.import). mapping names, for each CSV column, the field it fills, or null to skip it: name, description, sku, price (such as 49.00, 49,00 or $49.00), currency (a three-letter code; the Sub-account's when left out), interval (empty or one-time for a one-time price; day, week, month or year for a recurring one) and every (how many intervals, 1 when left out), option (any number of columns, each an option named by its column's header, such as Size or Colour, its cell the row's value), stock (a whole number), imageUrl (an https address of the picture, kept as given), collection, taxCode, seoTitle, seoDescription, handle and allowBackorders (yes or no). Rows with the same handle, else the same name, are one product, and a row with neither goes with the row above it. A row with option values is one variant with its SKU and stock (its price, when it differs from the product's first, is the variant's own); a row without is a price of the product. A product matches one already there by a variant's SKU, else by its name: with updateExisting it is changed (empty cells blank nothing, prices on sale stay and new ones are added, variants are added or changed by their options); without, its rows are rejected naming it. Every row gets a result and rejected rows come back as a file. The import is one Activity log entry, undone in one step.",
    input: z.object({
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().max(140_000_000),
      mapping: z.record(z.string(), z.string().nullable()),
      updateExisting: z.boolean().default(false),
    }),
    output: ImportJob,
    tables: [TABLE, 'payments.products', 'payments.prices', 'payments.variants', 'records', 'record_state', 'owned_files'],
    actionClass: 'reversible',
    action: 'create',
    needs: [{ action: 'edit', for: 'updating existing products', when: (input) => input.updateExisting }],
    copy: CATALOGUE,
    examples: [
      {
        fileName: 'products.csv',
        contentBase64: Buffer.from('name,price,interval,size,sku\nTrail guide,49.00,,,\nTrail guide,19.00,month,,\nRain shell,120.00,,M,SHELL-M\n,120.00,,L,SHELL-L\n').toString('base64'),
        mapping: { name: 'name', price: 'price', interval: 'interval', size: 'option', sku: 'sku' },
        updateExisting: true,
      },
    ],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      if (!deps.files) throw new Error('payments.products.import.start needs the file store (createPayments files)');
      const { header, lines } = readImportFile(input.fileName, input.contentBase64);
      const columns = mappedColumns<Standard>(header, input.mapping, { standard: STANDARD, custom: () => false, hidden: () => false });
      if (!columns.some((c) => c.field === 'name' || c.field === 'handle' || c.field === 'sku')) throw invalid('mapping', 'Map a column to name (or to sku, to change products already there by their SKU).');
      const optionColumns = columns.filter((c) => c.field === 'option').map((c) => ({ index: c.index, name: (header[c.index] ?? '').trim() }));
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`payments.product-import:${place.subAccountId}`]);

      const readers = new Map<string, Awaited<ReturnType<typeof placeMoneyText>>>();
      const moneyIn = async (currency: string | undefined) => {
        const key = currency ?? '';
        let reader = readers.get(key);
        if (!reader) {
          reader = await placeMoneyText(db, place, currency);
          readers.set(key, reader);
        }
        return reader;
      };

      const results: Outcome[] = [];
      const reject = (row: number, reason: string) => results.push({ row, outcome: 'rejected', productId: null, reason });
      const readRow = async (cells: readonly string[], row: number): Promise<RowIn | string> => {
        const { given } = rowCells(cells, columns);
        const out: RowIn = { row, options: {} };
        for (const c of optionColumns) {
          const value = (cells[c.index] ?? '').trim();
          if (value !== '') out.options[c.name] = value;
        }
        for (const key of ['name', 'description', 'sku', 'collection', 'taxCode', 'seoTitle', 'seoDescription'] as const) {
          const value = given[key];
          if (value !== undefined) out[key] = value;
        }
        const limits = { collection: 100, taxCode: 100, seoTitle: 200, seoDescription: 500 } as const;
        for (const [key, max] of Object.entries(limits) as [keyof typeof limits, number][]) {
          if ((out[key]?.length ?? 0) > max) return `${key}: at most ${max} characters.`;
        }
        if (given.handle !== undefined) {
          const handle = given.handle.toLowerCase();
          if (!HANDLE.test(handle) || handle.length > 200) return `handle: "${given.handle}" is not a handle; a handle is lower-case letters and digits joined by hyphens.`;
          out.handle = handle;
        }
        if (given.imageUrl !== undefined) {
          if (!z.url({ protocol: /^https$/ }).max(2000).safeParse(given.imageUrl).success) return `imageUrl: "${given.imageUrl}" is not an https address.`;
          out.imageUrl = given.imageUrl;
        }
        if (given.stock !== undefined) {
          if (!/^\d{1,9}$/.test(given.stock)) return `stock: "${given.stock}" is not a whole number of items.`;
          out.stock = Number(given.stock);
        }
        if (given.allowBackorders !== undefined) {
          const word = given.allowBackorders.toLowerCase();
          if (!YES.has(word) && !NO.has(word)) return `allowBackorders: "${given.allowBackorders}" is not yes or no.`;
          out.allowBackorders = YES.has(word);
        }
        const interval = INTERVALS[(given.interval ?? '').toLowerCase()];
        if (interval === undefined) return `interval: "${given.interval ?? ''}" is not one-time, day, week, month or year.`;
        let every = 1;
        if (given.every !== undefined) {
          if (!/^\d{1,4}$/.test(given.every) || Number(given.every) < 1) return `every: "${given.every}" is not a whole number of intervals.`;
          if (interval === null) return 'every: a one-time price repeats at no interval; give an interval too.';
          every = Number(given.every);
        }
        if (given.price !== undefined) {
          let currency: string | undefined;
          if (given.currency !== undefined) {
            if (!/^[A-Za-z]{3}$/.test(given.currency)) return `currency: "${given.currency}" is not a three-letter currency code.`;
            currency = given.currency.toUpperCase();
          }
          const reader = await moneyIn(currency);
          const read = reader.read(given.price);
          if ('problem' in read) return `price: ${read.problem}`;
          const amount = { amountMicros: read.amountMicros, currency: reader.currency };
          const problem = amountProblem(amount, `The price ${format(amount.amountMicros, amount.currency)}`);
          if (problem !== null) return `price: ${problem}`;
          out.price = { amount, ...(interval === null ? {} : { recurring: { interval, every } }) };
        } else if (interval !== null || given.currency !== undefined) {
          return 'price: an interval or a currency was given with no price.';
        }
        return out;
      };

      const groups = new Map<string, RowIn[]>();
      let lastKey: string | null = null;
      for (const [i, cells] of lines.entries()) {
        const row = i + 1;
        const { given } = rowCells(cells, columns);
        const key: string | null =
          given.handle !== undefined
            ? `handle:${given.handle.toLowerCase()}`
            : given.name !== undefined
              ? `name:${given.name.toLowerCase()}`
              : lastKey !== null && !lastKey.startsWith('sku:')
                ? lastKey
                : given.sku !== undefined
                  ? `sku:${given.sku}`
                  : null;
        if (key === null) {
          reject(row, 'The row has no name, and no row above it to go with.');
          continue;
        }
        lastKey = key;
        const read = await readRow(cells, row);
        if (typeof read === 'string') {
          reject(row, read);
          continue;
        }
        groups.set(key, [...(groups.get(key) ?? []), read]);
      }
      const planned = [...groups.values()].map(planOf);

      const skus = [...new Set(planned.flatMap((p) => p.variants.flatMap((v) => (v.sku === undefined ? [] : [v.sku]))))];
      const bySku = await rows<{ sku: string; product_id: string; name: string }>(
        db,
        `SELECT v.sku, v.product_id, p.name FROM payments.variants v
         JOIN payments.products p ON p.sub_account_id = v.sub_account_id AND p.account_id = v.account_id AND p.id = v.product_id AND p.deleted_at IS NULL AND p.trashed_at IS NULL
         WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.deleted_at IS NULL AND v.sku = ANY ($3::text[])`,
        [place.subAccountId, place.accountId, skus],
      );
      const names = [...new Set(planned.flatMap((p) => (p.name === null ? [] : [p.name.toLowerCase()])))];
      const byName = await rows<{ id: string; name: string }>(
        db,
        'SELECT id, name FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND trashed_at IS NULL AND lower(name) = ANY ($3::text[]) ORDER BY id',
        [place.subAccountId, place.accountId, names],
      );
      const label = (id: string, name: string) => `${name} (${id})`;

      type Matched = { plan: Planned; id: string | null };
      const toApply: Matched[] = [];
      const claimed = new Map<string, number>();
      for (const plan of planned) {
        const firstRow = plan.rows[0]?.row ?? 0;
        const rejectAll = (reason: string) => {
          for (const r of plan.rows) reject(r.row, reason);
        };
        for (const d of plan.dropped) reject(d.row, d.reason);
        const planSkus = new Set(plan.variants.flatMap((v) => (v.sku === undefined ? [] : [v.sku])));
        const skuHolders = [...new Map(bySku.filter((s) => planSkus.has(s.sku)).map((s) => [s.product_id, s])).values()];
        let match: { id: string; name: string; by: string } | null = null;
        if (skuHolders.length > 1) {
          rejectAll(`Its SKUs belong to ${skuHolders.length} products: ${skuHolders.map((s) => label(s.product_id, s.name)).join(' and ')}.`);
          continue;
        }
        const holder = skuHolders[0];
        if (holder) match = { id: holder.product_id, name: holder.name, by: `the SKU ${holder.sku}` };
        else if (plan.name !== null) {
          const named = byName.filter((p) => p.name.toLowerCase() === (plan.name ?? '').toLowerCase());
          if (named.length > 1) {
            rejectAll(`${named.length} products are named ${plan.name}: ${named.map((p) => p.id).join(', ')}; give a SKU one of them has to say which.`);
            continue;
          }
          const one_ = named[0];
          if (one_) match = { id: one_.id, name: one_.name, by: 'its name' };
        }
        if (match !== null) {
          if (!input.updateExisting) {
            rejectAll(`${label(match.id, match.name)} is already in the catalogue (matched by ${match.by}); import with updateExisting to change it.`);
            continue;
          }
          const earlier = claimed.get(match.id);
          if (earlier !== undefined) {
            rejectAll(`Row ${earlier} already changes ${label(match.id, match.name)}.`);
            continue;
          }
          claimed.set(match.id, firstRow);
        } else {
          if (plan.name === null) {
            rejectAll('A new product needs a name.');
            continue;
          }
          if (plan.prices.length === 0) {
            rejectAll(`${plan.name} has no price: a new product needs one.`);
            continue;
          }
        }
        const variantProblem = plan.variants.map((v) => (v.price ? amountProblem(v.price, `A variant price`) : null)).find((p) => p !== null);
        if (variantProblem) {
          rejectAll(`price: ${variantProblem}`);
          continue;
        }
        if (plan.handle !== null && (await handleTaken(db, place, plan.handle, match?.id ?? null))) {
          rejectAll(`seo.handle: Another product's page address already ends with "${plan.handle}". Choose another handle.`);
          continue;
        }
        toApply.push({ plan, id: match?.id ?? null });
      }

      const changing = toApply.flatMap((m) => (m.id === null ? [] : [m.id])).sort();
      if (changing.length) {
        await db.query('SELECT id FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId, changing]);
      }

      for (const { plan, id } of toApply) {
        const first = <K extends keyof RowIn>(key: K): RowIn[K] | undefined => plan.rows.find((r) => r[key] !== undefined)?.[key];
        const description = first('description');
        const allowBackorders = first('allowBackorders');
        const imageUrl = first('imageUrl');
        const collection = first('collection');
        const taxCode = first('taxCode');
        const seoTitle = first('seoTitle');
        const seoDescription = first('seoDescription');
        const seo = {
          ...(seoTitle === undefined ? {} : { title: seoTitle }),
          ...(seoDescription === undefined ? {} : { description: seoDescription }),
          ...(plan.handle === null ? {} : { handle: plan.handle }),
        };
        const details = {
          ...(description === undefined ? {} : { description }),
          ...(allowBackorders === undefined ? {} : { allowBackorders }),
          ...(imageUrl === undefined ? {} : { imageUrl }),
          ...(collection === undefined ? {} : { collection }),
          ...(taxCode === undefined ? {} : { taxCode }),
          ...(Object.keys(seo).length ? { seo } : {}),
        };
        let productId: string;
        if (id === null) {
          const made = await addProduct(context, { name: plan.name ?? '', prices: plan.prices, ...details });
          productId = made.id;
          if (plan.options.length > 0 || plan.variants.length > 0) await changeProduct(context, { id: productId, options: plan.options, variants: plan.variants });
        } else {
          productId = id;
          const product = await one<ProductRow>(db, 'SELECT * FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, id]);
          if (!product) throw notFound();
          const onSale = await rows<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL AND active ORDER BY position, id', [
            place.subAccountId,
            place.accountId,
            id,
          ]);
          const kept: PriceIn[] = onSale.map((p) => ({ amount: { amountMicros: Number(p.amount_micros), currency: p.currency }, ...(p.interval === null ? {} : { recurring: { interval: p.interval, every: p.every ?? 1 } }) }));
          const fresh = plan.prices.filter((p) => !kept.some((k) => samePrice(k, p)));
          const variants = await rows<VariantRow>(db, 'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL ORDER BY id', [
            place.subAccountId,
            place.accountId,
            id,
          ]);
          const options = product.options.map((o) => ({ option: o.option, values: [...o.values] }));
          for (const o of plan.options) {
            const known = options.find((k) => k.option === o.option);
            if (!known) options.push({ option: o.option, values: [...o.values] });
            else for (const v of o.values) if (!known.values.includes(v)) known.values.push(v);
          }
          const planVariants = plan.variants.map((p) => {
            if (Object.keys(p.options).length > 0 || p.sku === undefined) return p;
            const holder = variants.find((v) => v.sku === p.sku);
            return holder ? { ...p, options: holder.options } : p;
          });
          const listed = [
            ...variants.filter((v) => !planVariants.some((p) => optionsKey(p.options) === optionsKey(v.options))).map((v) => ({ options: v.options })),
            ...planVariants,
          ];
          const name = plan.name !== null && plan.name !== product.name && plan.name.toLowerCase() !== product.name.toLowerCase() ? plan.name : undefined;
          await changeProduct(context, {
            id,
            ...(name === undefined ? {} : { name }),
            ...details,
            ...(fresh.length ? { prices: [...onSale.map((p, i) => ({ id: p.id, ...(kept[i] as PriceIn), active: true })), ...fresh] } : {}),
            ...(plan.variants.length || plan.options.length ? { options, variants: listed } : {}),
          });
        }
        for (const r of plan.rows) {
          if (plan.dropped.some((d) => d.row === r.row)) continue;
          results.push({ row: r.row, outcome: id === null ? 'added' : 'updated', productId, reason: null });
        }
      }

      results.sort((a, b) => a.row - b.row);
      const counts = {
        added: new Set(results.flatMap((r) => (r.outcome === 'added' && r.productId !== null ? [r.productId] : []))).size,
        updated: new Set(results.flatMap((r) => (r.outcome === 'updated' && r.productId !== null ? [r.productId] : []))).size,
        rejected: results.filter((r) => r.outcome === 'rejected').length,
      };
      if (counts.added === 0 && counts.updated === 0) throw nothingImported(input.fileName, results);
      const importId = uuidv7();
      const rejectedFileId = await addRejectedFile(context, deps.files, {
        ownerKind: PRODUCT_IMPORT,
        ownerId: importId,
        fileName: input.fileName,
        header,
        rows: results.filter((r) => r.outcome === 'rejected').map((r) => ({ row: r.row, reason: r.reason, cells: lines[r.row - 1] ?? [] })),
      });
      await db.query(
        `INSERT INTO ${TABLE} (sub_account_id, account_id, id, file_name, status, rows, added, updated, rejected, results, created_by_kind, created_by_id, created_for, rejected_file_id, entry_id, created_at)
         VALUES ($1, $2, $3, $4, 'finished', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, clock_timestamp())`,
        [
          place.subAccountId,
          place.accountId,
          importId,
          input.fileName,
          lines.length,
          counts.added,
          counts.updated,
          counts.rejected,
          JSON.stringify(results),
          context.tenant.principal.kind,
          context.tenant.principal.id,
          actingUser(context.tenant),
          rejectedFileId,
          context.activity.entryId,
        ],
      );
      context.activity.change({
        recordKind: PRODUCT_IMPORT,
        recordId: importId,
        before: null,
        after: json({ fileName: input.fileName, rows: lines.length, ...counts, rejectedFileId }),
        versionBefore: null,
        versionAfter: IMPORT_LINE_VERSION,
      });
      return { id: importId, status: 'finished' as const, rows: lines.length, ...counts, rejectedFileId, undone: false };
    },
  });

  const get = payTool({
    name: 'payments.products.import.get',
    title: "Read a product import's results",
    description: "A product import's status and counts (rows, products added and changed, rows rejected), whether it was undone and its rejected-rows file; with results, a result per row (added, updated or rejected, with the product or the reason).",
    input: z.object({ id: Id, results: queryBoolean().optional() }),
    output: ImportJob,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID, results: true }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const job = await one<{ id: string; status: 'queued' | 'running' | 'finished'; rows: number; added: number; updated: number; rejected: number; rejected_file_id: string | null; results: Outcome[]; undone: boolean }>(
        db,
        `SELECT i.id, i.status, i.rows, i.added, i.updated, i.rejected, i.rejected_file_id, i.results, ${IMPORT_UNDONE_SQL} AS undone
         FROM ${TABLE} i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $3`,
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job) throw notFound();
      return {
        id: job.id,
        status: job.status,
        rows: job.rows,
        added: job.added,
        updated: job.updated,
        rejected: job.rejected,
        rejectedFileId: job.rejected_file_id,
        undone: job.undone,
        ...(input.results === true ? { results: job.results } : {}),
      };
    },
  });

  return [start, get];
}
