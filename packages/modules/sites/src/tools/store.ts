// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, placeOf, recordTool } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { refuse } from '../save.ts';
import { MODULE, requireProject, setSettings, type ProjectRow } from '../store.ts';

const PRODUCT_GET = 'payments.products.get';
const REVIEW_SUMMARIES = 'payments.product-reviews.summaries';
const REVIEWS_PUBLISHED = 'payments.product-reviews.published';
const REVIEW_PHOTO = 'payments.product-reviews.photo';

export interface StoreSettings {
  productIds: string[];
  collections: { name: string; productIds: string[] }[];
}

export function storeOf(settings: Record<string, unknown>): StoreSettings {
  const raw = settings['store'];
  if (typeof raw !== 'object' || raw === null) return { productIds: [], collections: [] };
  const store = raw as Partial<StoreSettings>;
  return { productIds: Array.isArray(store.productIds) ? store.productIds : [], collections: Array.isArray(store.collections) ? store.collections : [] };
}

export const StoreProduct = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  prices: z.array(z.object({ id: Id, amount: z.object({ amountMicros: z.number().int(), currency: z.string() }), recurring: z.object({ interval: z.string(), every: z.number().int() }).nullable() })),
  inStock: z.boolean(),
  reviews: z.object({ count: z.number().int(), average: z.number().nullable() }).nullable().optional(),
});
export type StoreProduct = z.infer<typeof StoreProduct>;

export const StoreReviews = z.object({
  on: z.boolean(),
  summary: z.object({ count: z.number().int(), average: z.number().nullable(), stars: z.record(z.string(), z.number().int()) }),
  reviews: z.array(
    z.object({
      id: Id,
      rating: z.number().int(),
      title: z.string(),
      body: z.string(),
      author: z.string(),
      verified: z.boolean(),
      photo: z.boolean(),
      reply: z.object({ body: z.string(), at: z.string() }).nullable(),
      submittedAt: z.string(),
    }),
  ),
  cursor: z.string().nullable(),
  writeUrl: z.string().nullable(),
});
export type StoreReviews = z.infer<typeof StoreReviews>;
export const ReviewOrder = z.enum(['newest', 'oldest', 'highest', 'lowest']);

interface CatalogueProduct {
  id: string;
  name: string;
  description: string | null;
  prices: { id: string; amount: { amountMicros: number; currency: string }; recurring: { interval: string; every: number } | null; active: boolean }[];
  variants: { stock: number | null }[];
  allowBackorders: boolean;
  deletedAt: string | null;
}

async function catalogueProduct(context: ToolContext, id: string): Promise<CatalogueProduct | null> {
  const got = await context.tools.call(PRODUCT_GET, { id });
  if (!got.ok) {
    if (got.error.code === 'not_found') return null;
    throw new ToolError(got.error);
  }
  const product = got.data as CatalogueProduct;
  return product.deletedAt === null ? product : null;
}

