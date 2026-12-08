// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { appLink, uuidv7, type ToolContext } from '@mados/tools';
import { linkOrigin } from '@mados/shared';
import type { Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import sharp from 'sharp';
import * as z from 'zod';
import { type Deps, dbOf, logRow, one, rows, settingsOf } from './common.ts';
import type { OrderRow } from './store.ts';

sharp.cache(false);

export const PRODUCT_TOKEN = 'payments.product';
export const ORDER_REVIEW_TOKEN = 'payments.order-review';
export const REVIEW_SUBMITTED = 'payments.product-review.submitted';

export const ReviewStatus = z.enum(['pending', 'published', 'hidden']);
export type ReviewStatus = z.output<typeof ReviewStatus>;
export const RequestChannel = z.enum(['email', 'sms', 'whatsapp']);

export const ASK_DAYS_MAX = 60;

export const ProductReviewSettings = z.object({
  on: z.boolean(),
  publish: z.enum(['manual', 'verified', 'all']),
  openReviews: z.boolean(),
  ask: z.object({
    on: z.boolean(),
    afterDays: z.number().int().min(0).max(ASK_DAYS_MAX),
    channels: z.array(RequestChannel).min(1).max(3),
    message: z.string().trim().min(1).max(1_600).nullable(),
  }),
});
export type ProductReviewSettings = z.output<typeof ProductReviewSettings>;

export const REVIEW_DEFAULTS: ProductReviewSettings = {
  on: false,
  publish: 'manual',
  openReviews: false,
  ask: { on: false, afterDays: 3, channels: ['email'], message: null },
};

export function reviewSettingsIn(stored: unknown): ProductReviewSettings {
  const raw = stored !== null && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const part = <K extends keyof ProductReviewSettings>(key: K): ProductReviewSettings[K] => {
    const parsed = ProductReviewSettings.shape[key].safeParse(raw[key]);
    return parsed.success ? (parsed.data as ProductReviewSettings[K]) : REVIEW_DEFAULTS[key];
  };
  const ask = raw['ask'] !== null && typeof raw['ask'] === 'object' ? (raw['ask'] as Record<string, unknown>) : {};
  const askPart = <K extends keyof ProductReviewSettings['ask']>(key: K): ProductReviewSettings['ask'][K] => {
    const parsed = ProductReviewSettings.shape.ask.shape[key].safeParse(ask[key]);
    return parsed.success ? (parsed.data as ProductReviewSettings['ask'][K]) : REVIEW_DEFAULTS.ask[key];
  };
  return {
    on: part('on'),
    publish: part('publish'),
    openReviews: part('openReviews'),
    ask: { on: askPart('on'), afterDays: askPart('afterDays'), channels: [...new Set(askPart('channels'))], message: askPart('message') },
  };
}

export async function reviewSettingsOf(db: ClientBase, place: Place, options: { lock?: boolean } = {}): Promise<{ settings: ProductReviewSettings; id: string | null }> {
  const row = await settingsOf(db, place, options);
  return { settings: reviewSettingsIn((row as { product_reviews?: unknown }).product_reviews), id: row.id };
}

export function statusAfterSend(settings: ProductReviewSettings, before: ReviewStatus | null, review: { verified: boolean; hasPhoto: boolean }): ReviewStatus {
  if (before === 'hidden') return 'hidden';
  if (review.hasPhoto) return 'pending';
  if (settings.publish === 'all' || (settings.publish === 'verified' && review.verified)) return 'published';
  return 'pending';
}

export interface ReviewRow {
  id: string;
  product_id: string;
  contact_id: string;
  order_id: string | null;
  verified: boolean;
  via: 'order-link' | 'product-page';
  rating: number;
  title: string;
  body: string;
  author: string;
  has_photo: boolean;
  status: ReviewStatus;
  reply_body: string | null;
  reply_by: string | null;
  replied_at: Date | null;
  reply_draft: string | null;
  edit_secret_sha256: string | null;
  submitted_at: Date;
  edited_at: Date | null;
  published_at: Date | null;
  deleted_at: Date | null;
}

const iso = (at: Date | null) => (at === null ? null : at.toISOString());

export const ProductReview = z.object({
  id: z.uuid(),
  productId: z.uuid(),
  productName: z.string().nullable(),
  contactId: z.uuid().nullable(),
  orderId: z.uuid().nullable(),
  verified: z.boolean(),
  via: z.enum(['order-link', 'product-page']),
  rating: z.number().int().min(1).max(5),
  title: z.string(),
  body: z.string(),
  author: z.string(),
  photo: z.boolean(),
  status: ReviewStatus,
  reply: z.object({ body: z.string(), by: z.string().nullable(), at: z.string() }).nullable(),
  replyDraft: z.string().nullable(),
  submittedAt: z.string(),
  editedAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
});
export type ProductReview = z.output<typeof ProductReview>;

export function reviewOut(row: ReviewRow, productName: string | null, contactSeen: boolean): ProductReview {
  return {
    id: row.id,
    productId: row.product_id,
    productName,
    contactId: contactSeen ? row.contact_id : null,
    orderId: row.order_id,
    verified: row.verified,
    via: row.via,
    rating: row.rating,
    title: row.title,
    body: row.body,
    author: row.author,
    photo: row.has_photo,
    status: row.status,
    reply: row.reply_body === null || row.replied_at === null ? null : { body: row.reply_body, by: row.reply_by, at: row.replied_at.toISOString() },
    replyDraft: row.reply_draft,
    submittedAt: row.submitted_at.toISOString(),
    editedAt: iso(row.edited_at),
    publishedAt: iso(row.published_at),
  };
}

export const PublicReview = z.object({
  id: z.uuid(),
  rating: z.number().int().min(1).max(5),
  title: z.string(),
  body: z.string(),
  author: z.string(),
  verified: z.boolean(),
  photo: z.boolean(),
  reply: z.object({ body: z.string(), at: z.string() }).nullable(),
  submittedAt: z.string(),
});
export type PublicReview = z.output<typeof PublicReview>;

export function publicOut(row: ReviewRow): PublicReview {
  return {
    id: row.id,
    rating: row.rating,
    title: row.title,
    body: row.body,
    author: row.author,
    verified: row.verified,
    photo: row.has_photo,
    reply: row.reply_body === null || row.replied_at === null ? null : { body: row.reply_body, at: row.replied_at.toISOString() },
    submittedAt: (row.edited_at ?? row.submitted_at).toISOString(),
  };
}

export const ReviewSummary = z.object({
  productId: z.uuid(),
  count: z.number().int().nonnegative(),
  average: z.number().nullable(),
  stars: z.object({ 1: z.number().int(), 2: z.number().int(), 3: z.number().int(), 4: z.number().int(), 5: z.number().int() }),
});
export type ReviewSummary = z.output<typeof ReviewSummary>;

export async function summariesOf(db: ClientBase, place: Place, productIds: readonly string[]): Promise<ReviewSummary[]> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return [];
  const found = await rows<{ product_id: string; rating: number; n: number }>(
    db,
    `SELECT product_id, rating, count(*)::int AS n FROM payments.product_reviews
      WHERE sub_account_id = $1 AND account_id = $2 AND product_id = ANY ($3::uuid[]) AND status = 'published' AND deleted_at IS NULL
      GROUP BY product_id, rating`,
    [place.subAccountId, place.accountId, ids],
  );
  return ids.map((productId) => {
    const stars = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const f of found) if (f.product_id === productId) stars[f.rating as 1 | 2 | 3 | 4 | 5] = f.n;
    const count = stars[1] + stars[2] + stars[3] + stars[4] + stars[5];
    const sum = stars[1] + 2 * stars[2] + 3 * stars[3] + 4 * stars[4] + 5 * stars[5];
    const average = count === 0 ? null : Math.floor((sum * 100) / count + 0.5) / 100;
    return { productId, count, average, stars };
  });
}

