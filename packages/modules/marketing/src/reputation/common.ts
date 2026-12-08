// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { scheduleEvent } from '@mados/engine';
import { Id, invalid, json, notFound, one, rows, type Place, type RecordMerge } from '@mados/record-core';
import { fixPage, uuidv7, type ToolContext } from '@mados/tools';
import type { BusinessEventInput } from '@mados/outbox';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { holdOutsideAgents } from '../agents.ts';
import { changeRow, insertRow, isoOrNull, keepNeedsReconnect, loadRow, logChange, updateRow, type ObjectKind, type Row } from '../objects.ts';
import { requestSaved, reviewSaved } from '../metrics.ts';
import { answerOf, type Thrown } from '../outside.ts';
import type { ReviewSite, SiteReview } from '../providers.ts';
import { settingsOf, waitMs, type Settings } from './settings.ts';
import { spamReason } from './spam.ts';
import { planSourceForget } from './forget.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const REPUTATION = 'reputation';
export const DRAFT = 'ai.text.draft';
export const AI_DRAFT_ESTIMATE = { amountMicros: 30_000, currency: 'USD', description: 'One AI draft through ai.text.draft, at most a few cents' } as const;
export const TOKEN_PURPOSE = 'marketing.review-source-token';
export const MANUAL = 'manual';
export const SYNC_EVERY_MS = 15 * 60_000;
export const SYNC_TOOL = 'review-sources.sync';

export const SOURCE: ObjectKind = {
  kind: 'review-source',
  table: 'review_sources',
  columns: ['site', 'kind', 'name', 'external_ref', 'review_url', 'report_url', 'status', 'status_reason', 'own_credentials', 'share', 'connected_by', 'connected_at'],
  remove: { status: 'disconnected', status_reason: 'The connection was undone.' },
};

export const REVIEW: ObjectKind = {
  kind: 'review',
  table: 'reviews',
  columns: [
    'source_id',
    'site',
    'external_id',
    'rating',
    'body',
    'author',
    'left_at',
    'edited_at',
    'removed_at',
    'contact_id',
    'request_id',
    'reply_body',
    'reply_at',
    'reply_by',
    'reply_draft',
    'report_status',
    'report_reason',
    'reported_at',
    'deleted_at',
    'spam',
    'spam_reason',
    'platform',
    'photo_media_id',
    'photo_url',
  ],
  remove: 'trash',
  stamped: true,
  saved: reviewSaved,
};

const Instant = BoundedOffsetInstant;

export const ReviewSource = z.object({
  id: Id,
  site: z.string(),
  siteLabel: z.string(),
  kind: z.enum(['review-site', 'business-profile']),
  name: z.string(),
  reviewUrl: z.string(),
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: z.string().nullable(),
  share: z.number().int(),
  ownCredentials: z.boolean(),
  takesReports: z.boolean(),
  connectedAt: Instant,
  syncedAt: Instant.nullable(),
});

export const ReportStatus = z.enum(['none', 'reported', 'to-report-outside', 'reported-outside', 'removed', 'kept']);

export const Review = z.object({
  id: Id,
  sourceId: Id.nullable(),
  site: z.string(),
  siteLabel: z.string(),
  rating: z.number().int().min(1).max(5),
  body: z.string(),
  author: z.string(),
  leftAt: Instant,
  addedByHand: z.boolean(),
  edited: z.boolean(),
  editedAt: Instant.nullable(),
  removed: z.boolean(),
  removedAt: Instant.nullable(),
  contactId: Id.nullable(),
  requestId: Id.nullable(),
  replied: z.boolean(),
  reply: z.object({ body: z.string(), at: Instant, by: z.string().nullable() }).nullable(),
  replyDraft: z.string().nullable(),
  report: z.object({ status: ReportStatus, reason: z.string().nullable(), at: Instant.nullable() }),
  spam: z.boolean(),
  spamReason: z.string().nullable(),
  sentiment: z.enum(['positive', 'neutral', 'negative']),
  platform: z.string().nullable(),
  photoUrl: z.string().nullable(),
});

