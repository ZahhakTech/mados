// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { PRINCIPALS, dbOf, invalid, kept, listKey, notFound, one, placeOf, readCursor, recordTool, rows, writeCursor } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import * as z from 'zod';
import { ARTICLE_COLUMNS, CENTRE_TOKEN, HELP_CENTRE, SUMMARY_COLUMNS, centreBySlug, centreOf, centreOut, excerptOf, logCentre, searchSql, writeCentre, type ArticleRow, type ArticleSummary, type CentreRow } from '../store.ts';
import { COPY } from './articles.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;
const HelpCentre = z.object({ id: z.uuid(), name: z.string(), public: z.boolean(), slug: z.string(), url: z.string() });
const PublicArticleRef = z.object({ slug: z.string(), title: z.string(), category: z.string().nullable(), excerpt: z.string() });
const Token = z.string().min(1).max(200);
const HOME_PAGE = 50;
const HOME_MAX = 200;

function reachable(context: ToolContext, centre: CentreRow): void {
  if (!centre.public && context.tenant.principal.kind === 'visitor') throw notFound();
}

const refOf = (row: ArticleSummary) => ({ slug: row.slug ?? '', title: row.title, category: row.category, excerpt: excerptOf(row) });

export function centreTools(): AnyTool[] {
  const get = recordTool({
    name: 'help-centre.get',
    title: 'Read the help centre',
    description: "The Sub-account's help centre: its name, whether it is public, its public token (slug) and its address on the Brand's host. It is public from the start, named after the Sub-account.",
    input: z.object({}),
    output: HelpCentre,
    tables: [],
    actionClass: 'read',
    permission: { module: HELP_CENTRE, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => centreOut(context, await centreOf(dbOf(context), placeOf(context.tenant))),
  });

  const update = recordTool({
    name: 'help-centre.update',
    title: 'Change the help centre',
    description: 'Renames the help centre, or makes it private (only Members in the Client Portal and AI agents read its articles) or public again.',
    input: z.object({ name: z.string().max(120).optional(), public: z.boolean().optional() }),
    output: HelpCentre,
    tables: ['help_centres'],
    actionClass: 'reversible',
    permission: { module: HELP_CENTRE, action: 'manage-settings' },
    copy: COPY,
    examples: [{ name: 'Acme help' }, { public: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await centreOf(db, place, true);
      const name = input.name === undefined ? before.name : input.name.trim();
      if (name === '') throw invalid('name', 'The name needs text; it cannot be empty or only spaces.');
      const next = { name, public: input.public ?? before.public };
      if (next.name === before.name && next.public === before.public) return kept(context, await centreOut(context, before));
      const after = await writeCentre(db, place, before.id, next);
      logCentre(context, before, after);
      return centreOut(context, after);
    },
  });

  const home = recordTool({
    name: 'help-centre.home',
    title: 'Open the help centre',
    description:
      "What a visitor sees on the help centre's home, with no sign-in: its name and the published articles by category (50 a page unless asked for up to 200, then a cursor for the next), and, with a query, what a search finds, best match first. A private help centre is not found to visitors.",
    input: z.object({ centre: Token, query: z.string().max(200).optional(), cursor: z.string().max(500).optional(), limit: z.coerce.number().int().min(1).max(HOME_MAX).optional() }),
    output: z.object({
      name: z.string(),
      categories: z.array(z.object({ name: z.string().nullable(), articles: z.array(PublicArticleRef) })),
      results: z.array(PublicArticleRef).nullable(),
      cursor: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: HELP_CENTRE, action: 'view' },
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { token: (input) => ({ kind: CENTRE_TOKEN, value: input.centre }) },
    copy: COPY,
    examples: [{ centre: 'help-0123456789abcdef01234567' }, { centre: 'help-0123456789abcdef01234567', query: 'return' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const centre = await centreBySlug(db, place, input.centre);
      reachable(context, centre);
      const live = `a.sub_account_id = $1 AND a.account_id = $2 AND a.deleted_at IS NULL AND a.status = 'published'`;
      const limit = input.limit ?? HOME_PAGE;
      const key = listKey({ home: centre.id });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const all = await rows<ArticleSummary>(
        db,
        `SELECT ${SUMMARY_COLUMNS} FROM help_articles a WHERE ${live} ORDER BY lower(a.category) NULLS LAST, lower(a.title), a.id LIMIT ${limit + 1} OFFSET ${offset}`,
        [place.subAccountId, place.accountId],
      );
      const more = all.length > limit;
      if (more) all.pop();
      const groups = new Map<string | null, { name: string | null; articles: ReturnType<typeof refOf>[] }>();
      for (const row of all) {
        const key = row.category === null ? null : row.category.toLowerCase();
        const group = groups.get(key) ?? { name: row.category, articles: [] };
        group.articles.push(refOf(row));
        groups.set(key, group);
      }
      const categories = [...groups.values()];
      let results: ReturnType<typeof refOf>[] | null = null;
      if (input.query !== undefined && input.query.trim() !== '') {
        const params: unknown[] = [place.subAccountId, place.accountId];
        const match = searchSql(input.query, params);
        results = match
          ? (await rows<ArticleSummary>(db, `SELECT ${SUMMARY_COLUMNS} FROM help_articles a WHERE ${live} AND ${match.where} ORDER BY ${match.rank} DESC, a.published_at DESC, a.id LIMIT 50`, params)).map(refOf)
          : [];
      }
      return { name: centre.name, categories, results, cursor: more ? writeCursor(offset + all.length, key) : null };
    },
  });

  const article = recordTool({
    name: 'help-centre.articles.get',
    title: 'Open a help centre article',
    description: "A published article on its own page of the help centre, by its link's slug, with no sign-in. A draft, an unpublished or deleted article, or any article while the help centre is private, is not found to visitors.",
    input: z.object({ centre: Token, article: z.string().min(1).max(200) }),
    output: z.object({ slug: z.string(), title: z.string(), body: z.string(), category: z.string().nullable(), updatedAt: Instant }),
    tables: [],
    actionClass: 'read',
    permission: { module: HELP_CENTRE, action: 'view' },
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { token: (input) => ({ kind: CENTRE_TOKEN, value: input.centre }) },
    copy: COPY,
    examples: [{ centre: 'help-0123456789abcdef01234567', article: 'how-to-return-an-item' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const centre = await centreBySlug(db, place, input.centre);
      reachable(context, centre);
      const row = await one<ArticleRow>(
        db,
        `SELECT ${ARTICLE_COLUMNS} FROM help_articles a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.slug = $3 AND a.status = 'published' AND a.deleted_at IS NULL`,
        [place.subAccountId, place.accountId, input.article],
      );
      if (!row) throw notFound();
      return { slug: row.slug ?? input.article, title: row.title, body: row.body, category: row.category, updatedAt: row.updated_at.toISOString() };
    },
  });

  return [get, update, home, article];
}