export function storeTools(deps: Deps): AnyTool[] {
  const storeProject = async (context: ToolContext, projectId: string, lock: boolean): Promise<ProjectRow> => {
    const project = await requireProject(dbOf(context), placeOf(context.tenant), projectId, nowIso(deps), { lock });
    if (project.type !== 'store') refuse([{ path: 'projectId', message: `${project.name} is a ${project.type}, not a store.` }]);
    return project;
  };

  const update = recordTool({
    name: 'sites.store.update',
    title: 'Choose what a store sells',
    description:
      "Which catalogue products and collections a store shows, at once. Prices, stock and tax are read from the catalogue each time a page is viewed, never copied into the pages. A published store lists its products on its home page (the products component) and serves each at /products/<product id>; a product gone from the catalogue answers not found there.",
    input: z.object({ projectId: Id, productIds: z.array(Id).max(500).optional(), collections: z.array(z.object({ name: z.string().trim().min(1).max(120), productIds: z.array(Id).max(500) })).max(50).optional() }),
    output: z.object({ projectId: Id, productIds: z.array(Id), cartUrl: z.string().nullable() }),
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [PRODUCT_GET],
    examples: [{ projectId: EXAMPLE_ID, productIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await storeProject(context, input.projectId, true);
      const current = storeOf(project.settings);
      const next: StoreSettings = { productIds: input.productIds ?? current.productIds, collections: input.collections ?? current.collections };
      for (const id of [...new Set([...next.productIds, ...next.collections.flatMap((c) => c.productIds)])].sort()) {
        if ((await catalogueProduct(context, id)) === null) throw new ToolError({ code: 'not_found', message: 'Not found.' });
      }
      const answer = { projectId: project.id, productIds: next.productIds, cartUrl: null };
      if (sameValue(next, current)) return kept(context, answer);
      await setSettings(context, db, place, project, { ...project.settings, store: next }, nowIso(deps));
      return answer;
    },
  });

  const get = recordTool({
    name: 'sites.store.get',
    title: 'Read what a store sells',
    description: 'The catalogue products and collections a store shows, by id, as sites.store.update chose them. Their names, prices and stock are the catalogue\'s (payments.products.get), read at each view.',
    input: z.object({ projectId: Id }),
    output: z.object({ projectId: Id, productIds: z.array(Id), collections: z.array(z.object({ name: z.string(), productIds: z.array(Id) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const project = await storeProject(context, input.projectId, false);
      const store = storeOf(project.settings);
      return { projectId: project.id, productIds: store.productIds, collections: store.collections };
    },
  });

  const catalogue = recordTool({
    name: 'sites.store.catalogue',
    title: "A store's products as the catalogue has them now",
    description:
      "The platform's own read for a published store's pages: each product the store shows that the catalogue still sells, with its active prices and whether it is in stock, read at the moment of the view.",
    input: z.object({ projectId: Id }),
    output: z.object({ products: z.array(StoreProduct) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    platformCalls: [PRODUCT_GET, REVIEW_SUMMARIES],
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const project = await storeProject(context, input.projectId, false);
      const products: StoreProduct[] = [];
      for (const id of storeOf(project.settings).productIds) {
        const found = await catalogueProduct(context, id);
        if (found === null) continue;
        const prices = found.prices.filter((p) => p.active).map((p) => ({ id: p.id, amount: p.amount, recurring: p.recurring }));
        if (prices.length === 0) continue;
        const inStock = found.allowBackorders || found.variants.length === 0 || found.variants.some((v) => v.stock === null || v.stock > 0);
        products.push({ id: found.id, name: found.name, description: found.description, prices, inStock });
      }
      const got = products.length > 0 ? await context.tools.call(REVIEW_SUMMARIES, { productIds: products.map((p) => p.id) }) : null;
      if (got?.ok) {
        const answer = got.data as { on: boolean; summaries: { productId: string; count: number; average: number | null }[] };
        for (const p of products) {
          const summary = answer.summaries.find((x) => x.productId === p.id);
          p.reviews = answer.on ? { count: summary?.count ?? 0, average: summary?.average ?? null } : null;
        }
      }
      return { products };
    },
  });

  const soldHere = async (context: ToolContext, projectId: string, productId: string): Promise<void> => {
    const project = await storeProject(context, projectId, false);
    if (!storeOf(project.settings).productIds.includes(productId)) throw new ToolError({ code: 'not_found', message: 'Not found.' });
    if ((await catalogueProduct(context, productId)) === null) throw new ToolError({ code: 'not_found', message: 'Not found.' });
  };

  const reviews = recordTool({
    name: 'sites.store.reviews',
    title: "A store product's published reviews",
    description:
      "The platform's own read for a published store's product page: the product's published reviews and their figures as Payments has them now, in the order asked (newest, oldest, highest, lowest), a page at a time, and the address of its review form while anyone may review it. Only for a product the store sells.",
    input: z.object({ projectId: Id, productId: Id, order: ReviewOrder.optional(), cursor: z.string().max(500).optional() }),
    output: StoreReviews,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    platformCalls: [PRODUCT_GET, REVIEWS_PUBLISHED],
    examples: [{ projectId: EXAMPLE_ID, productId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await soldHere(context, input.projectId, input.productId);
      const got = await context.tools.call(REVIEWS_PUBLISHED, { productId: input.productId, limit: 10, ...(input.order ? { order: input.order } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
      if (!got.ok) throw new ToolError(got.error);
      return StoreReviews.parse(got.data);
    },
  });

  const reviewPhoto = recordTool({
    name: 'sites.store.review-photo',
    title: "A store product review's picture",
    description: "The platform's own read for a published store's product page: a published review's picture of a product the store sells, as a JPEG in base64.",
    input: z.object({ projectId: Id, productId: Id, reviewId: Id }),
    output: z.object({ contentBase64: z.string(), width: z.number().int(), height: z.number().int() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    platformCalls: [PRODUCT_GET, REVIEW_PHOTO],
    examples: [{ projectId: EXAMPLE_ID, productId: EXAMPLE_ID, reviewId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await soldHere(context, input.projectId, input.productId);
      const got = await context.tools.call(REVIEW_PHOTO, { id: input.reviewId, productId: input.productId, publishedOnly: true });
      if (!got.ok) throw new ToolError(got.error);
      const photo = got.data as { contentBase64: string; width: number; height: number };
      return { contentBase64: photo.contentBase64, width: photo.width, height: photo.height };
    },
  });

  return [update, get, catalogue, reviews, reviewPhoto];
}