export const Sentiment = z.enum(['positive', 'neutral', 'negative']);
export function sentimentOf(rating: number): z.output<typeof Sentiment> {
  return rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative';
}
export function sentimentSql(sentiment: z.output<typeof Sentiment>, alias = 'r'): string {
  return sentiment === 'positive' ? `${alias}.rating >= 4` : sentiment === 'neutral' ? `${alias}.rating = 3` : `${alias}.rating <= 2`;
}

export function notSpamSql(alias = 'r'): string {
  return `${alias}.spam = false`;
}

export interface Sites {
  get(name: string): ReviewSite | undefined;
  readonly all: readonly ReviewSite[];
}

export function sitesOf(list: readonly ReviewSite[]): Sites {
  const byName = new Map(list.map((s) => [s.name, s]));
  return { get: (name) => byName.get(name), all: list };
}

export function labelOf(sites: Sites, site: string): string {
  return site === MANUAL ? 'Added by hand' : (sites.get(site)?.label ?? site);
}

export function sourceOut(sites: Sites, row: Row): z.input<typeof ReviewSource> {
  const site = sites.get(String(row['site']));
  return {
    id: row.id,
    site: String(row['site']),
    siteLabel: labelOf(sites, String(row['site'])),
    kind: row['kind'] as 'review-site' | 'business-profile',
    name: String(row['name']),
    reviewUrl: String(row['review_url']),
    status: row['status'] as 'connected' | 'needs-reconnect' | 'disconnected',
    statusReason: (row['status_reason'] as string | null) ?? null,
    share: Number(row['share']),
    ownCredentials: row['own_credentials'] === true,
    takesReports: site?.reportReasons !== null && site?.reportReasons !== undefined,
    connectedAt: isoOrNull(row['connected_at']) ?? new Date(0).toISOString(),
    syncedAt: isoOrNull(row['synced_at']),
  };
}

export function reviewOut(sites: Sites, row: Row): z.input<typeof Review> {
  const replyBody = row['reply_body'] as string | null;
  const replyAt = isoOrNull(row['reply_at']);
  return {
    id: row.id,
    sourceId: (row['source_id'] as string | null) ?? null,
    site: String(row['site']),
    siteLabel: labelOf(sites, String(row['site'])),
    rating: Number(row['rating']),
    body: String(row['body']),
    author: String(row['author']),
    leftAt: isoOrNull(row['left_at']) ?? new Date(0).toISOString(),
    addedByHand: row['site'] === MANUAL,
    edited: row['edited_at'] !== null,
    editedAt: isoOrNull(row['edited_at']),
    removed: row['removed_at'] !== null,
    removedAt: isoOrNull(row['removed_at']),
    contactId: (row['contact_id'] as string | null) ?? null,
    requestId: (row['request_id'] as string | null) ?? null,
    replied: replyBody !== null,
    reply: replyBody !== null && replyAt !== null ? { body: replyBody, at: replyAt, by: (row['reply_by'] as string | null) ?? null } : null,
    replyDraft: (row['reply_draft'] as string | null) ?? null,
    report: { status: ReportStatus.parse(row['report_status']), reason: (row['report_reason'] as string | null) ?? null, at: isoOrNull(row['reported_at']) },
    spam: row['spam'] === true,
    spamReason: (row['spam_reason'] as string | null | undefined) ?? null,
    sentiment: sentimentOf(Number(row['rating'])),
    platform: (row['platform'] as string | null | undefined) ?? null,
    photoUrl: (row['photo_url'] as string | null | undefined) ?? null,
  };
}

export async function liveReview(db: ClientBase, place: Place, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, REVIEW, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return row;
}

export async function sourceOfReview(context: ToolContext, db: ClientBase, place: Place, sites: Sites, review: Row, what: string): Promise<{ source: Row; site: ReviewSite } | null> {
  const sourceId = review['source_id'] as string | null;
  if (sourceId === null) return null;
  const source = await loadRow(db, place, SOURCE, sourceId);
  if (!source) throw notFound();
  const site = sites.get(String(source['site']));
  if (!site) throw invalid('id', `${String(source['site'])} cannot be reached here: no provider for it is set up.`);
  holdOutsideAgents(context, { label: site.label, closed: site.closedToOutsideAgents, ownCredentials: source['own_credentials'] === true }, what);
  return { source, site };
}

