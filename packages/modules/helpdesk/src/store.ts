// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { iso, json, lockKey, notFound, one, rows, slug as slugOf, type Place, type RecordUndoTarget } from '@mados/record-core';
import { appLink, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import sanitizeHtml from 'sanitize-html';
import { databaseNow } from '@mados/db';

export const HELP_CENTRE = 'help-centre';
export const CENTRE_TOKEN = 'helpdesk.centre';
export const ARTICLE_LINE = 'help-article';
export const CENTRE_LINE = 'help-centre';

export interface CentreRow {
  id: string;
  name: string;
  public: boolean;
  slug: string;
  version: string;
}

export async function centreOf(db: ClientBase, place: Place, lock = false): Promise<CentreRow> {
  const row = await one<CentreRow>(db, `SELECT id, name, public, slug, version FROM help_centres WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
  ]);
  if (!row) throw notFound();
  return row;
}

export async function centreBySlug(db: ClientBase, place: Place, slug: string): Promise<CentreRow> {
  const row = await one<CentreRow>(db, 'SELECT id, name, public, slug, version FROM help_centres WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3', [
    place.subAccountId,
    place.accountId,
    slug,
  ]);
  if (!row) throw notFound();
  return row;
}

const centreState = (c: CentreRow) => ({ name: c.name, public: c.public });

export function logCentre(context: ToolContext, before: CentreRow, after: CentreRow): void {
  context.activity.change({
    recordKind: CENTRE_LINE,
    recordId: after.id,
    before: json(centreState(before)),
    after: json(centreState(after)),
    versionBefore: Number(before.version),
    versionAfter: Number(after.version),
  });
}

export async function writeCentre(db: ClientBase, place: Place, id: string, state: { name: string; public: boolean }): Promise<CentreRow> {
  const row = await one<CentreRow>(
    db,
    `UPDATE help_centres SET name = $4, public = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3
     RETURNING id, name, public, slug, version`,
    [place.subAccountId, place.accountId, id, state.name, state.public],
  );
  if (!row) throw notFound();
  return row;
}

export async function centreUrl(context: ToolContext, centre: CentreRow): Promise<string | null> {
  const theme = await context.tools.call('brands.theme.get', {});
  if (!theme.ok) return null;
  const host = (theme.data as { appHost?: unknown }).appHost;
  return typeof host === 'string' && host !== '' ? appLink(host, `/help/${centre.slug}`) : null;
}

export async function centreOut(context: ToolContext, centre: CentreRow) {
  return { id: centre.id, name: centre.name, public: centre.public, slug: centre.slug, url: (await centreUrl(context, centre)) ?? '' };
}

export const centreUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM help_centres WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const current = await one<CentreRow>(db, 'SELECT id, name, public, slug, version FROM help_centres WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    if (!current) throw notFound();
    const s = (state ?? {}) as { name?: unknown; public?: unknown };
    const row = await writeCentre(db, place, id, {
      name: typeof s.name === 'string' ? s.name : current.name,
      public: typeof s.public === 'boolean' ? s.public : current.public,
    });
    return { version: Number(row.version) };
  },
  async describe(db, place, id) {
    const row = await one<{ name: string; public: boolean }>(db, 'SELECT name, public FROM help_centres WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row ? `it is now "${row.name}", ${row.public ? 'public' : 'private'}` : '';
  },
};

export interface ArticleRow {
  id: string;
  title: string;
  body: string;
  body_text: string;
  category: string | null;
  status: 'draft' | 'published';
  slug: string | null;
  published_at: Date | null;
  updated_at: Date;
  deleted_at: Date | null;
  version: string;
}

export const ARTICLE_COLUMNS = 'a.id, a.title, a.body, a.body_text, a.category, a.status, a.slug, a.published_at, a.updated_at, a.deleted_at, a.version';

export async function articleRow(db: ClientBase, place: Place, id: string, lock = false): Promise<ArticleRow | null> {
  return (
    (await one<ArticleRow>(db, `SELECT ${ARTICLE_COLUMNS} FROM help_articles a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
      place.subAccountId,
      place.accountId,
      id,
    ])) ?? null
  );
}

export async function liveArticle(db: ClientBase, place: Place, id: string, lock = false): Promise<ArticleRow> {
  const row = await articleRow(db, place, id, lock);
  if (!row || row.deleted_at !== null) throw notFound();
  return row;
}

export function articleUrl(row: Pick<ArticleRow, 'status' | 'slug'>, centre: CentreRow, base: string | null): string | null {
  return row.status === 'published' && row.slug !== null && centre.public && base !== null ? appLink(new URL(base).origin, `/help/${centre.slug}/${row.slug}`) : null;
}

export function articleOut(row: ArticleRow, centre: CentreRow, base: string | null) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    category: row.category,
    status: row.status,
    slug: row.slug,
    url: articleUrl(row, centre, base),
    publishedAt: iso(row.published_at),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: iso(row.deleted_at),
  };
}

function articleState(row: ArticleRow) {
  return { title: row.title, body: row.body, category: row.category, status: row.status, slug: row.slug, publishedAt: iso(row.published_at), deletedAt: iso(row.deleted_at) };
}

