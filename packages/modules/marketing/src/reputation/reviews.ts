// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, escapeLike, invalid, kept, listKey, parseCsv, placeOf, readCursor, recordTool, rows, toCsv, unseenIds, visibleRecord, writeCursor, type Place } from '@mados/record-core';
import { atAccountPrice, ToolError, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { holdAutomatedReplies, isOutsideAgent } from '../agents.ts';
import { changeRow, insertRow, logChange, principalOf, type Row } from '../objects.ts';
import { AI_DRAFT_ESTIMATE, DRAFT, MANUAL, REPUTATION, REVIEW, Review, Sentiment, liveReview, notSpamSql, received, reviewOut, sentimentSql, sourceOfReview, sourceRevoked, tokenOf, type Sites } from './common.ts';
import { notifyNewReviews } from './settings.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own reviews, not configuration." } as const;
const Rating = z.coerce.number().int().min(1, 'Ratings run from 1 to 5.').max(5, 'Ratings run from 1 to 5.');
const Body = z.string().max(10_000);
const Author = z.string().trim().max(200);
const Instant = BoundedOffsetInstant;
const ReplyBody = z.string().trim().min(1, 'A reply needs words.').max(4_000);

async function shown(context: ToolContext, place: Place, sites: Sites, list: readonly Row[]): Promise<z.input<typeof Review>[]> {
  const contactIds = [...new Set(list.map((r) => r['contact_id']).filter((id): id is string => typeof id === 'string'))];
  const hidden = await unseenIds(context, place, contactIds);
  return list.map((r) => {
    const out = reviewOut(sites, r);
    return out.contactId !== null && hidden.has(out.contactId) ? { ...out, contactId: null } : out;
  });
}

function byHand(row: Row): void {
  if (row['site'] !== MANUAL) throw invalid('id', "This review came from its site: only the person who left it can change it there. Reviews added by hand can be edited and deleted here.");
}

function refusedBySite(context: ToolContext, place: Place, sites: Sites, source: Row, answer: { reason: string; revoked?: true; gone?: true }): never {
  if (answer.revoked) {
    sourceRevoked(context, place, sites, source, answer.reason);
    throw new ToolError({ code: 'invalid_input', message: `${String(source['name'])} took back our access: ${answer.reason} An Admin must connect it again.`, fields: [{ path: 'id', message: answer.reason }], waitsFor: { kind: 'review-source', id: source.id } });
  }
  if (answer.gone) throw invalid('id', 'This review no longer exists at its site: its author or the site removed it.');
  throw invalid('id', `The site refused: ${answer.reason}`);
}

export function reviewTools(sites: Sites): AnyTool[] {
  const list = recordTool({
    name: 'reviews.list',
    title: 'List reviews',
    description:
      "Every review from the Sub-account's connected sites and those added by hand, newest first: by site, rating, sentiment, dates, reply status, report status, spam, Contact or words. A review removed at its site is left out unless asked for. count is every match. At most 200 a page.",
    input: z.object({
      site: z.string().optional().describe('A connected site by its name (such as fake-reviews), or "manual" for reviews added by hand.'),
      sourceId: Id.optional(),
      minRating: Rating.optional(),
      maxRating: Rating.optional(),
      replied: queryBoolean().optional(),
      reported: queryBoolean().optional(),
      contactId: Id.optional(),
      query: z.string().max(200).optional(),
      includeRemoved: queryBoolean().optional(),
      from: Instant.optional().describe('Left at or after this time.'),
      to: Instant.optional().describe('Left before this time.'),
      sentiment: Sentiment.optional().describe('positive (4 or 5 stars), neutral (3) or negative (1 or 2).'),
      spam: queryBoolean().optional().describe('Only spam reviews (true) or none of them (false); both when left out.'),
      platform: z.string().trim().min(1).max(60).optional().describe("A hand-added review's platform label."),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ reviews: z.array(Review), count: z.number().int().nonnegative(), cursor: z.string().nullable(), closedSites: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{}, { minRating: 1, maxRating: 2 }, { replied: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const key = listKey(['reviews', { ...input, cursor: undefined, limit: undefined }]);
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const sources = await rows<Row>(db, 'SELECT * FROM review_sources WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
      const closed = isOutsideAgent(context)
        ? sources.filter((s) => sites.get(String(s['site']))?.closedToOutsideAgents === true && s['own_credentials'] !== true)
        : [];
      if (input.site !== undefined && input.site !== MANUAL && !sources.some((s) => s['site'] === input.site && s['status'] !== 'disconnected')) {
        throw invalid('site', `${sites.get(input.site)?.label ?? input.site} is not a connected review site here.`);
      }
      if (input.sourceId !== undefined && !sources.some((s) => s.id === input.sourceId)) throw invalid('sourceId', 'Not a review site of this Sub-account.');
      const asked = closed.find((s) => s.id === input.sourceId || s['site'] === input.site);
      if (asked) {
        const label = sites.get(String(asked['site']))?.label ?? String(asked['site']);
        throw new ToolError({ code: 'closed_to_surface', message: `${label} closes its reviews to outside agents under its terms. A person can read them here, or the business can connect its own developer credentials for ${label}.` });
      }
      if (input.from !== undefined && input.to !== undefined && Date.parse(input.to) < Date.parse(input.from)) throw invalid('to', 'The period ends before it starts.');
      const params: unknown[] = [place.subAccountId, place.accountId];
      const where = ['r.sub_account_id = $1', 'r.account_id = $2', 'r.deleted_at IS NULL'];
      const add = (sql: string, value: unknown) => {
        params.push(value);
        where.push(sql.replace('?', `$${params.length}`));
      };
      if (input.includeRemoved !== true) where.push('r.removed_at IS NULL');
      if (input.site !== undefined) add('r.site = ?', input.site);
      if (input.sourceId !== undefined) add('r.source_id = ?', input.sourceId);
      if (input.minRating !== undefined) add('r.rating >= ?', input.minRating);
      if (input.maxRating !== undefined) add('r.rating <= ?', input.maxRating);
      if (input.replied !== undefined) where.push(input.replied ? 'r.reply_body IS NOT NULL' : 'r.reply_body IS NULL');
      if (input.reported !== undefined) where.push(input.reported ? "r.report_status <> 'none'" : "r.report_status = 'none'");
      if (input.contactId !== undefined) add('r.contact_id = ?', input.contactId);
      if (input.from !== undefined) add('r.left_at >= ?::timestamptz', input.from);
      if (input.to !== undefined) add('r.left_at < ?::timestamptz', input.to);
      if (input.sentiment !== undefined) where.push(sentimentSql(input.sentiment));
      if (input.spam !== undefined) where.push(input.spam ? 'r.spam' : notSpamSql());
      if (input.platform !== undefined) add('lower(r.platform) = lower(?)', input.platform);
      if (input.query !== undefined && input.query.trim() !== '') {
        params.push(`%${escapeLike(input.query.trim())}%`);
        where.push(`(r.body ILIKE $${params.length} OR r.author ILIKE $${params.length})`);
      }
      if (closed.length > 0) add('(r.source_id IS NULL OR NOT (r.source_id = ANY (?::uuid[])))', closed.map((s) => s.id));
      params.push(limit, offset);
      const found = await rows<Row & { total: string }>(
        db,
        `SELECT r.*, count(*) OVER () AS total FROM reviews r WHERE ${where.join(' AND ')} ORDER BY r.left_at DESC, r.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      const count = Number(found[0]?.total ?? 0);
      return {
        reviews: await shown(context, place, sites, found),
        count,
        cursor: offset + found.length < count ? writeCursor(offset + found.length, key) : null,
        closedSites: [...new Set(closed.map((s) => String(s['site'])))],
      };
    },
  });

  const get = recordTool({
    name: 'reviews.get',
    title: 'Read a review',
    description: 'One review, with its reply, its report status and the Contact it is linked to.',
    input: z.object({ id: Id }),
    output: Review,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveReview(db, place, input.id);
      await sourceOfReview(context, db, place, sites, row, 'its reviews');
      const [out] = await shown(context, place, sites, [row]);
      if (!out) throw new Error('a review shown came back empty');
      return out;
    },
  });

  const create = recordTool({
    name: 'reviews.create',
    title: 'Add a review received offline',
    description:
      'Adds a review received offline, such as on a comment card: a rating from 1 to 5, the words, who left it and when, the platform it came from as you name it (such as "Google"; reputation.settings keeps your list) and their picture (a JPEG, PNG or WebP of at most 5 MB, kept in the media library). It shows in the list, the overview and widgets, labelled as added by hand, and can be edited or deleted.',
    input: z.object({ rating: Rating, body: Body.optional(), author: Author.optional(), leftAt: Instant.optional(), contactId: Id.optional(), platform: Platform.optional(), photo: Photo.optional() }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'create' },
    includes: [PHOTO_UPLOAD],
    copy: COPY,
    examples: [{ rating: 5, body: 'Lovely service.', author: 'Bob', leftAt: '2027-01-15T12:00:00.000Z' }, { rating: 4 }, { rating: 5, body: 'Kind staff and no wait.', author: 'Ana Lopez', platform: 'Google' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      if (input.contactId !== undefined) await contactHere(context, place, input.contactId);
      const leftAt = input.leftAt ?? new Date(context.now()).toISOString();
      if (Date.parse(leftAt) > context.now() + 60_000) throw invalid('leftAt', 'A review cannot be dated in the future.');
      const photo = input.photo === undefined ? null : await uploadPhoto(context, input.photo, input.author ?? '');
      const db = dbOf(context);
      const row = await insertRow(db, place, REVIEW, {
        id: uuidv7(),
        source_id: null,
        site: MANUAL,
        external_id: null,
        rating: input.rating,
        body: input.body ?? '',
        author: input.author ?? '',
        left_at: leftAt,
        contact_id: input.contactId ?? null,
        platform: input.platform ?? null,
        photo_media_id: photo?.id ?? null,
        photo_url: photo?.url ?? null,
      });
      logChange(context, REVIEW, null, row);
      received(context, sites, row, await notifyNewReviews(db, place));
      const [out] = await shown(context, place, sites, [row]);
      return out ?? reviewOut(sites, row);
    },
  });

  const update = recordTool({
    name: 'reviews.update',
    title: 'Change a review',
    description:
      "Marks any review as spam or not (spam: a spam review gets no AI reply, shows in no Review widget and counts in no figure), and changes a review added by hand: its rating, words, author, date, platform label or picture (null takes it off). A site's review changes only at its site.",
    input: z.object({
      id: Id,
      rating: Rating.optional(),
      body: Body.optional(),
      author: Author.optional(),
      leftAt: Instant.optional(),
      platform: Platform.nullable().optional(),
      photo: Photo.nullable().optional(),
      spam: z.boolean().optional(),
    }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    includes: [PHOTO_UPLOAD],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, body: 'Lovely service, quick too.' }, { id: EXAMPLE_ID, rating: 3 }, { id: EXAMPLE_ID, spam: true }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const first = await liveReview(dbOf(context), place, input.id);
      const handOnly = input.rating !== undefined || input.body !== undefined || input.author !== undefined || input.leftAt !== undefined || input.platform !== undefined || input.photo !== undefined;
      if (handOnly) byHand(first);
      else await sourceOfReview(context, dbOf(context), place, sites, first, 'its reviews');
      if (input.leftAt !== undefined && Date.parse(input.leftAt) > context.now() + 60_000) throw invalid('leftAt', 'A review cannot be dated in the future.');
      const photo = input.photo === undefined || input.photo === null ? null : await uploadPhoto(context, input.photo, input.author ?? String(first['author']));
      const db = dbOf(context);
      const before = await liveReview(db, place, input.id, true);
      const values: Record<string, unknown> = {};
      if (input.rating !== undefined) values['rating'] = input.rating;
      if (input.body !== undefined) values['body'] = input.body;
      if (input.author !== undefined) values['author'] = input.author;
      if (input.leftAt !== undefined) values['left_at'] = input.leftAt;
      if (input.platform !== undefined) values['platform'] = input.platform;
      if (input.photo === null) Object.assign(values, { photo_media_id: null, photo_url: null });
      if (photo !== null) Object.assign(values, { photo_media_id: photo.id, photo_url: photo.url });
      if (input.spam !== undefined && input.spam !== (before['spam'] === true)) Object.assign(values, { spam: input.spam, spam_reason: null });
      const { row, changed } = await changeRow(context, db, place, REVIEW, before, values);
      if (changed && input.spam !== undefined && values['spam'] !== undefined) {
        context.activity.event({ type: input.spam ? 'reputation.review.marked-spam' : 'reputation.review.unmarked-spam', schemaVersion: 1, data: { reviewId: row.id, site: String(row['site']) } });
      }
      const [out] = await shown(context, place, sites, [row]);
      const answer = out ?? reviewOut(sites, row);
      return changed ? answer : kept(context, answer);
    },
  });

  const remove = recordTool({
    name: 'reviews.delete',
    title: 'Delete a review added by hand',
    description: "Deletes a review added by hand; undo brings it back. A site's review is removed only at its site.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, deleted: z.boolean() }),
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'delete' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = (await rows<Row>(db, 'SELECT * FROM reviews WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, input.id]))[0];
      if (!row) throw invalid('id', 'Not a review of this Sub-account.');
      byHand(row);
      if (row['deleted_at'] !== null) return kept(context, { id: row.id, deleted: true });
      await changeRow(context, db, place, REVIEW, row, { deleted_at: new Date(context.now()).toISOString() });
      return { id: row.id, deleted: true };
    },
  });

  const linkContact = recordTool({
    name: 'reviews.link-contact',
    title: 'Link a review to a Contact',
    description: 'Links a review to the Contact who left it, so it shows on their timeline, or unlinks it (contactId null). A review left through a review request is linked by itself.',
    input: z.object({ id: Id, contactId: Id.nullable() }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, contactId: EXAMPLE_ID }, { id: EXAMPLE_ID, contactId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveReview(db, place, input.id, true);
      await sourceOfReview(context, db, place, sites, before, 'its reviews');
      if (input.contactId !== null) await contactHere(context, place, input.contactId);
      const { row, changed } = await changeRow(context, db, place, REVIEW, before, { contact_id: input.contactId });
      const [out] = await shown(context, place, sites, [row]);
      const answer = out ?? reviewOut(sites, row);
      return changed ? answer : kept(context, answer);
    },
  });

  return [list, get, create, update, remove, linkContact, ...importTools(sites), ...replyTools(sites), ...reportTools(sites)];
}

const IMPORT_COLUMNS = ['rating', 'text', 'name', 'date', 'platform'] as const;
const IMPORT_MAX_BASE64 = Math.ceil((5 * 1024 * 1024) / 3) * 4;
const IMPORT_MAX_ROWS = 5_000;

function importTools(sites: Sites): AnyTool[] {
  const template = recordTool({
    name: 'reviews.import.template',
    title: 'Download the reviews CSV template',
    description: `The CSV template reviews.import reads: the columns ${IMPORT_COLUMNS.join(', ')} (rating 1 to 5; date as 2026-11-02 or a date and time; platform optional), with one example row.`,
    input: z.object({}),
    output: z.object({ filename: z.string(), contentType: z.string(), csv: z.string(), columns: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: () =>
      Promise.resolve({
        filename: 'reviews-template.csv',
        contentType: 'text/csv',
        csv: toCsv([[...IMPORT_COLUMNS], [5, 'Kind staff and no wait at all.', 'Ana Lopez', '2026-11-02', 'Google']]),
        columns: [...IMPORT_COLUMNS],
      }),
  });

  const importReviews = recordTool({
    name: 'reviews.import',
    title: 'Import reviews from a CSV',
    description: `Adds reviews received elsewhere from a CSV file of at most 5 MB whose header names our template's columns (${IMPORT_COLUMNS.join(', ')}; see reviews.import.template): each row a review added by hand, labelled with its platform, or platform for rows that name none. Rows that cannot be read are listed with the reason and the rest are added. They start no workflow and notify no one. One import is one Activity log entry; undo takes them all back.`,
    input: z.object({
      csvBase64: z.string().min(1).max(IMPORT_MAX_BASE64, 'A CSV may be at most 5 MB.'),
      platform: Platform.optional().describe("The platform label for rows whose platform column is empty."),
    }),
    output: z.object({ imported: z.number().int().nonnegative(), reviews: z.array(Review), rejected: z.array(z.object({ row: z.number().int(), reason: z.string() })) }),
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'create' },
    copy: COPY,
    examples: [{ csvBase64: Buffer.from('rating,text,name,date,platform\n5,Lovely service.,Ana Lopez,2026-11-02,Google\n').toString('base64') }],
    handler: async (input, context) => {
      const table = parseCsv(Buffer.from(input.csvBase64, 'base64'));
      if (table === null || table.length === 0) throw invalid('csvBase64', 'That file is not a CSV.');
      const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
      const at = Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, header.indexOf(c)])) as Record<(typeof IMPORT_COLUMNS)[number], number>;
      if (at.rating < 0) throw invalid('csvBase64', `The CSV needs a "rating" column; its header names the template's columns (${IMPORT_COLUMNS.join(', ')}).`);
      const body = table.slice(1).filter((cells) => cells.some((c) => c.trim() !== ''));
      if (body.length > IMPORT_MAX_ROWS) throw invalid('csvBase64', `One import adds at most ${IMPORT_MAX_ROWS} reviews; split the file.`);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const cell = (cells: string[], column: (typeof IMPORT_COLUMNS)[number]) => (at[column] < 0 ? '' : (cells[at[column]] ?? '').trim());
      const rejected: { row: number; reason: string }[] = [];
      const made: Row[] = [];
      for (const [n, cells] of body.entries()) {
        const rating = Number(cell(cells, 'rating'));
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
          rejected.push({ row: n + 1, reason: 'The rating must be a whole number from 1 to 5.' });
          continue;
        }
        const dateText = cell(cells, 'date');
        const leftAt = dateText === '' ? now : Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(dateText) ? `${dateText}T12:00:00Z` : dateText);
        if (Number.isNaN(leftAt)) {
          rejected.push({ row: n + 1, reason: `"${dateText.slice(0, 40)}" is not a date; write it as 2026-11-02.` });
          continue;
        }
        if (leftAt > now + 60_000) {
          rejected.push({ row: n + 1, reason: 'A review cannot be dated in the future.' });
          continue;
        }
        const text = cell(cells, 'text');
        const author = cell(cells, 'name');
        const platform = cell(cells, 'platform') || input.platform || null;
        if (text.length > 10_000 || author.length > 200 || (platform !== null && platform.length > 60)) {
          rejected.push({ row: n + 1, reason: 'Too long: text holds at most 10,000 characters, name 200 and platform 60.' });
          continue;
        }
        const row = await insertRow(db, place, REVIEW, {
          id: uuidv7(),
          source_id: null,
          site: MANUAL,
          external_id: null,
          rating,
          body: text,
          author,
          left_at: new Date(leftAt).toISOString(),
          platform,
        });
        logChange(context, REVIEW, null, row);
        made.push(row);
      }
      if (made.length === 0) return kept(context, { imported: 0, reviews: [], rejected });
      context.activity.event({ type: 'reputation.reviews.imported', schemaVersion: 1, data: { count: made.length, rejected: rejected.length } });
      return { imported: made.length, reviews: await shown(context, place, sites, made.slice(0, 50)), rejected };
    },
  });

  return [template, importReviews];
}