export async function tokenOf(db: ClientBase, source: Row): Promise<string> {
  const id = source['token_secret_id'] as string | null;
  const token = source['status'] === 'connected' && id !== null ? await secrets.get(db, id, TOKEN_PURPOSE) : null;
  if (token === null) {
    throw invalid('id', `${String(source['name'])} is not connected now; an Admin must connect it again.`);
  }
  return token;
}

const attentionKey = (id: string) => `review-source-reconnect:review-source:${id}`;

export const SOURCE_ACCESS_TAKEN_BACK = 'review-sources.access-taken-back';

function needsReconnect(sites: Sites, source: Row, reason: string): BusinessEventInput {
  const site = sites.get(String(source['site']));
  return {
    type: 'reputation.source.needs-reconnect',
    schemaVersion: 1,
    data: json({
      sourceId: source.id,
      reason,
      attention: {
        key: attentionKey(source.id),
        kind: 'review-source-reconnect',
        title: `${String(source['name'])} needs to reconnect`,
        detail: `${reason} Until an Admin signs in to ${site?.label ?? String(source['site'])} again, its reviews stop updating and review requests use your other review sites.`,
        about: { kind: SOURCE.kind, id: source.id },
          fix: { label: 'Reconnect', tool: 'review-sources.connect', input: { site: String(source['site']) }, url: typeof source['sub_account_id'] === 'string' ? fixPage(source['sub_account_id'], 'settings/review-sites') : null },
        right: { module: REPUTATION, action: 'manage-settings' },
      },
    }),
  };
}

export async function markRevoked(context: ToolContext, db: ClientBase, place: Place, sites: Sites, source: Row, reason: string): Promise<Row> {
  const { row } = await changeRow(context, db, place, SOURCE, source, { status: 'needs-reconnect', status_reason: reason });
  context.activity.event(needsReconnect(sites, source, reason));
  await planSourceForget(db, context, row, sites.get(String(source['site'])), 'revoked');
  return row;
}

export function sourceRevoked(context: ToolContext, place: Place, sites: Sites, source: Row, reason: string): void {
  const label = sites.get(String(source['site']))?.label ?? String(source['site']);
  keepNeedsReconnect(context, place, SOURCE, source, {
    reason,
    action: SOURCE_ACCESS_TAKEN_BACK,
    why: (after) => `${label} took back our access to ${String(after['name'])}: ${reason}`,
    events: (after) => [needsReconnect(sites, after, reason)],
  });
}

export function reconnected(context: ToolContext, sourceId: string): void {
  context.activity.event({ type: 'reputation.source.reconnected', schemaVersion: 1, data: { sourceId, attentionResolved: attentionKey(sourceId) } });
}

export async function keepSync(db: ClientBase, context: ToolContext, sourceId: string): Promise<void> {
  const now = context.now();
  await scheduleEvent(db, { key: `review-sources.sync:${sourceId}`, type: 'review-sources.sync-due', data: { sourceId }, at: new Date(now + SYNC_EVERY_MS), now, tool: SYNC_TOOL });
}

export type ReviewsRead = Awaited<ReturnType<ReviewSite['reviews']>> | Thrown;

export async function reviewsAsk(db: ClientBase, sites: Sites, source: Row): Promise<{ site: ReviewSite; token: string; ref: string } | null> {
  const site = sites.get(String(source['site']));
  if (!site || source['status'] !== 'connected') return null;
  return { site, token: await tokenOf(db, source), ref: String(source['external_ref']) };
}

/** @outside */
export function readReviews(ask: { site: ReviewSite; token: string; ref: string }): Promise<ReviewsRead> {
  return answerOf(() => ask.site.reviews(ask.token, ask.ref));
}