export async function productNames(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, { name: string; gone: boolean }>> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Map();
  const found = await rows<{ id: string; name: string; trashed_at: Date | null; deleted_at: Date | null }>(
    db,
    'SELECT id, name, trashed_at, deleted_at FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])',
    [place.subAccountId, place.accountId, wanted],
  );
  return new Map(found.map((p) => [p.id, { name: p.name, gone: p.trashed_at !== null || p.deleted_at !== null }]));
}

export async function liveProduct(db: ClientBase, place: Place, id: string): Promise<{ id: string; name: string; description: string | null } | null> {
  return (
    (await one<{ id: string; name: string; description: string | null }>(
      db,
      'SELECT id, name, description FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND trashed_at IS NULL AND deleted_at IS NULL',
      [place.subAccountId, place.accountId, id],
    )) ?? null
  );
}

export function orderProducts(order: Pick<OrderRow, 'lines'>): string[] {
  return [...new Set(order.lines.flatMap((l) => (l.productId === null ? [] : [l.productId])))];
}

export async function reviewOrigin(deps: Deps, place: Place): Promise<string> {
  return linkOrigin(deps.linkHost, place, deps.payOrigin);
}

export const orderReviewUrl = (origin: string, token: string): string => appLink(origin, `/purchase-review/${token}`);
export const productReviewUrl = (origin: string, productId: string): string => appLink(origin, `/product-review/${productId}`);

