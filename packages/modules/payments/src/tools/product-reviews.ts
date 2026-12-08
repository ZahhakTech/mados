// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, lockKey } from '@mados/record-core';
import { splitName } from '@mados/shared';
import { atAccountPrice, EventJobInput, ToolError, defineAttemptLimit, kept, queryBoolean, sameValue, setupProblem, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { CATALOGUE, type Deps, dbOf, invalid, lockUnder, logRow, notFound, one, payTool, placeOf, rows, snap, takeReferenced } from '../common.ts';
import { ListInput, holdsWords, inRange, pageOf, sorted } from '../listing.ts';
import {
  ASK_DAYS_MAX,
  ORDER_REVIEW_TOKEN,
  PHOTO_MAX_BASE64,
  PRODUCT_TOKEN,
  PhotoProblem,
  ProductReview,
  ProductReviewSettings,
  PublicReview,
  REVIEW_SUBMITTED,
  RequestChannel,
  ReviewStatus,
  ReviewSummary,
  type ReviewRow,
  billingAuthor,
  liveProduct,
  orderProducts,
  orderReviewLink,
  productNames,
  productReviewUrl,
  publicOut,
  readPhoto,
  reviewOrigin,
  reviewOut,
  reviewSettingsOf,
  statusAfterSend,
  summariesOf,
} from '../product-reviews.ts';
import { Id, listParam, z } from '../schemas.ts';
import { type OrderRow, orderOut } from '../store.ts';
import { seen } from './sales.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A store's reviews are its customers' own words, never copied." } as const;
const DRAFT_REPLY = 'reviews.ai.draft-reply';
const REQUEST_SEND = 'review-requests.send';
const UPSERT = 'contacts.upsert';
const ASK_TOOL = 'payments.product-reviews.ask';
const ASK_EVENT = 'payments.product-review.ask-due';
const askKey = (orderId: string) => `payments.product-review-ask:${orderId}`;
const AI_ESTIMATE = { amountMicros: 30_000, currency: 'USD', description: 'One AI draft through Reviews AI, at most a few cents' } as const;
const DAY_MS = 86_400_000;

const SUBMIT_LIMIT = defineAttemptLimit({
  name: 'payments.product-review-submit',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 10, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many reviews came from here at once; try again in a few minutes.',
});
const UNPLACED_LIMIT = defineAttemptLimit({
  name: 'payments.product-review-submit-unplaced',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many reviews came in at once; try again in a few minutes.',
});
const UNPLACED = 'no address';
const OPEN_LIMIT = defineAttemptLimit({
  name: 'payments.product-review-open',
  per: 'place',
  rule: { slowAfter: 50, pauseAfter: 56, pauseMs: 3 * 60_000, quietMs: 3 * 60_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'This product took many reviews in a short time; try again in a few minutes.',
});

const LinkToken = z.string().min(16).max(64);
const EditSecret = z.string().min(16).max(64);
const Rating = z.number().int().min(1, 'Ratings run from 1 to 5.').max(5, 'Ratings run from 1 to 5.');
const Photo = z.object({ contentBase64: z.string().min(1).max(PHOTO_MAX_BASE64, 'A picture may be at most 8 MB.').regex(/^[A-Za-z0-9+/]*={0,2}$/, 'The picture must be sent as base64.') });

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const now = (context: ToolContext) => new Date(context.now()).toISOString();

async function reviewRow(db: ClientBase, place: Place, id: string, lock = false): Promise<ReviewRow | null> {
  return (
    (await one<ReviewRow>(db, `SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [
      place.subAccountId,
      place.accountId,
      id,
    ])) ?? null
  );
}

async function staffOut(context: ToolContext, place: Place, list: readonly ReviewRow[]): Promise<ProductReview[]> {
  const names = await productNames(dbOf(context), place, list.map((r) => r.product_id));
  const sight = await seen(context, place, list.map((r) => r.contact_id));
  return list.map((r) => reviewOut(r, names.get(r.product_id)?.name ?? null, sight.has(r.contact_id)));
}

async function staffReview(context: ToolContext, place: Place, id: string, lock: boolean): Promise<ReviewRow> {
  const db = dbOf(context);
  const row = lock ? await lockUnder(context, place, 'product-review', id, () => reviewRow(db, place, id, true)) : await reviewRow(db, place, id);
  if (!row || !(await seen(context, place, [row.contact_id])).has(row.contact_id)) throw notFound();
  return row;
}

function byWhom(context: ToolContext): string {
  const p = context.tenant.principal as { kind: string; id: string; onBehalfOf?: string };
  return p.kind === 'user' ? p.id : (p.onBehalfOf ?? `${p.kind}:${p.id}`);
}

async function changeReview(context: ToolContext, place: Place, id: string, sets: string, values: readonly unknown[]): Promise<ReviewRow> {
  const db = dbOf(context);
  const before = await snap(db, 'product-review', place, id);
  await db.query(`UPDATE payments.product_reviews SET ${sets}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, ...values]);
  await logRow(context, 'product-review', place, id, before);
  const after = await reviewRow(db, place, id);
  if (!after) throw notFound();
  return after;
}

const SettingsOut = ProductReviewSettings;

async function orderUndone(db: ClientBase, place: Place, order: OrderRow): Promise<string | null> {
  const status: string = (await orderOut(db, place, order)).status;
  if (status === 'refunded') return 'The order was refunded.';
  const pays = await rows<{ status: string; disputed: boolean }>(
    db,
    `SELECT p.status, EXISTS (SELECT 1 FROM payments.payment_disputes d WHERE d.sub_account_id = p.sub_account_id AND d.account_id = p.account_id AND d.payment_id = p.id AND d.stage IN ('created', 'lost')) AS disputed
       FROM payments.payments p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.order_id = $3 AND p.deleted_at IS NULL AND NOT p.duplicate`,
    [place.subAccountId, place.accountId, order.id],
  );
  if (pays.some((p) => p.disputed)) return 'A payment of the order is disputed.';
  if (status === 'unpaid' && pays.length > 0 && pays.every((p) => p.status === 'failed')) return 'The order was called off: it was never paid.';
  return null;
}

export function productReviewTools(deps: Deps): AnyTool[] {
  const list = payTool({
    name: 'payments.product-reviews.list',
    title: 'List product reviews',
    description:
      "The reviews customers left on the store's products, newest first: by status (pending, waiting for staff; published, on the store; hidden), product, rating (minRating, maxRating), verified purchase, date (from, to), or words in the title, words, author or product's name; sort by submittedAt, rating or status. Each says its product, its Contact (where your Role sees them), whether it is a verified purchase (left through its order's link, the order having bought it), its picture, and its answer and the draft of one. counts holds how many there are in each status for the same filters but the status. Reviews of Contacts your Role may not see are left out.",
    input: ListInput.extend({
      status: ReviewStatus.optional(),
      productId: Id.optional(),
      minRating: z.coerce.number().int().min(1).max(5).optional(),
      maxRating: z.coerce.number().int().min(1).max(5).optional(),
      verified: queryBoolean().optional(),
    }),
    output: z.object({ reviews: z.array(ProductReview), cursor: z.string().nullable(), counts: z.object({ pending: z.number().int(), published: z.number().int(), hidden: z.number().int() }) }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{}, { status: 'pending' }, { maxRating: 2, verified: true }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const all = await rows<ReviewRow>(db, 'SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY submitted_at DESC, id DESC', [
        place.subAccountId,
        place.accountId,
      ]);
      const sight = await seen(context, place, all.map((r) => r.contact_id));
      const names = await productNames(db, place, all.map((r) => r.product_id));
      const matching = all.filter(
        (r) =>
          sight.has(r.contact_id) &&
          (input.productId === undefined || r.product_id === input.productId) &&
          (input.minRating === undefined || r.rating >= input.minRating) &&
          (input.maxRating === undefined || r.rating <= input.maxRating) &&
          (input.verified === undefined || r.verified === input.verified) &&
          inRange(r.submitted_at.toISOString(), input.from, input.to) &&
          holdsWords(input.query, [r.title, r.body, r.author, names.get(r.product_id)?.name]),
      );
      const counts = { pending: 0, published: 0, hidden: 0 };
      for (const r of matching) counts[r.status]++;
      const narrowed = matching.filter((r) => input.status === undefined || r.status === input.status);
      const ordered = sorted(narrowed, input.sort, { submittedAt: (r) => r.submitted_at.toISOString(), rating: (r) => r.rating, status: (r) => r.status });
      const { rows: page, cursor } = pageOf(ordered, input, 'payments.product-reviews', (r) => r.submitted_at);
      return { reviews: page.map((r) => reviewOut(r, names.get(r.product_id)?.name ?? null, true)), cursor, counts };
    },
  });

  const get = payTool({
    name: 'payments.product-reviews.get',
    title: 'Read a product review',
    description: 'One product review: its product, Contact, rating, title, words, author, whether it is a verified purchase, its picture, where it stands and its answer.',
    input: z.object({ id: Id }),
    output: ProductReview,
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await staffReview(context, place, input.id, false);
      const [out] = await staffOut(context, place, [row]);
      if (!out) throw notFound();
      return out;
    },
  });

  const moderate = payTool({
    name: 'payments.product-reviews.moderate',
    title: 'Publish or hide product reviews',
    description:
      'Publishes product reviews on the store (published), hides them from it (hidden: never shown on any page, whatever their author changes later) or sends them back to wait (pending). At most 100 at once. A review already where it is asked to be is left as it is.',
    input: z.object({ ids: z.array(Id).min(1).max(100), status: ReviewStatus }),
    output: z.object({ reviews: z.array(ProductReview) }),
    tables: ['payments.product_reviews'],
    actionClass: 'reversible',
    action: 'edit',
    copy: COPY,
    examples: [{ ids: [EXAMPLE_ID], status: 'published' }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const ids = [...new Set(input.ids)].sort();
      const locked = await lockUnder(context, place, 'product-review', ids, () =>
        rows<ReviewRow>(db, 'SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE', [
          place.subAccountId,
          place.accountId,
          ids,
        ]),
      );
      const sight = await seen(context, place, locked.map((r) => r.contact_id));
      const found = locked.filter((r) => sight.has(r.contact_id));
      ids.forEach((id, i) => {
        if (!found.some((r) => r.id === id)) throw invalid(`ids.${i}`, 'Not a product review here.');
      });
      const after: ReviewRow[] = [];
      let changed = 0;
      for (const row of found) {
        if (row.status === input.status) {
          after.push(row);
          continue;
        }
        changed++;
        after.push(
          input.status === 'published'
            ? await changeReview(context, place, row.id, 'status = $4, published_at = coalesce(published_at, $5::timestamptz)', ['published', now(context)])
            : await changeReview(context, place, row.id, 'status = $4', [input.status]),
        );
      }
      const out = { reviews: await staffOut(context, place, after) };
      return changed === 0 ? kept(context, out) : out;
    },
  });

  const reply = payTool({
    name: 'payments.product-reviews.reply',
    title: 'Answer a product review',
    description:
      "Answers a product review in the business's name (body), shown under it on the store while it is published, or takes the answer away (null). Posting an answer clears its draft. Saving the answer it has changes nothing.",
    input: z.object({ id: Id, body: z.string().trim().min(1, 'An answer needs words.').max(4_000).nullable() }),
    output: ProductReview,
    tables: ['payments.product_reviews'],
    actionClass: 'reversible',
    action: 'edit',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, body: 'Thank you, Ada! We are glad the kettle suits your kitchen.' }, { id: EXAMPLE_ID, body: null }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await staffReview(context, place, input.id, true);
      if (input.body === row.reply_body && (input.body === null || row.reply_draft === null)) {
        const [out] = await staffOut(context, place, [row]);
        if (!out) throw notFound();
        return kept(context, out);
      }
      const after =
        input.body === null
          ? await changeReview(context, place, row.id, 'reply_body = NULL, reply_by = NULL, replied_at = NULL', [])
          : await changeReview(context, place, row.id, 'reply_body = $4, reply_by = $5, replied_at = $6::timestamptz, reply_draft = NULL', [input.body, byWhom(context), now(context)]);
      const [out] = await staffOut(context, place, [after]);
      if (!out) throw notFound();
      return out;
    },
  });

  const suggest = payTool({
    name: 'payments.product-reviews.reply.suggest',
    title: 'Have Reviews AI draft an answer to a product review',
    description:
      "Has Reviews AI write an answer to a product review in the business's name, in the tone and instructions of the first of Reputation's Reviews AI agents that names its rating and the review site store (else Reviews AI's own instructions), and saves it as the review's draft for a person to read, change and post with payments.product-reviews.reply. Nothing is shown on the store. instructions steer it. Charged to the Wallet as AI.",
    input: z.object({ id: Id, instructions: z.string().trim().max(500).optional() }),
    output: ProductReview,
    tables: ['payments.product_reviews'],
    actionClass: 'irreversible',
    undo: { none: 'The AI charge stays; change or post the draft with payments.product-reviews.reply.' },
    action: 'edit',
    spends: { estimate: atAccountPrice([['ai', 1]], AI_ESTIMATE) },
    includes: [DRAFT_REPLY],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, instructions: 'Mention the matching mugs.' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const first = await staffReview(context, place, input.id, false);
      const product = (await productNames(db, place, [first.product_id])).get(first.product_id);
      const drafted = await context.tools.call(DRAFT_REPLY, {
        rating: first.rating,
        body: [first.title, first.body].filter((t) => t.trim() !== '').join('\n'),
        ...(first.author === '' ? {} : { author: first.author }),
        ...(product ? { about: product.name } : {}),
        site: 'store',
        ...(input.instructions === undefined || input.instructions === '' ? {} : { instructions: input.instructions }),
      });
      if (!drafted.ok) throw new ToolError(drafted.error);
      const text = (drafted.data as { draft?: unknown }).draft;
      if (typeof text !== 'string' || text.trim() === '') throw invalid('id', 'AI wrote nothing for this review; try again, or write the answer yourself.');
      const row = await staffReview(context, place, input.id, true);
      const after = await changeReview(context, place, row.id, 'reply_draft = $4', [text.trim().slice(0, 4_000)]);
      const [out] = await staffOut(context, place, [after]);
      if (!out) throw notFound();
      return out;
    },
  });

  const photo = payTool({
    name: 'payments.product-reviews.photo',
    title: "Read a product review's picture",
    description:
      "A product review's picture as a JPEG (in base64), as our own code made it from what its author sent. publishedOnly answers it only while the review is published (what a store's page asks); staff read any review's whose Contact their Role sees.",
    input: z.object({ id: Id, productId: Id.optional().describe('The product it must be a review of.'), publishedOnly: queryBoolean().optional() }),
    output: z.object({ contentType: z.literal('image/jpeg'), contentBase64: z.string(), width: z.number().int(), height: z.number().int() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const row = await reviewRow(db, place, input.id);
      if (!row || !row.has_photo || (input.productId !== undefined && row.product_id !== input.productId)) throw notFound();
      if (input.publishedOnly === true) {
        if (row.status !== 'published' || !(await reviewSettingsOf(db, place)).settings.on) throw notFound();
      } else if (!(await seen(context, place, [row.contact_id])).has(row.contact_id)) {
        throw notFound();
      }
      const kept = await one<{ content: Buffer | null; width: number; height: number }>(
        db,
        'SELECT content, width, height FROM payments.product_review_photos WHERE sub_account_id = $1 AND account_id = $2 AND review_id = $3',
        [place.subAccountId, place.accountId, row.id],
      );
      if (!kept?.content) throw notFound();
      return { contentType: 'image/jpeg' as const, contentBase64: kept.content.toString('base64'), width: kept.width, height: kept.height };
    },
  });

  const published = payTool({
    name: 'payments.product-reviews.published',
    title: "A product's published reviews",
    description:
      "What a store's product page shows of a product's reviews: its published figures (count, average to two places, how many of each star) and its published reviews, newest first unless order says (oldest, highest, lowest), each with the name its author goes by, whether it is a verified purchase, whether it has a picture and the business's answer; never a Contact, an order or an email. writeUrl is the product's review form while the settings let anyone review. Nothing while the store takes no reviews (on false).",
    input: z.object({
      productId: Id,
      order: z.enum(['newest', 'oldest', 'highest', 'lowest']).optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
    }),
    output: z.object({ on: z.boolean(), summary: ReviewSummary, reviews: z.array(PublicReview), cursor: z.string().nullable(), writeUrl: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{ productId: EXAMPLE_ID }, { productId: EXAMPLE_ID, order: 'lowest' }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const { settings } = await reviewSettingsOf(db, place);
      const empty = { productId: input.productId, count: 0, average: null, stars: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } };
      if (!settings.on) return { on: false, summary: empty, reviews: [], cursor: null, writeUrl: null };
      const [summary] = await summariesOf(db, place, [input.productId]);
      const all = await rows<ReviewRow>(
        db,
        `SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND status = 'published' AND deleted_at IS NULL ORDER BY submitted_at DESC, id DESC`,
        [place.subAccountId, place.accountId, input.productId],
      );
      const order = input.order ?? 'newest';
      const sort = order === 'oldest' ? [{ field: 'at', direction: 'asc' as const }] : order === 'highest' ? [{ field: 'rating', direction: 'desc' as const }] : order === 'lowest' ? [{ field: 'rating', direction: 'asc' as const }] : undefined;
      const ordered = sorted(all, sort, { at: (r) => (r.edited_at ?? r.submitted_at).toISOString(), rating: (r) => r.rating });
      const { rows: page, cursor } = pageOf(ordered, input, 'payments.product-reviews.published', (r) => r.submitted_at, order === 'oldest');
      const open = settings.openReviews && (await liveProduct(db, place, input.productId)) !== null;
      return { on: true, summary: summary ?? empty, reviews: page.map(publicOut), cursor, writeUrl: open ? productReviewUrl(await reviewOrigin(deps, place), input.productId) : null };
    },
  });

  const summaries = payTool({
    name: 'payments.product-reviews.summaries',
    title: "Products' review figures",
    description:
      "Each product's published review figures, as a store's product list shows them: how many, their average to two places (null with none) and how many of each star. Nothing while the store takes no reviews (on false). At most 500 products.",
    input: z.object({ productIds: listParam(Id) }),
    output: z.object({ on: z.boolean(), summaries: z.array(ReviewSummary) }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{ productIds: [EXAMPLE_ID] }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      if (input.productIds.length > 500) throw invalid('productIds', 'At most 500 products at once.');
      const { settings } = await reviewSettingsOf(db, place);
      if (!settings.on) return { on: false, summaries: [] };
      return { on: true, summaries: await summariesOf(db, place, input.productIds) };
    },
  });

  const settingsGet = payTool({
    name: 'payments.product-reviews.settings.get',
    title: 'Read the product review settings',
    description:
      "Whether the store takes reviews (on: shown on its product pages and list, linked from each order's email), how a new or changed review is published (manual: staff publish each; verified: verified purchases at once; all: at once; one with a picture always waits for a person), whether anyone may review from a product's page (openReviews) besides buyers through their order's link, and the review request after an order is fulfilled (ask: on, afterDays, channels, message).",
    input: z.object({}),
    output: SettingsOut,
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: CATALOGUE,
    examples: [{}],
    async handler(_input, context) {
      return (await reviewSettingsOf(dbOf(context), placeOf(context))).settings;
    },
  });

  const settingsUpdate = payTool({
    name: 'payments.product-reviews.settings.update',
    title: 'Change the product review settings',
    description:
      "Changes the product review settings; what is left out stays. on: the store takes reviews. publish: manual, verified or all. openReviews: anyone may review from a product's page with their name and email (never as a verified purchase). ask: a review request after each order is fulfilled (on), afterDays after (0 to 60), on the channels named (email, sms, whatsapp), with its own words (message, {{link}} the order's review link; null for the usual words), through Reputation's review requests and their rules (consent, the days before a Contact is asked again). Saving what is set changes nothing.",
    input: z.object({
      on: z.boolean().optional(),
      publish: ProductReviewSettings.shape.publish.optional(),
      openReviews: z.boolean().optional(),
      ask: z
        .object({
          on: z.boolean().optional(),
          afterDays: z.number().int().min(0).max(ASK_DAYS_MAX).optional(),
          channels: z.array(RequestChannel).min(1).max(3).optional(),
          message: z.string().trim().min(1).max(1_600).nullable().optional(),
        })
        .optional(),
    }),
    output: SettingsOut,
    tables: ['payments.settings'],
    actionClass: 'reversible',
    action: 'manage-settings',
    sensitive: { kind: 'bulk-send', appliesTo: (input) => input.ask?.on === true },
    copy: CATALOGUE,
    examples: [{ on: true }, { on: true, publish: 'verified', openReviews: true }, { ask: { on: true, afterDays: 7, channels: ['email'] } }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const { settings: current, id: existing } = await reviewSettingsOf(db, place, { lock: true });
      const next: ProductReviewSettings = {
        on: input.on ?? current.on,
        publish: input.publish ?? current.publish,
        openReviews: input.openReviews ?? current.openReviews,
        ask: {
          on: input.ask?.on ?? current.ask.on,
          afterDays: input.ask?.afterDays ?? current.ask.afterDays,
          channels: input.ask?.channels === undefined ? current.ask.channels : [...new Set(input.ask.channels)],
          message: input.ask?.message === undefined ? current.ask.message : input.ask.message,
        },
      };
      if (next.ask.message !== null && !/\{\{\s*link\s*\}\}/.test(next.ask.message) && next.ask.message.length > 1_400) {
        throw invalid('ask.message', 'Leave room for the link, or place {{link}} in the words.');
      }
      if (sameValue(next, current)) return kept(context, current);
      let id = existing;
      if (id === null) {
        id = uuidv7();
        await db.query('INSERT INTO payments.settings (sub_account_id, account_id, id) VALUES ($1, $2, $3)', [place.subAccountId, place.accountId, id]);
      }
      const before = await snap(db, 'payment-settings', place, id);
      await db.query('UPDATE payments.settings SET product_reviews = $3, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId, JSON.stringify(next)]);
      await logRow(context, 'payment-settings', place, id, before);
      return next;
    },
  });

  const link = payTool({
    name: 'payments.product-reviews.link',
    title: "An order's review link",
    description:
      "The link to an order's review form for its Contact (made the first time it is asked for, then the same one): opened, it lists what the order bought from the catalogue, and a review left there is the Contact's, a verified purchase while the order stands paid. Answers the link, the Contact, each product with whether the Contact reviewed it through an order's link (a review sent from a product's page proves nothing of who wrote it), and how many are left to review. Refused while the store takes no reviews, or for an order with no Contact or nothing from the catalogue. Reputation's review-requests.send asks it for a request about an order.",
    input: z.object({ orderId: Id }),
    output: z.object({ url: z.string(), contactId: Id, products: z.array(z.object({ productId: Id, name: z.string(), reviewed: z.boolean() })), unreviewed: z.number().int() }),
    tables: ['payments.order_review_links'],
    actionClass: 'irreversible',
    undo: { none: 'A link given out keeps opening the form until its Contact is erased.' },
    action: 'edit',
    copy: COPY,
    examples: [{ orderId: EXAMPLE_ID }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const { settings } = await reviewSettingsOf(db, place);
      if (!settings.on) throw setupProblem(new ToolError({ code: 'invalid_input', message: 'The store takes no reviews: turn product reviews on in Payments settings first.', fields: [{ path: 'orderId', message: 'Product reviews are off.' }] }));
      const order = await lockUnder(context, place, 'order', input.orderId, () =>
        one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, input.orderId]),
      );
      if (!order || (order.contact_id !== null && !(await seen(context, place, [order.contact_id])).has(order.contact_id))) throw notFound();
      const made = await orderReviewLink(deps, context, place, order);
      if (typeof made === 'string' || order.contact_id === null) throw invalid('orderId', typeof made === 'string' ? made : 'The order names no Contact to ask.');
      const ids = orderProducts(order);
      const names = await productNames(db, place, ids);
      const reviewed = new Set(
        (
          await rows<{ product_id: string }>(db, "SELECT product_id FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND product_id = ANY ($4::uuid[]) AND via = 'order-link' AND deleted_at IS NULL", [
            place.subAccountId,
            place.accountId,
            order.contact_id,
            ids,
          ])
        ).map((r) => r.product_id),
      );
      const products = ids.map((id) => ({ productId: id, name: names.get(id)?.name ?? 'A product', reviewed: reviewed.has(id) }));
      const out = { url: made.url, contactId: order.contact_id, products, unreviewed: products.filter((p) => !p.reviewed && names.get(p.productId)?.gone !== true).length };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const formToken = (input: { link?: string | undefined; productId?: string | undefined }) =>
    input.link !== undefined ? { kind: ORDER_REVIEW_TOKEN, value: input.link } : input.productId !== undefined ? { kind: PRODUCT_TOKEN, value: input.productId } : null;

  async function bySecret(db: ClientBase, place: Place, productId: string, edit: string, locked?: { id: string; lock: true }): Promise<ReviewRow | null> {
    const sql = 'SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND edit_secret_sha256 = $4 AND deleted_at IS NULL';
    const values = [place.subAccountId, place.accountId, productId, sha(edit)];
    return (await (locked ? one<ReviewRow>(db, `${sql} AND id = $5 FOR UPDATE`, [...values, locked.id]) : one<ReviewRow>(db, sql, values))) ?? null;
  }

  async function linkedOrder(db: ClientBase, place: Place, token: string): Promise<{ order: OrderRow; contactId: string }> {
    const found = await one<{ order_id: string; deleted_at: Date | null }>(db, 'SELECT order_id, deleted_at FROM payments.order_review_links WHERE sub_account_id = $1 AND account_id = $2 AND token = $3', [
      place.subAccountId,
      place.accountId,
      token,
    ]);
    if (!found || found.deleted_at !== null) throw notFound();
    const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, found.order_id]);
    if (!order || order.contact_id === null) throw notFound();
    return { order, contactId: order.contact_id };
  }

  const FormReview = z.object({ rating: z.number().int(), title: z.string(), body: z.string(), author: z.string(), photo: z.boolean(), status: ReviewStatus });
  const FormProduct = z.object({ id: Id, name: z.string(), description: z.string().nullable(), review: FormReview.nullable() });
  const formReview = (r: ReviewRow | null | undefined) => (r === undefined || r === null ? null : { rating: r.rating, title: r.title, body: r.body, author: r.author, photo: r.has_photo, status: r.status });

  const open = payTool({
    name: 'payments.product-reviews.open',
    title: 'Open the product review form',
    description:
      "What a product review form shows a visitor: with an order's review link (link), what the order bought from the catalogue and the review its Contact left on each through an order's link, to leave or change (verified while the order stands paid); with a product's id alone (its store page's form), that product, whether anyone may review it (open: the settings' openReviews) and, with the secret its form answered (edit), the review it changes; and whether the visitor must give their name and email (asksWho). Refused while the store takes no reviews.",
    input: z.object({ link: LinkToken.optional(), productId: Id.optional(), edit: EditSecret.optional() }),
    output: z.object({ verified: z.boolean(), asksWho: z.boolean(), open: z.boolean(), products: z.array(FormProduct) }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: ['visitor'],
    visitor: { token: formToken },
    copy: COPY,
    examples: [{ productId: EXAMPLE_ID }, { link: 'r'.repeat(32) }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const { settings } = await reviewSettingsOf(db, place);
      if (!settings.on) throw new ToolError({ code: 'not_found', message: 'This store takes no reviews now.' });
      if (input.link !== undefined) {
        const { order, contactId } = await linkedOrder(db, place, input.link);
        const ids = orderProducts(order);
        const live = (await rows<{ id: string; name: string; description: string | null }>(
          db,
          'SELECT id, name, description FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND trashed_at IS NULL AND deleted_at IS NULL',
          [place.subAccountId, place.accountId, ids],
        )).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
        const mine = await rows<ReviewRow>(db, "SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND product_id = ANY ($4::uuid[]) AND via = 'order-link' AND deleted_at IS NULL", [
          place.subAccountId,
          place.accountId,
          contactId,
          ids,
        ]);
        const status = (await orderOut(db, place, order)).status;
        return {
          verified: status === 'paid' || status === 'partly-refunded',
          asksWho: false,
          open: true,
          products: live.map((p) => ({ id: p.id, name: p.name, description: p.description, review: formReview(mine.find((r) => r.product_id === p.id)) })),
        };
      }
      if (input.productId === undefined) throw notFound();
      const product = await liveProduct(db, place, input.productId);
      if (!product) throw notFound();
      const mine = input.edit === undefined ? null : await bySecret(db, place, product.id, input.edit);
      if (input.edit !== undefined && !mine) throw invalid('edit', 'This link no longer changes a review.');
      return { verified: false, asksWho: mine === null, open: settings.openReviews, products: [{ ...product, review: formReview(mine) }] };
    },
  });

  const submit = payTool({
    name: 'payments.product-reviews.submit',
    title: 'Leave or change a product review',
    description:
      "A visitor's review of a product: a rating from 1 to 5, a title, words and a picture (a JPEG, PNG or WebP of at most 8 MB and 40 million pixels, its first frame read again by our own code as a JPEG with nothing else the file held). With an order's review link (link) it is that order's Contact's, a verified purchase while the order bought it and stands paid, and changes their review of it through an order's link when there is one (one per Contact per product). With a product's id alone, where the settings let anyone review, the visitor gives their name and email, which finds or adds their Contact (a Contact it matches only gains a first or last name it lacks): each such send is a new review of its own, never a verified purchase and never a change to anything that Contact had, answered the same whoever the email is, with a secret (editSecret) that changes it later (edit). It waits for staff or is published at once as the settings say (one with a picture always waits); one staff hid stays hidden. Too many from one address (or, with none, from every call naming none) pause; past a high number of new ones on one product, each next one waits a little longer, a few minutes at most.",
    input: z.object({
      link: LinkToken.optional(),
      productId: Id,
      edit: EditSecret.optional(),
      rating: Rating,
      title: z.string().trim().max(120).optional(),
      body: z.string().trim().max(5_000).optional(),
      name: z.string().trim().max(100).optional().describe("The name shown with the review; left out on an order's link, the name the order was paid under, as a first name and last initial."),
      email: z.email().max(320).optional(),
      photo: Photo.nullable().optional().describe('A picture; null takes the one it has away.'),
      website: z.string().max(500).optional(),
    }),
    output: z.object({ status: ReviewStatus, verified: z.boolean(), editSecret: z.string().nullable() }),
    tables: ['payments.product_reviews', 'payments.product_review_photos'],
    actionClass: 'irreversible',
    undo: { none: "A review is its author's own; staff hide it." },
    action: 'create',
    principals: ['visitor'],
    visitor: { token: formToken, mayCall: [UPSERT] },
    attemptLimits: [SUBMIT_LIMIT, UNPLACED_LIMIT, OPEN_LIMIT],
    shownOnce: ['editSecret'],
    copy: COPY,
    examples: [
      { link: 'r'.repeat(32), productId: EXAMPLE_ID, rating: 5, title: 'Keeps tea hot', body: 'Pours cleanly and looks lovely on the counter.' },
      { productId: EXAMPLE_ID, rating: 4, body: 'Good value.', name: 'Ada Lovelace', email: 'ada@example.com' },
    ],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const { settings } = await reviewSettingsOf(db, place);
      if (!settings.on) throw new ToolError({ code: 'not_found', message: 'This store takes no reviews now.' });
      const address = typeof context.clientAddress === 'string' && context.clientAddress !== '' ? context.clientAddress : null;
      await (address === null ? context.attempts.count(UNPLACED_LIMIT, UNPLACED) : context.attempts.count(SUBMIT_LIMIT, address));
      const wantsPhoto = input.photo !== undefined && input.photo !== null;
      const bot = input.website !== undefined && input.website.trim() !== '';

      let order: OrderRow | null = null;
      let linkedContact: string | null = null;
      let secretRow: string | null = null;
      let typed: { email: string; name: string } | null = null;
      if (input.link !== undefined) {
        const linked = await linkedOrder(db, place, input.link);
        order = linked.order;
        linkedContact = linked.contactId;
        if (!orderProducts(order).includes(input.productId)) throw invalid('productId', 'This order did not buy that product.');
        if (!(await liveProduct(db, place, input.productId))) throw invalid('productId', 'This product is no longer sold here, so it takes no reviews.');
      } else {
        if (!(await liveProduct(db, place, input.productId))) throw notFound();
        if (input.edit !== undefined) {
          const found = await bySecret(db, place, input.productId, input.edit);
          if (!found) throw invalid('edit', 'This link no longer changes a review.');
          secretRow = found.id;
        } else {
          if (!settings.openReviews) throw invalid('productId', 'Only customers review this product, through the link in their order email.');
          if (input.email === undefined) throw invalid('email', 'Give your email, so the business knows who wrote it.');
          if (input.name === undefined || input.name === '') throw invalid('name', 'Give the name to show with your review.');
          if (bot) return kept(context, { status: statusAfterSend(settings, null, { verified: false, hasPhoto: wantsPhoto }), verified: false, editSecret: randomBytes(24).toString('base64url') });
          await context.attempts.count(OPEN_LIMIT, `product:${input.productId}`);
          typed = { email: input.email, name: input.name };
        }
      }
      if (bot) return kept(context, { status: 'pending' as const, verified: false, editSecret: null });

      const read =
        wantsPhoto && input.photo
          ? await readPhoto(input.photo.contentBase64).catch((error: unknown) => {
              if (error instanceof PhotoProblem) throw invalid('photo.contentBase64', error.message);
              throw error;
            })
          : null;

      const fromLink = order !== null;
      let contactId: string;
      let mine: ReviewRow | null = null;
      let first = true;
      if (secretRow !== null) {
        const id = secretRow;
        const locked = await lockUnder(
          context,
          place,
          'product-review',
          id,
          () => bySecret(db, place, input.productId, input.edit ?? '', { id, lock: true }),
          [input.productId],
        );
        if (!locked) throw invalid('edit', 'This link no longer changes a review.');
        mine = locked;
        contactId = locked.contact_id;
      } else {
        if (typed !== null) {
          const got = await context.tools.call(UPSERT, { email: typed.email, ...splitName(typed.name), fillBlankName: true });
          if (!got.ok) throw new ToolError(got.error);
          contactId = (got.data as { contact: { id: string } }).contact.id;
        } else if (linkedContact !== null) {
          contactId = linkedContact;
        } else {
          throw notFound();
        }
        await takeReferenced(context, place, [contactId, input.productId]);
        await lockKey(db, 'payments.product-review', place.subAccountId, input.productId, contactId);
        if (fromLink) {
          mine =
            (await one<ReviewRow>(
              db,
              "SELECT * FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND contact_id = $4 AND via = 'order-link' AND deleted_at IS NULL FOR UPDATE",
              [place.subAccountId, place.accountId, input.productId, contactId],
            )) ?? null;
        } else {
          first =
            (await one<{ id: string }>(db, 'SELECT id FROM payments.product_reviews WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND contact_id = $4 AND deleted_at IS NULL LIMIT 1', [
              place.subAccountId,
              place.accountId,
              input.productId,
              contactId,
            ])) === undefined;
        }
      }
      const status = order === null ? null : (await orderOut(db, place, order)).status;
      const verified = fromLink && (status === 'paid' || status === 'partly-refunded');
      const hasPhoto = read !== null || (input.photo === undefined && mine?.has_photo === true);
      const author = input.name !== undefined && input.name !== '' ? input.name.replace(/\s+/g, ' ') : mine !== null ? mine.author : order !== null ? await billingAuthor(db, place, order.id) : '';
      const values = { rating: input.rating, title: input.title ?? '', body: input.body ?? '', author };
      const at = now(context);
      let id: string;
      let secret: string | null = null;
      let next: ReviewStatus;
      if (mine === null) {
        id = uuidv7();
        next = statusAfterSend(settings, null, { verified, hasPhoto });
        secret = fromLink ? null : randomBytes(24).toString('base64url');
        await db.query(
          `INSERT INTO payments.product_reviews (sub_account_id, account_id, id, product_id, contact_id, order_id, verified, via, rating, title, body, author, has_photo, status, edit_secret_sha256, submitted_at, published_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
          [place.subAccountId, place.accountId, id, input.productId, contactId, order?.id ?? null, verified, fromLink ? 'order-link' : 'product-page', values.rating, values.title, values.body, values.author, hasPhoto, next, secret === null ? null : sha(secret), at, next === 'published' ? at : null],
        );
        await logRow(context, 'product-review', place, id, null);
      } else {
        id = mine.id;
        const same =
          read === null &&
          (input.photo !== null || !mine.has_photo) &&
          mine.rating === values.rating &&
          mine.title === values.title &&
          mine.body === values.body &&
          mine.author === values.author &&
          (!fromLink || (mine.verified === verified && mine.order_id === order?.id));
        if (same) return kept(context, { status: mine.status, verified: mine.verified, editSecret: null });
        next = statusAfterSend(settings, mine.status, { verified, hasPhoto });
        const sets = "rating = $4, title = $5, body = $6, author = $7, has_photo = $8, status = $9, edited_at = $10::timestamptz, published_at = CASE WHEN $9 = 'published' THEN coalesce(published_at, $10::timestamptz) ELSE published_at END";
        const changed = [values.rating, values.title, values.body, values.author, hasPhoto, next, at];
        const after = fromLink ? await changeReview(context, place, id, `${sets}, order_id = $11, verified = $12`, [...changed, order?.id ?? null, verified]) : await changeReview(context, place, id, sets, changed);
        next = after.status;
      }
      if (read !== null) {
        await db.query(
          `INSERT INTO payments.product_review_photos (sub_account_id, account_id, review_id, content_type, content, size, width, height, created_at)
           VALUES ($1, $2, $3, 'image/jpeg', $4, $5, $6, $7, $8::timestamptz)
           ON CONFLICT (sub_account_id, account_id, review_id) DO UPDATE SET content = EXCLUDED.content, size = EXCLUDED.size, width = EXCLUDED.width, height = EXCLUDED.height, created_at = EXCLUDED.created_at, version = payments.product_review_photos.version + 1`,
          [place.subAccountId, place.accountId, id, read.content, read.content.length, read.width, read.height, at],
        );
      } else if (input.photo === null && mine?.has_photo === true) {
        await db.query('UPDATE payments.product_review_photos SET content = NULL, size = 0, width = 0, height = 0, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND review_id = $3', [
          place.subAccountId,
          place.accountId,
          id,
        ]);
      }
      if (mine === null && first) {
        context.activity.event({
          type: REVIEW_SUBMITTED,
          schemaVersion: 1,
          recordKind: 'product-review',
          recordId: id,
          data: { reviewId: id, productId: input.productId, contactId, orderId: order?.id ?? null, rating: input.rating, verified },
        });
      }
      return { status: next, verified, editSecret: secret };
    },
  });

  const answer = payTool({
    name: 'payments.product-reviews.answer',
    title: 'Draft an answer to a new product review with Reviews AI',
    description:
      "The platform's own job: once a product review is first sent, Reviews AI drafts an answer as Reputation's settings say (the first of its agents naming the review's rating and the review site store, in that agent's tone, instructions and mode; else Reviews AI's own), charged to the Wallet as AI, and keeps it as the review's draft for a person to post: never posted by itself. A review hidden, answered or given a draft meanwhile, Reviews AI off, or an agent that leaves it to a person, is left alone.",
    input: EventJobInput,
    output: z.object({ status: z.enum(['drafted', 'left']), reason: z.string().nullable() }),
    tables: ['payments.product_reviews'],
    actionClass: 'irreversible',
    undo: { none: 'The AI charge stays; a person changes, posts or clears the draft.' },
    action: 'edit',
    principals: ['system'],
    onEvents: [REVIEW_SUBMITTED],
    platformCalls: [DRAFT_REPLY],
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: REVIEW_SUBMITTED, recordKind: 'product-review', recordId: EXAMPLE_ID }],
    async handler(input, context) {
      const left = (reason: string) => kept(context, { status: 'left' as const, reason });
      if (input.recordKind !== 'product-review' || input.recordId === null) return left('The event names no review.');
      const db = dbOf(context);
      const place = placeOf(context);
      const first = await reviewRow(db, place, input.recordId);
      if (!first || first.status === 'hidden') return left('The review is gone or hidden.');
      if (first.reply_body !== null || first.reply_draft !== null) return left('The review is answered, or someone is drafting an answer.');
      const product = (await productNames(db, place, [first.product_id])).get(first.product_id);
      const drafted = await context.tools.call(DRAFT_REPLY, {
        rating: first.rating,
        body: [first.title, first.body].filter((t) => t.trim() !== '').join('\n'),
        ...(first.author === '' ? {} : { author: first.author }),
        ...(product ? { about: product.name } : {}),
        site: 'store',
        asAgents: true,
      });
      if (!drafted.ok) {
        if (drafted.error.code === 'internal') throw new ToolError(drafted.error);
        return left(drafted.error.message);
      }
      const out = drafted.data as { draft: string | null; reason: string | null };
      if (out.draft === null || out.draft.trim() === '') return left(out.reason ?? 'Reviews AI left it to a person.');
      const row = await lockUnder(context, place, 'product-review', first.id, () => reviewRow(db, place, first.id, true));
      if (!row || row.status === 'hidden' || row.reply_body !== null || row.reply_draft !== null) return left('The review changed meanwhile.');
      await changeReview(context, place, row.id, 'reply_draft = $4', [out.draft.trim().slice(0, 4_000)]);
      return { status: 'drafted' as const, reason: null };
    },
  });

  const due = payTool({
    name: 'payments.product-reviews.due',
    title: 'Say whether a review request about an order still goes',
    description:
      "Whether a review request about an order, waiting to go, still goes as it leaves: not once the order is gone, refunded in full, called off (none of its payments went through) or has a payment disputed and not won.",
    input: z.object({ orderId: Id }),
    output: z.object({ due: z.boolean(), reason: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: COPY,
    examples: [{ orderId: EXAMPLE_ID }],
    async handler(input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, input.orderId]);
      if (!order) return { due: false, reason: 'the order is gone' };
      const undone = await orderUndone(db, place, order);
      return undone === null ? { due: true, reason: null } : { due: false, reason: undone.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase()) };
    },
  });

  const planAsk = payTool({
    name: 'payments.product-reviews.plan-ask',
    title: 'Plan the review request after an order is fulfilled',
    description:
      "The platform's own job: once an order is fulfilled, while the product review settings ask after fulfilment, plans its review request for the days they name after (payments.product-reviews.ask), once per order.",
    input: EventJobInput,
    output: z.object({ planned: z.boolean(), at: z.string().nullable() }),
    tables: ['engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A planned request is checked again when it is due, and goes only while the settings still ask.' },
    action: 'edit',
    principals: ['system'],
    onEvents: ['payments.order.fulfilled'],
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'payments.order.fulfilled', recordKind: 'order', recordId: EXAMPLE_ID }],
    async handler(input, context) {
      const none = () => kept(context, { planned: false, at: null });
      if (input.recordKind !== 'order' || input.recordId === null) return none();
      const db = dbOf(context);
      const place = placeOf(context);
      const { settings } = await reviewSettingsOf(db, place);
      if (!settings.on || !settings.ask.on) return none();
      const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, input.recordId]);
      if (!order || order.contact_id === null || order.imported || orderProducts(order).length === 0) return none();
      const at = context.now() + settings.ask.afterDays * DAY_MS;
      await scheduleEvent(db, { key: askKey(order.id), type: ASK_EVENT, recordKind: 'order', recordId: order.id, data: { orderId: order.id }, at: new Date(at), now: context.now(), tool: ASK_TOOL });
      return kept(context, { planned: true, at: new Date(at).toISOString() });
    },
  });

  const ask = payTool({
    name: ASK_TOOL,
    title: 'Ask for a review of what an order bought',
    description:
      "For the engine's timers only: the review request planned after an order was fulfilled goes to its Contact through Reputation's review-requests.send, with the order's review link, on the channels and in the words the product review settings name, under its rules: consent as for any marketing message, a Contact asked in the last days Reputation's settings name skipped, one who reviewed everything the order bought skipped. Nothing goes once the settings no longer ask, or the order is gone, refunded in full, called off or disputed.",
    input: DueEvent,
    output: z.object({ status: z.enum(['sent', 'blocked', 'skipped']), reason: z.string().nullable() }),
    tables: ['review_requests', 'messages', 'message_dispatches', 'payments.order_review_links'],
    actionClass: 'irreversible',
    undo: { none: 'A message that went cannot be taken back.' },
    action: 'edit',
    principals: ['system'],
    platformCalls: [REQUEST_SEND],
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: ASK_EVENT, recordKind: 'order', recordId: EXAMPLE_ID, data: { orderId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(input, context) {
      const skipped = (reason: string) => kept(context, { status: 'skipped' as const, reason });
      const db = dbOf(context);
      const place = placeOf(context);
      const orderId = typeof input.data['orderId'] === 'string' && Id.safeParse(input.data['orderId']).success ? input.data['orderId'] : null;
      if (!(await takeDue(db, input.eventId))) return skipped('Not due.');
      if (orderId === null) return skipped('No order named.');
      const { settings } = await reviewSettingsOf(db, place);
      if (!settings.on || !settings.ask.on) return skipped('The product review settings no longer ask after an order.');
      const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, orderId]);
      if (!order || order.contact_id === null) return skipped('The order is gone or names no Contact.');
      const undone = await orderUndone(db, place, order);
      if (undone !== null) return skipped(undone);
      const sent = await context.tools.call(REQUEST_SEND, {
        contactId: order.contact_id,
        orderId: order.id,
        channels: settings.ask.channels,
        ...(settings.ask.message === null ? {} : { message: settings.ask.message }),
      });
      if (!sent.ok) {
        if (sent.error.code === 'internal') throw new ToolError(sent.error);
        return skipped(sent.error.message);
      }
      const out = sent.data as { status: 'sent' | 'blocked' | 'skipped'; statusDetail: string | null };
      const answer = out.status === 'sent' ? { status: 'sent' as const, reason: null } : { status: out.status, reason: out.statusDetail };
      return context.activity.recorded ? answer : kept(context, answer);
    },
  });

  return [list, get, moderate, reply, suggest, photo, published, summaries, settingsGet, settingsUpdate, link, open, submit, answer, due, planAsk, ask];
}
