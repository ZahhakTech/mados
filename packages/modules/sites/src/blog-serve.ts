// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';

export interface BlogPlace {
  subAccountId: string;
  accountId: string;
  projectId: string;
  name: string;
  feed: boolean;
}

export interface LivePost {
  id: string;
  slug: string;
  title: string;
  html: string;
  categories: string[];
  description: string | null;
  image: string | null;
  noindex: boolean;
  publishedAt: string;
  updatedAt: string;
  oldSlugs: string[];
}

export async function livePosts(reader: Pool, blog: BlogPlace, now: number): Promise<LivePost[]> {
  const { rows } = await reader.query<{ id: string; live: { html: string; title: string; slug: string; categories: string[]; description: string | null; image: string | null; noindex: boolean }; at: Date; updated_at: Date; old_slugs: string[] }>(
    `SELECT id, live, coalesce(CASE WHEN status = 'scheduled' THEN scheduled_for END, published_at) AS at, updated_at, old_slugs FROM sites_posts
     WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND deleted_at IS NULL AND live IS NOT NULL
       AND (status = 'published' OR (status = 'scheduled' AND scheduled_for <= $4))
     ORDER BY at DESC, id DESC`,
    [blog.subAccountId, blog.accountId, blog.projectId, new Date(now)],
  );
  return rows.map((r) => ({
    id: r.id,
    slug: r.live.slug,
    title: r.live.title,
    html: r.live.html,
    categories: r.live.categories,
    description: r.live.description,
    image: r.live.image,
    noindex: r.live.noindex,
    publishedAt: r.at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    oldSlugs: r.old_slugs,
  }));
}

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sameCategory = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function postList(posts: readonly LivePost[], category: string, limit: number): string {
  const shown = posts.filter((p) => category === '' || p.categories.some((c) => sameCategory(c, category))).slice(0, limit);
  if (shown.length === 0) return '<p>No posts yet.</p>';
  return `<ul class="ps-post-list">${shown
    .map(
      (p) =>
        `<li><article>${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy" style="max-width:100%">` : ''}<h2><a href="/blog/${esc(p.slug)}">${esc(p.title)}</a></h2><p><time datetime="${esc(p.publishedAt)}">${esc(p.publishedAt.slice(0, 10))}</time></p>${p.description ? `<p>${esc(p.description)}</p>` : ''}</article></li>`,
    )
    .join('')}</ul>`;
}

export function fillPosts(html: string, posts: readonly LivePost[]): string {
  return html.replace(/<!--ps-posts:([^:>]*):(\d+)-->/g, (_m, category: string, limit: string) => postList(posts, decodeURIComponent(category), Number(limit)));
}

function listing(blog: BlogPlace, title: string, posts: readonly LivePost[], category: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="alternate" type="application/rss+xml" href="/feed${category ? `/category/${encodeURIComponent(category)}` : ''}" title="${esc(blog.name)}"><style>body{font-family:system-ui,sans-serif;max-width:860px;margin:0 auto;padding:24px 16px}.ps-post-list{list-style:none;padding:0}</style></head><body><main><h1>${esc(title)}</h1>${postList(posts, category, 100)}</main></body></html>`;
}

const rfc822 = (iso: string) => new Date(Date.parse(iso)).toUTCString();

function feed(origin: string, blog: BlogPlace, posts: readonly LivePost[], category: string): string {
  const items = posts
    .filter((p) => !p.noindex && (category === '' || p.categories.some((c) => sameCategory(c, category))))
    .slice(0, 20)
    .map(
      (p) =>
        `<item><title>${esc(p.title)}</title><link>${esc(`${origin}/blog/${p.slug}`)}</link><guid isPermaLink="true">${esc(`${origin}/blog/${p.slug}`)}</guid><pubDate>${rfc822(p.publishedAt)}</pubDate><description>${esc(p.description ?? '')}</description>${p.categories.map((c) => `<category>${esc(c)}</category>`).join('')}${p.image ? `<enclosure url="${esc(p.image)}" length="0" type="image/${/\.png(\?|$)/i.test(p.image) ? 'png' : 'jpeg'}"/>` : ''}</item>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${esc(blog.name)}${category ? ` · ${esc(category)}` : ''}</title><link>${esc(origin)}/</link><description>${esc(blog.name)}</description>${items}</channel></rss>`;
}

export function blogAnswer(request: Request, blog: BlogPlace, posts: readonly LivePost[], headers: Record<string, string>, finish: (html: string, path: string) => string = (html) => html): Response | null {
  const url = new URL(request.url);
  const origin = `${url.protocol}//${url.host}`;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const html = (body: string, status = 200, extra: Record<string, string> = {}) => new Response(request.method === 'HEAD' ? null : finish(body, path), { status, headers: { ...headers, 'content-type': 'text/html; charset=utf-8', ...extra } });
  const missing = () => new Response('Not found.', { status: 404, headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' } });
  const feedMatch = /^\/feed(?:\/category\/([^/]+))?$/.exec(path);
  if (feedMatch) {
    if (!blog.feed) return missing();
    const category = feedMatch[1] === undefined ? '' : decodeURIComponent(feedMatch[1]);
    if (category !== '' && !posts.some((p) => p.categories.some((c) => sameCategory(c, category)))) return missing();
    return new Response(request.method === 'HEAD' ? null : feed(origin, blog, posts, category), { status: 200, headers: { ...headers, 'content-type': 'application/rss+xml; charset=utf-8' } });
  }
  if (path === '/blog') return html(listing(blog, blog.name, posts, ''));
  const categoryMatch = /^\/blog\/category\/([^/]+)$/.exec(path);
  if (categoryMatch?.[1] !== undefined) {
    const category = decodeURIComponent(categoryMatch[1]);
    if (!posts.some((p) => p.categories.some((c) => sameCategory(c, category)))) return missing();
    return html(listing(blog, `${blog.name}: ${category}`, posts, category));
  }
  const postMatch = /^\/blog\/([a-z0-9][a-z0-9-]*)$/.exec(path);
  if (postMatch?.[1] !== undefined) {
    const slug = postMatch[1];
    const post = posts.find((p) => p.slug === slug);
    if (post) return html(post.html, 200, post.noindex ? { 'x-robots-tag': 'noindex' } : {});
    const moved = posts.find((p) => p.oldSlugs.includes(slug));
    if (moved) return new Response(null, { status: 301, headers: { ...headers, location: `${origin}/blog/${moved.slug}` } });
    return missing();
  }
  return null;
}

export function postUrls(origin: string, posts: readonly LivePost[]): { loc: string; lastmod: string }[] {
  return posts.filter((p) => !p.noindex).map((p) => ({ loc: `${origin}/blog/${p.slug}`, lastmod: p.updatedAt.slice(0, 10) }));
}
