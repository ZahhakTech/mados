// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, PRINCIPALS, dbOf, invalid, kept, listKey, one, placeOf, readCursor, recordTool, rows, writeCursor } from '@mados/record-core';
import { queryBoolean, uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import {
  ARTICLE_COLUMNS,
  SUMMARY_COLUMNS,
  HELP_CENTRE,
  articleOut,
  articleUrl,
  centreOf,
  centreUrl,
  cleanBody,
  excerptOf,
  freeSlug,
  insertArticle,
  liveArticle,
  logArticle,
  searchSql,
  stateOf,
  writeArticle,
  type ArticleRow,
  type ArticleSummary,
  type ArticleState,
} from '../store.ts';
import { databaseNow } from '@mados/db';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;
export const ArticleStatus = z.enum(['draft', 'published']);

export const HelpArticle = z.object({
  id: Id,
  title: z.string(),
  body: z.string(),
  category: z.string().nullable(),
  status: ArticleStatus,
  slug: z.string().nullable(),
  url: z.string().nullable(),
  publishedAt: Instant.nullable(),
  updatedAt: Instant,
  deletedAt: Instant.nullable(),
});

const Title = z.string().max(300);
const Body = z.string().max(500_000);
const Category = z.string().trim().max(120).nullable();

export const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own help content, not configuration." } as const;
const ARTICLE_COPY = { snapshots: 'copy', sharedItems: 'link' } as const;

const categoryOf = (value: string | null | undefined): string | null | undefined => (value === undefined ? undefined : value === null || value.trim() === '' ? null : value.trim());

async function published(db: Parameters<typeof freeSlug>[0], place: Parameters<typeof freeSlug>[1], next: ArticleState, now: number): Promise<ArticleState> {
  if (next.status !== 'published') return next;
  if (next.title.trim() === '') throw invalid('title', 'A published article needs a title; give it one, or keep it a draft.');
  return {
    ...next,
    slug: next.slug ?? (await freeSlug(db, place, next.title)),
    publishedAt: next.publishedAt ?? new Date(now).toISOString(),
  };
}

export function articleTools(): AnyTool[] {
  const create = recordTool({
    name: 'help-articles.create',
    title: 'Write a help article',
    description:
      'Writes a help article: a title, rich text (HTML; images from the media library by their links) and a category. It is a draft unless status is published, which needs a title and gives it its public link.',
    input: z.object({ title: Title.optional(), body: Body.optional(), category: Category.optional(), status: ArticleStatus.optional() }),
    output: HelpArticle,
    tables: ['help_articles'],
    actionClass: 'reversible',
    permission: { module: HELP_CENTRE, action: 'create' },
    copy: ARTICLE_COPY,
    examples: [{ title: 'How to return an item', body: '<p>Bring it back within 30 days.</p>', category: 'Orders' }, { title: 'Shipping times', status: 'published' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const state = await published(db, place, {
        title: (input.title ?? '').trim(),
        body: cleanBody(input.body ?? ''),
        category: categoryOf(input.category) ?? null,
        status: input.status ?? 'draft',
        slug: null,
        publishedAt: null,
        deletedAt: null,
      }, context.now());
      const row = await insertArticle(db, place, uuidv7(), state);
      logArticle(context, null, row);
      const centre = await centreOf(db, place);
      return articleOut(row, centre, await centreUrl(context, centre));
    },
  });

  const update = recordTool({
    name: 'help-articles.update',
    title: 'Change a help article',
    description:
      "Changes a help article's title, text, category or status: published puts it in the help centre (it needs a title), draft unpublishes it. Its link stays the same when its title changes.",
    input: z.object({ id: Id, title: Title.optional(), body: Body.optional(), category: Category.optional(), status: ArticleStatus.optional() }),
    output: HelpArticle,
    tables: ['help_articles'],
    actionClass: 'reversible',
    permission: { module: HELP_CENTRE, action: 'edit' },
    copy: ARTICLE_COPY,
    examples: [{ id: EXAMPLE_ID, title: 'Returns and exchanges' }, { id: EXAMPLE_ID, status: 'draft' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveArticle(db, place, input.id, true);
      const current = stateOf(before);
      const category = categoryOf(input.category);
      const next = await published(db, place, {
        ...current,
        title: input.title === undefined ? current.title : input.title.trim(),
        body: input.body === undefined ? current.body : cleanBody(input.body),
        category: category === undefined ? current.category : category,
        status: input.status ?? current.status,
      }, context.now());
      const centre = await centreOf(db, place);
      const base = await centreUrl(context, centre);
      if (JSON.stringify(next) === JSON.stringify(current)) return kept(context, articleOut(before, centre, base));
      const after = await writeArticle(db, place, before.id, next);
      logArticle(context, before, after);
      return articleOut(after, centre, base);
    },
  });

  const get = recordTool({
    name: 'help-articles.get',
    title: 'Read a help article',
    description: 'One help article, with its public link while it is published and the help centre is public. One in the trash is not found.',
    input: z.object({ id: Id }),
    output: HelpArticle,
    tables: [],
    actionClass: 'read',
    permission: { module: HELP_CENTRE, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveArticle(db, place, input.id);
      const centre = await centreOf(db, place);
      return articleOut(row, centre, await centreUrl(context, centre));
    },
  });

  const list = recordTool({
    name: 'help-articles.list',
    title: 'List help articles',
    description: 'The help articles, drafts and published, newest first: by status, category, words in the title or text, or the trash instead. count is every match. At most 200 a page.',
    input: z.object({
      status: ArticleStatus.optional(),
      category: z.string().optional(),
      query: z.string().max(200).optional(),
      trash: queryBoolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ articles: z.array(HelpArticle), count: z.number().int().nonnegative(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: HELP_CENTRE, action: 'view' },
    copy: COPY,
    examples: [{}, { status: 'published', category: 'Orders' }, { query: 'return' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const key = listKey({ status: input.status, category: input.category, query: input.query, trash: input.trash === true });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const params: unknown[] = [place.subAccountId, place.accountId];
      const where = ['a.sub_account_id = $1', 'a.account_id = $2', input.trash === true ? 'a.deleted_at IS NOT NULL' : 'a.deleted_at IS NULL'];
      if (input.status) {
        params.push(input.status);
        where.push(`a.status = $${params.length}`);
      }
      if (input.category !== undefined) {
        params.push(input.category.trim());
        where.push(`lower(a.category) = lower($${params.length})`);
      }
      let order = 'a.created_at DESC, a.id DESC';
      if (input.query !== undefined && input.query.trim() !== '') {
        const search = searchSql(input.query, params);
        if (search) {
          where.push(search.where);
          order = `${search.rank} DESC, ${order}`;
        } else where.push('FALSE');
      }
      const found = await rows<ArticleRow & { total: string }>(
        db,
        `SELECT ${ARTICLE_COLUMNS}, count(*) OVER () AS total FROM help_articles a WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
        params,
      );
      let count = found[0] ? Number(found[0].total) : 0;
      if (!found[0] && offset > 0) count = Number((await one<{ n: string }>(db, `SELECT count(*) AS n FROM help_articles a WHERE ${where.join(' AND ')}`, params))?.n ?? 0);
      const centre = await centreOf(db, place);
      const base = await centreUrl(context, centre);
      return {
        articles: found.map((row) => articleOut(row, centre, base)),
        count,
        cursor: found.length > 0 && offset + found.length < count ? writeCursor(offset + found.length, key) : null,
      };
    },
  });

  const remove = recordTool({
    name: 'help-articles.delete',
    title: 'Delete a help article',
    description: 'Moves a help article to the trash: it leaves the help centre, the Client Portal and AI agents\' answers. Undo brings it back as it was, at the same link.',
    input: z.object({ id: Id }),
    output: HelpArticle,
    tables: ['help_articles'],
    actionClass: 'reversible',
    permission: { module: HELP_CENTRE, action: 'delete' },
    copy: ARTICLE_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveArticle(db, place, input.id, true);
      const after = await writeArticle(db, place, before.id, { ...stateOf(before), deletedAt: (await databaseNow(db)).toISOString() });
      logArticle(context, before, after);
      const centre = await centreOf(db, place);
      return articleOut(after, centre, await centreUrl(context, centre));
    },
  });

  const search = recordTool({
    name: 'help-articles.search',
    title: 'Search help articles',
    description:
      'Published help articles matching words, best match first, each with its link and an excerpt: for a reply in a conversation or on a Ticket, the Client Portal and AI agents. Drafts, unpublished and deleted articles are never offered.',
    input: z.object({ query: z.string().trim().min(1).max(200), limit: z.coerce.number().int().min(1).max(50).optional() }),
    output: z.object({ articles: z.array(z.object({ id: Id, title: z.string(), category: z.string().nullable(), url: z.string().nullable(), excerpt: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: HELP_CENTRE, action: 'view' },
    principals: [...PRINCIPALS, 'live-ai-agent', 'member'],
    copy: COPY,
    examples: [{ query: 'return' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const params: unknown[] = [place.subAccountId, place.accountId];
      const match = searchSql(input.query, params);
      if (!match) return { articles: [] };
      const found = await rows<ArticleSummary>(
        db,
        `SELECT ${SUMMARY_COLUMNS} FROM help_articles a
          WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.deleted_at IS NULL AND a.status = 'published' AND ${match.where}
          ORDER BY ${match.rank} DESC, a.published_at DESC, a.id LIMIT ${input.limit ?? 10}`,
        params,
      );
      const centre = await centreOf(db, place);
      const base = await centreUrl(context, centre);
      return { articles: found.map((row) => ({ id: row.id, title: row.title, category: row.category, url: articleUrl(row, centre, base), excerpt: excerptOf(row) })) };
    },
  });

  return [create, update, get, list, remove, search];
}