export const AI_REPLY_BY = 'reviews-ai';

const PHOTO_UPLOAD = 'media.files.upload';
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
const PHOTO_MAX_BASE64 = Math.ceil((5 * 1024 * 1024) / 3) * 4;
const Platform = z.string().trim().min(1).max(60);
const Photo = z.object({
  name: z.string().trim().min(1).max(200),
  contentType: z.enum(PHOTO_TYPES),
  contentBase64: z.string().min(1).max(PHOTO_MAX_BASE64, 'A picture may be at most 5 MB.'),
});

async function uploadPhoto(context: ToolContext, photo: z.output<typeof Photo>, author: string): Promise<{ id: string; url: string }> {
  const ext = photo.contentType === 'image/png' ? 'png' : photo.contentType === 'image/webp' ? 'webp' : 'jpg';
  const base = (author.trim() === '' ? 'Reviewer' : author.trim()).replace(/[^\p{L}\p{N} ._-]+/gu, '').slice(0, 80) || 'Reviewer';
  const got = await context.tools.call(PHOTO_UPLOAD, { name: `${base} review picture.${ext}`, contentType: photo.contentType, contentBase64: photo.contentBase64 });
  if (!got.ok) {
    if (got.error.code === 'invalid_input') throw invalid('photo', got.error.message);
    throw new ToolError(got.error);
  }
  const file = got.data as { id: string; kind?: string; publicUrl: string };
  if (file.kind !== undefined && file.kind !== 'image') throw invalid('photo', 'The picture must be an image.');
  return { id: file.id, url: file.publicUrl };
}