export async function syncSource(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  sites: Sites,
  source: Row,
  notifyUserIds: readonly string[],
  answer: ReviewsRead | undefined,
  options: { plan?: boolean } = {},
): Promise<{ added: number; edited: number; removed: number; revoked: boolean }> {
  if (answer === undefined || source['status'] !== 'connected') return { added: 0, edited: 0, removed: 0, revoked: false };
  if (!answer.ok) {
    if (answer.revoked) {
      await markRevoked(context, db, place, sites, source, answer.reason);
      return { added: 0, edited: 0, removed: 0, revoked: true };
    }
    return { added: 0, edited: 0, removed: 0, revoked: false };
  }
  const held = await rows<Row>(db, 'SELECT * FROM reviews WHERE sub_account_id = $1 AND account_id = $2 AND source_id = $3 FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    source.id,
  ]);
  const byExternal = new Map(held.map((r) => [String(r['external_id']), r]));
  const settings = await settingsOf(db, place);
  const seen = new Set<string>();
  let added = 0;
  let edited = 0;
  let removed = 0;
  for (const review of answer.reviews) {
    if (!validReview(review) || seen.has(review.id)) continue;
    seen.add(review.id);
    const mine = byExternal.get(review.id);
    if (!mine) {
      const row = await insertRow(db, place, REVIEW, {
        id: uuidv7(),
        source_id: source.id,
        site: String(source['site']),
        external_id: review.id,
        rating: review.rating,
        body: review.body,
        author: review.author,
        left_at: review.leftAt,
        reply_body: review.reply?.body ?? null,
        reply_at: review.reply?.at ?? null,
        ...(await spamMark(db, place, settings, review)),
      });
      const linked = await linkToRequest(context, db, place, row);
      if (options.plan === true) await planReply(db, context, linked, settings, source);
      logChange(context, REVIEW, null, linked);
      received(context, sites, linked, notifyUserIds);
      added++;
      continue;
    }
    const changes: Record<string, unknown> = {};
    const forgotten = String(mine['body']) === '' && String(mine['author']) === '' && mine['removed_at'] !== null;
    if (forgotten) {
      Object.assign(changes, { rating: review.rating, body: review.body, author: review.author, reply_body: review.reply?.body ?? null, reply_at: review.reply?.at ?? null });
    } else if (Number(mine['rating']) !== review.rating || String(mine['body']) !== review.body) {
      changes['rating'] = review.rating;
      changes['body'] = review.body;
      changes['edited_at'] = new Date(context.now()).toISOString();
    }
    if (mine['removed_at'] !== null) changes['removed_at'] = null;
    if (Object.keys(changes).length > 0) {
      const { changed } = await changeRow(context, db, place, REVIEW, mine, changes);
      if (changed) edited++;
    }
  }
  for (const mine of held) {
    if (mine['removed_at'] !== null || seen.has(String(mine['external_id']))) continue;
    const changes: Record<string, unknown> = { removed_at: new Date(context.now()).toISOString() };
    if (mine['report_status'] === 'reported' || mine['report_status'] === 'reported-outside') changes['report_status'] = 'removed';
    await changeRow(context, db, place, REVIEW, mine, changes);
    removed++;
  }
  await db.query('UPDATE review_sources SET synced_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, source.id]);
  return { added, edited, removed, revoked: false };
}

async function spamMark(db: ClientBase, place: Place, settings: Settings, review: SiteReview): Promise<{ spam?: true; spam_reason?: string }> {
  if (!settings.spamCheck) return {};
  const why = await spamReason(db, place, { id: '00000000-0000-0000-0000-000000000000', body: review.body });
  return why === null ? {} : { spam: true, spam_reason: why };
}

export const AI_RESPOND_TOOL = 'reviews.ai.respond';
const replyKey = (reviewId: string) => `reviews.ai.respond:${reviewId}`;

const REPLY_WITHIN_MS = 14 * 86_400_000;

export async function planReply(db: ClientBase, context: ToolContext, review: Row, settings: Settings, source: Row): Promise<void> {
  if (settings.aiMode === 'off' || review['spam'] === true || review['reply_body'] !== null || review['site'] === MANUAL) return;
  const leftAt = Date.parse(isoOrNull(review['left_at']) ?? '');
  const connectedAt = Date.parse(isoOrNull(source['connected_at']) ?? '');
  if (Number.isNaN(leftAt) || leftAt < context.now() - REPLY_WITHIN_MS || (!Number.isNaN(connectedAt) && leftAt < connectedAt)) return;
  const now = context.now();
  await scheduleEvent(db, { key: replyKey(review.id), type: 'reviews.ai.respond-due', data: { reviewId: review.id }, at: new Date(now + waitMs(settings.aiWait)), now, tool: AI_RESPOND_TOOL });
}

export const CONTACT_READ = 'contacts.get';

const words = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];