export function logArticle(context: ToolContext, before: ArticleRow | null, after: ArticleRow): void {
  context.activity.change({
    recordKind: ARTICLE_LINE,
    recordId: after.id,
    before: before === null ? null : json(articleState(before)),
    after: json(articleState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export interface ArticleState {
  title: string;
  body: string;
  category: string | null;
  status: 'draft' | 'published';
  slug: string | null;
  publishedAt: string | null;
  deletedAt: string | null;
}

export async function insertArticle(db: ClientBase, place: Place, id: string, s: ArticleState): Promise<ArticleRow> {
  const row = await one<ArticleRow>(
    db,
    `INSERT INTO help_articles AS a (sub_account_id, account_id, id, title, body, body_text, category, status, slug, published_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${ARTICLE_COLUMNS}`,
    [place.subAccountId, place.accountId, id, s.title, s.body, textOf(s.body), s.category, s.status, s.slug, s.publishedAt],
  );
  if (!row) throw new Error('a new help article came back empty');
  return row;
}

export async function writeArticle(db: ClientBase, place: Place, id: string, s: ArticleState): Promise<ArticleRow> {
  const row = await one<ArticleRow>(
    db,
    `UPDATE help_articles AS a SET title = $4, body = $5, body_text = $6, category = $7, status = $8, slug = $9, published_at = $10, deleted_at = $11,
       updated_at = now(), version = version + 1
     WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 RETURNING ${ARTICLE_COLUMNS}`,
    [place.subAccountId, place.accountId, id, s.title, s.body, textOf(s.body), s.category, s.status, s.slug, s.publishedAt, s.deletedAt],
  );
  if (!row) throw notFound();
  return row;
}

export const stateOf = (row: ArticleRow): ArticleState => articleState(row);

export async function freeSlug(db: ClientBase, place: Place, title: string): Promise<string> {
  await lockKey(db, 'helpdesk-slug', place.subAccountId);
  const base = (slugOf(title).slice(0, 80).replace(/-+$/, '') || 'article').replace(/^[^a-z0-9]+/, '') || 'article';
  const taken = new Set(
    (
      await rows<{ slug: string }>(db, `SELECT slug FROM help_articles WHERE sub_account_id = $1 AND account_id = $2 AND (slug = $3 OR slug LIKE $3 || '-%')`, [
        place.subAccountId,
        place.accountId,
        base,
      ])
    ).map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

export const articleUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await articleRow(db, place, id, true);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const current = await articleRow(db, place, id, true);
    if (!current) throw notFound();
    if (state === null || typeof state !== 'object') {
      const row = await writeArticle(db, place, id, { ...stateOf(current), deletedAt: current.deleted_at?.toISOString() ?? (await databaseNow(db)).toISOString() });
      return { version: Number(row.version) };
    }
    const s = state as Partial<ArticleState>;
    const row = await writeArticle(db, place, id, {
      title: s.title ?? current.title,
      body: s.body ?? current.body,
      category: s.category === undefined ? current.category : s.category,
      status: s.status ?? current.status,
      slug: s.slug === undefined ? current.slug : s.slug,
      publishedAt: s.publishedAt === undefined ? iso(current.published_at) : s.publishedAt,
      deletedAt: s.deletedAt ?? null,
    });
    return { version: Number(row.version) };
  },
  async describe(db, place, id) {
    const row = await articleRow(db, place, id);
    return row ? `it is now "${row.title}", ${row.status}${row.deleted_at ? ', in the trash' : ''}` : 'it is gone';
  },
};

const ALLOWED_TAGS = [...sanitizeHtml.defaults.allowedTags, 'img', 'h1', 'h2'];

export function cleanBody(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { ...sanitizeHtml.defaults.allowedAttributes, img: ['src', 'srcset', 'alt', 'title', 'width', 'height', 'loading'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  });
}

const ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

export function textOf(html: string): string {
  const text = sanitizeHtml(html.replace(/<\/(p|div|h[1-6]|li|br)>/gi, ' $&'), { allowedTags: [], allowedAttributes: {} });
  return text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m).replace(/\s+/g, ' ').trim();
}

export const SUMMARY_COLUMNS = 'a.id, a.title, a.category, a.status, a.slug, a.published_at, a.excerpt';

export interface ArticleSummary {
  id: string;
  title: string;
  category: string | null;
  status: 'draft' | 'published';
  slug: string | null;
  published_at: Date | null;
  excerpt: string;
}

export function excerptOf(row: Pick<ArticleSummary, 'excerpt'>, length = 200): string {
  return row.excerpt.length <= length ? row.excerpt : `${row.excerpt.slice(0, length - 1).trimEnd()}…`;
}

export function searchSql(query: string, params: unknown[]): { where: string; rank: string } | null {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  params.push(words.map((w) => `${w}:*`).join(' & '));
  const q = `to_tsquery('english', $${params.length})`;
  params.push(`%${query.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const like = `$${params.length}`;
  return { where: `(a.search @@ ${q} OR a.title ILIKE ${like})`, rank: `(ts_rank(a.search, ${q}) + CASE WHEN a.title ILIKE ${like} THEN 1 ELSE 0 END)` };
}