async function contactHere(context: ToolContext, place: Place, contactId: string): Promise<void> {
  const record = await visibleRecord(context, place, contactId);
  if (record.kind !== 'contact') throw invalid('contactId', 'Not a Contact of this Sub-account.');
}

export async function postReply(context: ToolContext, sites: Sites, place: Place, id: string, body: string | null, verb: 'post' | 'edit' | 'delete', by?: string) {
  const first = await liveReview(dbOf(context), place, id);
  if (first['removed_at'] !== null) throw invalid('id', 'This review no longer exists at its site: its author or the site removed it.');
  if (verb === 'delete' && first['reply_body'] === null) throw invalid('id', 'This review has no reply yet.');
  if (body !== null && first['reply_body'] === body) return { before: first, row: first, changed: false };
  const found = await sourceOfReview(context, dbOf(context), place, sites, first, 'replying to its reviews');
  if (found) {
    const { site, source } = found;
    holdAutomatedReplies(context, site);
    const token = await tokenOf(dbOf(context), source);
    const ref = String(source['external_ref']);
    const external = String(first['external_id']);
    const answer = await context.outside(() => (body === null ? site.deleteReply(token, ref, external) : site.reply(token, ref, external, body)), { again: 'checks-first' });
    if (!answer.ok) refusedBySite(context, place, sites, source, answer);
  }
  const db = dbOf(context);
  const before = await liveReview(db, place, id, true);
  const values =
    body === null
      ? { reply_body: null, reply_at: null, reply_by: null }
      : { reply_body: body, reply_at: new Date(context.now()).toISOString(), reply_by: by ?? principalOf(context), reply_draft: null };
  const { row, changed } = await changeRow(context, db, place, REVIEW, before, values);
  context.activity.event({ type: `reputation.review.reply-${verb === 'post' ? 'posted' : verb === 'edit' ? 'edited' : 'deleted'}`, schemaVersion: 1, data: { reviewId: row.id, site: String(row['site']) } });
  return { before, row, changed };
}