function sameName(author: string, contact: { firstName?: unknown; lastName?: unknown }): boolean {
  const a = words(author);
  const first = typeof contact.firstName === 'string' ? words(contact.firstName) : [];
  const last = typeof contact.lastName === 'string' ? words(contact.lastName) : [];
  if (a.length === 0 || first.length === 0 || a[0] !== first[0]) return false;
  if (a.length === 1) return true;
  const surname = a[a.length - 1] ?? '';
  const theirs = last[last.length - 1] ?? '';
  return theirs !== '' && (surname === theirs || (surname.length === 1 && theirs.startsWith(surname)));
}

async function linkToRequest(context: ToolContext, db: ClientBase, place: Place, review: Row): Promise<Row> {
  const candidates = await rows<Row>(
    db,
    `SELECT * FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND clicked_source_id = $3 AND review_id IS NULL
        AND clicked_at > now() - interval '30 days' ORDER BY clicked_at DESC LIMIT 20 FOR UPDATE`,
    [place.subAccountId, place.accountId, review['source_id']],
  );
  for (const request of candidates) {
    const got = await context.tools.call(CONTACT_READ, { id: String(request['contact_id']) });
    if (!got.ok || !sameName(String(review['author']), got.data as Record<string, unknown>)) continue;
    const linked = await one<Row>(db, 'UPDATE reviews SET contact_id = $4, request_id = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *', [
      place.subAccountId,
      place.accountId,
      review.id,
      request['contact_id'],
      request.id,
    ]);
    await changeRow(context, db, place, REQUEST, request, { review_id: review.id });
    context.activity.event({
      type: 'reputation.review-request.reviewed',
      schemaVersion: 1,
      recordKind: 'contact',
      recordId: String(request['contact_id']),
      data: { requestId: request.id, reviewId: review.id },
    });
    return linked ?? review;
  }
  return review;
}

export const REQUEST: ObjectKind = {
  kind: 'review-request',
  table: 'review_requests',
  columns: [
    'contact_id',
    'source_id',
    'channel',
    'status',
    'status_detail',
    'message_id',
    'requested_by',
    'sent_at',
    'opened_at',
    'clicked_at',
    'clicked_source_id',
    'review_id',
    'feedback_at',
    'link_url',
    'collector_id',
    'words',
    'purpose',
    'repeats',
    'next_repeat_at',
    'only_site',
    'order_id',
  ],
  remove: { status: 'blocked', status_detail: 'Undone.' },
  saved: requestSaved,
};

export const FEEDBACK: ObjectKind = {
  kind: 'review-feedback',
  table: 'review_feedback',
  columns: ['request_id', 'contact_id', 'rating', 'status', 'message_id', 'reason', 'delivered_at'],
  remove: { status: 'failed' },
};

function validReview(review: SiteReview): boolean {
  return (
    typeof review.id === 'string' &&
    review.id.trim() !== '' &&
    Number.isInteger(review.rating) &&
    review.rating >= 1 &&
    review.rating <= 5 &&
    !Number.isNaN(Date.parse(review.leftAt))
  );
}

export function received(context: ToolContext, sites: Sites, row: Row, notifyUserIds: readonly string[]): void {
  const contactId = (row['contact_id'] as string | null) ?? null;
  const label = labelOf(sites, String(row['site']));
  context.activity.event({
    type: 'reputation.review.received',
    schemaVersion: 1,
    ...(contactId === null ? {} : { recordKind: 'contact', recordId: contactId }),
    data: {
      reviewId: row.id,
      rating: Number(row['rating']),
      site: String(row['site']),
      sourceId: (row['source_id'] as string | null) ?? null,
      contactId,
      ...(notifyUserIds.length === 0
        ? {}
        : { notify: { userIds: [...notifyUserIds], kind: 'record.changed', title: `New ${Number(row['rating'])}-star review on ${label}`, body: String(row['body']).slice(0, 200), recordId: row.id } }),
    },
  });
}

export async function followReviewMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = context.db as ClientBase;
  for (const kind of [REVIEW, REQUEST, FEEDBACK]) {
    const found = await rows<Row>(db, `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE`, [
      place.subAccountId,
      place.accountId,
      merge.mergedId,
    ]);
    for (const row of found) logChange(context, kind, row, await updateRow(db, place, kind, row.id, { contact_id: merge.keptId }));
  }
}