export async function orderReviewLink(deps: Deps, context: ToolContext, place: Place, order: Pick<OrderRow, 'id' | 'contact_id' | 'lines'>): Promise<{ url: string; token: string } | string> {
  if (order.contact_id === null) return 'The order names no Contact to ask.';
  if (orderProducts(order).length === 0) return 'The order bought nothing from the catalogue to review.';
  const db = dbOf(context);
  const read = () =>
    one<{ token: string; deleted_at: Date | null }>(db, 'SELECT token, deleted_at FROM payments.order_review_links WHERE sub_account_id = $1 AND account_id = $2 AND order_id = $3', [
      place.subAccountId,
      place.accountId,
      order.id,
    ]);
  const kept = await read();
  if (kept?.deleted_at) return "The order's review link was taken back.";
  let token = kept?.token;
  if (token === undefined) {
    const made = randomBytes(24).toString('base64url');
    const id = uuidv7();
    const inserted = await db.query(
      `INSERT INTO payments.order_review_links (sub_account_id, account_id, id, order_id, contact_id, token, created_at) VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
       ON CONFLICT (sub_account_id, account_id, order_id) DO NOTHING`,
      [place.subAccountId, place.accountId, id, order.id, order.contact_id, made],
    );
    if (inserted.rowCount === 1) {
      await addPublicToken(db, { kind: ORDER_REVIEW_TOKEN, value: made });
      await logRow(context, 'order-review-link', place, id, null);
    }
    token = (await read())?.token ?? made;
  }
  return { url: orderReviewUrl(await reviewOrigin(deps, place), token), token };
}

export async function receiptReviewLine(deps: Deps, context: ToolContext, place: Place, orderId: string): Promise<string | null> {
  const db = dbOf(context);
  const { settings } = await reviewSettingsOf(db, place);
  if (!settings.on) return null;
  const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, orderId]);
  if (!order || order.imported) return null;
  const link = await orderReviewLink(deps, context, place, order);
  return typeof link === 'string' ? null : `Tell us what you think of what you bought: ${link.url}`;
}

export async function billingAuthor(db: ClientBase, place: Place, orderId: string): Promise<string> {
  const billed = await one<{ first: string | null; last: string | null }>(
    db,
    `SELECT c.customer ->> 'firstName' AS first, c.customer ->> 'lastName' AS last FROM payments.orders o
       JOIN payments.checkouts c ON c.sub_account_id = o.sub_account_id AND c.account_id = o.account_id AND c.id = o.checkout_id
      WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $3`,
    [place.subAccountId, place.accountId, orderId],
  );
  const parts = `${billed?.first ?? ''} ${billed?.last ?? ''}`.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? '';
  const last = parts.length > 1 ? parts[parts.length - 1] : undefined;
  return (last === undefined ? first : `${first} ${last.slice(0, 1).toUpperCase()}.`).slice(0, 100);
}

export const PHOTO_MAX_BASE64 = Math.ceil((8 * 1024 * 1024) / 3) * 4;
const PHOTO_MAX_PIXELS = 40_000_000;
const PHOTO_SIDE = 1600;

export class PhotoProblem extends Error {}

export async function readPhoto(contentBase64: string): Promise<{ content: Buffer; width: number; height: number }> {
  const bytes = Buffer.from(contentBase64, 'base64');
  const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!jpeg && !png && !webp) throw new PhotoProblem('The picture must be a JPEG, PNG or WebP image.');
  try {
    const { data, info } = await sharp(bytes, { limitInputPixels: PHOTO_MAX_PIXELS, failOn: 'error', autoOrient: true, animated: false })
      .resize({ width: PHOTO_SIDE, height: PHOTO_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    return { content: data, width: info.width, height: info.height };
  } catch (error) {
    if (error instanceof Error && /pixel limit/i.test(error.message)) throw new PhotoProblem('The picture is too large: at most 40 million pixels.');
    throw new PhotoProblem('The picture is damaged and cannot be read.');
  }
}