function replyTools(sites: Sites): AnyTool[] {
  const NO_UNDO = { none: 'A posted reply cannot be undone: edit it with reviews.reply.update or delete it with reviews.reply.delete.' };

  const reply = recordTool({
    name: 'reviews.reply',
    title: 'Reply to a review',
    description:
      "Posts the business's public reply to a review: it goes to the site and shows with the review here. Posting cannot be undone; the reply can be edited or deleted where the site allows. A reply to a review added by hand is kept here only. Business profiles close replying to outside agents.",
    input: z.object({
      id: Id,
      body: ReplyBody,
      aiAnswer: z.boolean().optional(),
    }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'irreversible',
    undo: NO_UNDO,
    permission: { module: REPUTATION, action: 'send' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, body: 'Thank you for your kind words!' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const by = input.aiAnswer === true && context.tenant.principal.kind === 'system' ? AI_REPLY_BY : undefined;
      const { row, changed } = await postReply(context, sites, place, input.id, input.body, 'post', by);
      const [out] = await shown(context, place, sites, [row]);
      return changed ? (out ?? reviewOut(sites, row)) : kept(context, out ?? reviewOut(sites, row));
    },
  });

  const replyUpdate = recordTool({
    name: 'reviews.reply.update',
    title: 'Edit a reply to a review',
    description: 'Changes the words of a posted reply, at the site and here (a review with no reply yet gets this one). The Activity log keeps both versions.',
    input: z.object({ id: Id, body: ReplyBody }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'irreversible',
    undo: NO_UNDO,
    permission: { module: REPUTATION, action: 'send' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, body: 'Thank you, see you soon!' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { row, changed } = await postReply(context, sites, place, input.id, input.body, 'edit');
      const [out] = await shown(context, place, sites, [row]);
      return changed ? (out ?? reviewOut(sites, row)) : kept(context, out ?? reviewOut(sites, row));
    },
  });

  const replyDelete = recordTool({
    name: 'reviews.reply.delete',
    title: 'Delete a reply to a review',
    description: 'Deletes the business\'s reply to a review, at the site and here.',
    input: z.object({ id: Id }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'irreversible',
    undo: NO_UNDO,
    permission: { module: REPUTATION, action: 'send' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await liveReview(db, place, input.id, true);
      if (current['reply_body'] === null) {
        const [out] = await shown(context, place, sites, [current]);
        return kept(context, out ?? reviewOut(sites, current));
      }
      const { row } = await postReply(context, sites, place, input.id, null, 'delete');
      const [out] = await shown(context, place, sites, [row]);
      return out ?? reviewOut(sites, row);
    },
  });

  const draft = recordTool({
    name: 'reviews.reply.draft',
    title: 'Save a draft reply',
    description:
      'Saves a draft reply on a review, such as one AI suggested, for a person to post with reviews.reply. Nothing reaches the site. A null body clears the draft.',
    input: z.object({ id: Id, body: z.string().trim().max(4_000).nullable() }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, body: 'Thank you for telling us; we are sorry about the wait.' }, { id: EXAMPLE_ID, body: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveReview(db, place, input.id, true);
      await sourceOfReview(context, db, place, sites, before, 'its reviews');
      const body = input.body === null || input.body === '' ? null : input.body;
      const { row, changed } = await changeRow(context, db, place, REVIEW, before, { reply_draft: body });
      const [out] = await shown(context, place, sites, [row]);
      return changed ? (out ?? reviewOut(sites, row)) : kept(context, out ?? reviewOut(sites, row));
    },
  });

  const suggest = recordTool({
    name: 'reviews.reply.suggest',
    title: 'Have AI suggest a reply',
    description:
      "Has AI write a reply to a review in the business's name and saves it as the review's draft reply (replacing any draft), for a person to read, change and post with reviews.reply. Nothing reaches the site. instructions steer it (\"mention our new opening hours\"). Charged to the Wallet as AI; reviews.reply.draft changes or clears the draft.",
    input: z.object({ id: Id, instructions: z.string().trim().max(500).optional() }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'irreversible',
    undo: { none: 'The AI charge stays; change or clear the draft with reviews.reply.draft.' },
    spends: { estimate: atAccountPrice([['ai', 1]], AI_DRAFT_ESTIMATE) },
    permission: { module: REPUTATION, action: 'edit' },
    includes: ['settings.get', DRAFT],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, instructions: 'Invite them to ask for Sam next time.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveReview(db, place, input.id, true);
      await sourceOfReview(context, db, place, sites, before, 'its reviews');
      const named = await context.tools.call('settings.get', { key: 'general.business-name' });
      const business = named.ok && typeof (named.data as { value?: unknown }).value === 'string' ? String((named.data as { value: string }).value).trim() : '';
      const rating = Number(before['rating']);
      const words = String(before['body']).replace(/\s+/g, ' ').trim().slice(0, 4_000);
      const author = String(before['author']).trim();
      const brief = [
        `Write a short public reply from ${business === '' ? 'the business' : business} to a ${rating}-star review${author === '' ? '' : ` by ${author}`}.`,
        'Thank them by name if one is given. If the review is unhappy, apologise for their experience and invite them to get in touch; never admit fault, promise refunds or give out personal details. Plain text, no placeholders, at most 120 words.',
        words === '' ? 'The review has a rating only, no words.' : `The review: ${words}`,
        ...(input.instructions === undefined || input.instructions === '' ? [] : [`Also: ${input.instructions}`]),
      ].join('\n');
      const drafted = await context.tools.call(DRAFT, { action: 'draft', brief });
      if (!drafted.ok) throw new ToolError(drafted.error);
      const body = (drafted.data as { suggestion: string }).suggestion.trim().slice(0, 4_000);
      if (body === '') throw invalid('id', 'AI wrote nothing for this review; try again, or write the reply yourself.');
      const { row } = await changeRow(context, db, place, REVIEW, before, { reply_draft: body });
      const [out] = await shown(context, place, sites, [row]);
      return out ?? reviewOut(sites, row);
    },
  });

  return [reply, replyUpdate, replyDelete, draft, suggest];
}

function reportTools(sites: Sites): AnyTool[] {
  const report = recordTool({
    name: 'reviews.report',
    title: "Report a review that breaks a site's policy",
    description:
      "Reports a review for one of its site's reasons. Where the site takes reports through its API the report goes there and its outcome is followed (a review the site removes shows as removed after the next read); otherwise the answer gives the site's own reporting page, and reviews.report.update records what happened there. A review already reported is refused with the date.",
    input: z.object({ id: Id, reason: z.string().trim().min(1).max(200) }),
    output: z.object({ review: Review, reportUrl: z.string().nullable(), reasons: z.array(z.string()) }),
    tables: ['reviews'],
    actionClass: 'irreversible',
    undo: { none: 'A report sent to the site cannot be taken back.' },
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, reason: 'spam' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveReview(db, place, input.id, true);
      const found = await sourceOfReview(context, db, place, sites, before, 'reporting its reviews');
      if (!found) throw invalid('id', 'A review added by hand has no site to report it to; delete it instead.');
      if (before['removed_at'] !== null) throw invalid('id', 'This review no longer exists at its site.');
      const status = String(before['report_status']);
      if (status === 'reported' || status === 'reported-outside' || status === 'removed') {
        const at = before['reported_at'] instanceof Date ? before['reported_at'].toISOString().slice(0, 10) : String(before['reported_at']).slice(0, 10);
        throw invalid('id', `This review is already reported (on ${at}).`);
      }
      const reasons = found.site.reportReasons;
      const reportUrl = typeof found.source['report_url'] === 'string' ? found.source['report_url'] : null;
      if (reasons === null) {
        const { row } = await changeRow(context, db, place, REVIEW, before, { report_status: 'to-report-outside', report_reason: input.reason });
        const [out] = await shown(context, place, sites, [row]);
        return { review: out ?? reviewOut(sites, row), reportUrl, reasons: [] };
      }
      if (!reasons.includes(input.reason)) throw invalid('reason', `${found.site.label} takes reports for: ${reasons.join(', ')}.`);
      const { site, source } = found;
      const token = await tokenOf(db, source);
      const ref = String(source['external_ref']);
      const external = String(before['external_id']);
      const answer = await context.outside(() => site.report(token, ref, external, input.reason), { again: { never: 'the site keeps no key of ours for a report, so one sent again may be filed twice' } });
      if (!answer.ok) refusedBySite(context, place, sites, source, answer);
      const tx = dbOf(context);
      const now = await liveReview(tx, place, input.id, true);
      const { row } = await changeRow(context, tx, place, REVIEW, now, { report_status: 'reported', report_reason: input.reason, reported_at: new Date(context.now()).toISOString() });
      context.activity.event({ type: 'reputation.review.reported', schemaVersion: 1, data: { reviewId: row.id, site: String(row['site']), reason: input.reason } });
      const [out] = await shown(context, place, sites, [row]);
      return { review: out ?? reviewOut(sites, row), reportUrl: null, reasons: [...reasons] };
    },
  });

  const reportUpdate = recordTool({
    name: 'reviews.report.update',
    title: "Record a report's outcome",
    description:
      "Records a report made on the site's own page (reported-outside), or what the site decided (removed, or kept up). A review the site removes also shows as removed after the next read.",
    input: z.object({ id: Id, status: z.enum(['reported-outside', 'removed', 'kept']), reason: z.string().trim().min(1).max(200).optional() }),
    output: Review,
    tables: ['reviews'],
    actionClass: 'reversible',
    permission: { module: REPUTATION, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, status: 'reported-outside', reason: 'spam' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveReview(db, place, input.id, true);
      const found = await sourceOfReview(context, db, place, sites, before, 'reporting its reviews');
      if (!found) throw invalid('id', 'A review added by hand has no site to report it to.');
      const values: Record<string, unknown> = { report_status: input.status };
      if (input.reason !== undefined) values['report_reason'] = input.reason;
      if (input.status === 'reported-outside' && before['reported_at'] === null) values['reported_at'] = new Date(context.now()).toISOString();
      const { row, changed } = await changeRow(context, db, place, REVIEW, before, values);
      const [out] = await shown(context, place, sites, [row]);
      const answer = out ?? reviewOut(sites, row);
      return changed ? answer : kept(context, answer);
    },
  });

  return [report, reportUpdate];
}


