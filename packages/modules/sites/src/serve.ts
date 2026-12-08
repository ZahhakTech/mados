// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { BuiltFile } from './render/render.ts';
import { blogAnswer, fillPosts, livePosts, postUrls, type BlogPlace, type LivePost } from './blog-serve.ts';
import { CHAT_PREVIEW_PAGE, EMBEDDED, apiFor, chatTestPage, embedScript, type Embedded } from './embed.ts';
import { editorHost } from './editor-host.ts';
import { formHost } from './form-host.ts';
import { PRODUCT_PATH, REVIEW_PHOTO_PATH, fillProducts, productPage, reviewQuery, type ReviewOrder } from './store-serve.ts';
import { fillWebinar, servedWebinar, type ServedWebinar } from './webinar-serve.ts';
import type { StoreProduct, StoreReviews } from './tools/store.ts';
import { defaultLlms, servedRobots } from './seo-files.ts';
import { servedSplits, type ServedSplit } from './split-tests.ts';
import { portalHostsOf } from '@mados/identity';
import { hashToken } from './tools/publish.ts';

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra } });

interface SiteMeta {
  name?: string;
  description?: string | null;
  pages: { id: string; name?: string; path: string; title: string; noindex: boolean; savedAt: string }[];
  redirects: { from: string; to: string }[];
  aiCrawlers?: 'allow' | 'block';
  llmsTxt?: boolean;
  indexNowKey?: string;
  business?: Record<string, unknown>;
}

const ldJson = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;

function headExtras(html: string, origin: string, path: string, meta: SiteMeta): string {
  const out: string[] = [];
  const url = `${origin}${path}`;
  if (!/<link[^>]+rel="canonical"/.test(html)) out.push(`<link rel="canonical" href="${xml(url)}"><meta property="og:url" content="${xml(url)}">`);
  if (path === '/') {
    out.push(ldJson({ '@context': 'https://schema.org', '@type': 'WebSite', name: meta.name ?? meta.pages[0]?.title ?? '', url: `${origin}/` }));
    if (meta.business) out.push(ldJson({ '@context': 'https://schema.org', ...meta.business, url: `${origin}/` }));
  } else {
    const pages = new Map(meta.pages.map((p) => [p.path, p.name ?? p.title]));
    const parts = path.split('/').filter(Boolean);
    const trail = [{ path: '/', name: pages.get('/') ?? 'Home' }];
    for (let i = 1; i <= parts.length; i++) {
      const at = `/${parts.slice(0, i).join('/')}`;
      const name = pages.get(at);
      if (name !== undefined) trail.push({ path: at, name });
    }
    if (trail.length > 1 && trail[trail.length - 1]?.path === path) {
      out.push(ldJson({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: trail.map((step, i) => ({ '@type': 'ListItem', position: i + 1, name: step.name, item: `${origin}${step.path === '/' ? '/' : step.path}` })) }));
    }
  }
  return out.length === 0 ? html : html.replace('</head>', () => `${out.join('')}</head>`);
}

export function applyConditions(html: string, params: URLSearchParams): string {
  const innermost = /<!--ps-if:([^>]*?)-->((?:(?!<!--ps-if:)[\s\S])*?)<!--\/ps-if-->/;
  let out = html;
  for (let guard = 0; guard < 10_000; guard++) {
    const match = innermost.exec(out);
    if (!match) break;
    const rule = match[1] ?? '';
    const keep = rule.split('&').every((part) => {
      const [rawName, ...rest] = part.split('=');
      const name = decodeURIComponent(rawName ?? '');
      if (!params.has(name)) return false;
      return rest.length === 0 || params.getAll(name).includes(decodeURIComponent(rest.join('=')));
    });
    out = out.slice(0, match.index) + (keep ? (match[2] ?? '') : '') + out.slice(match.index + match[0].length);
  }
  return out;
}

function fileFor(pathname: string): string {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return '';
  }
  if (path === '/' || path === '') return 'index.html';
  const trimmed = path.replace(/^\/+/, '').replace(/\/+$/, '');
  if (/\.[a-z0-9]{1,8}$/i.test(trimmed) && !trimmed.endsWith('.html')) return trimmed;
  return `${trimmed}/index.html`;
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function sitemap(origin: string, meta: SiteMeta, more: readonly { loc: string; lastmod: string }[] = []): string {
  const urls = [...meta.pages.filter((p) => !p.noindex).map((p) => ({ loc: `${origin}${p.path}`, lastmod: p.savedAt.slice(0, 10) })), ...more]
    .map((u) => `<url><loc>${xml(u.loc)}</loc>${u.lastmod ? `<lastmod>${xml(u.lastmod)}</lastmod>` : ''}</url>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

interface Found {
  files: Record<string, BuiltFile>;
  meta: SiteMeta;
  blog?: { place: BlogPlace; posts: LivePost[] };
  store?: { products: StoreProduct[]; reviews?: StoreReviews | null; photo?: { contentBase64: string } | null };
  webinar?: ServedWebinar;
  splits?: ServedSplit[];
}

const PREVIEW_STYLE =
  '<style>.ps-preview-note{display:block;padding:48px 24px;text-align:center;color:#475569;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;font:500 15px/1.5 system-ui,sans-serif}</style>';

const PREVIEW_PICKER =
  '<style>.ps-picking [data-ps-path]{cursor:crosshair}.ps-picked-hover{outline:2px solid #155eef!important;outline-offset:-2px}</style>' +
  '<script>(function(){var on=false,lit=null;function part(t){return t&&t.closest?t.closest("[data-ps-path]"):null}' +
  'addEventListener("message",function(e){if(e.source!==parent)return;var d=e.data||{};if(d.type==="mados-pick"){on=!!d.on;document.documentElement.classList.toggle("ps-picking",on);if(!on&&lit){lit.classList.remove("ps-picked-hover");lit=null}}});' +
  'document.addEventListener("mouseover",function(e){if(!on)return;var t=part(e.target);if(lit&&lit!==t)lit.classList.remove("ps-picked-hover");lit=t;if(t)t.classList.add("ps-picked-hover")},true);' +
  'document.addEventListener("click",function(e){if(!on)return;var t=part(e.target);if(!t)return;e.preventDefault();e.stopPropagation();' +
  'parent.postMessage({type:"mados-picked",path:t.getAttribute("data-ps-path"),tag:t.tagName.toLowerCase(),text:(t.innerText||"").replace(/\\s+/g," ").trim().slice(0,60)},"*")},true)})();</script>';

export interface MemberServe {
  prefix: string;
  ancestors: readonly string[];
}

export function answer(request: Request, found: Found, options: { preview: boolean; primary?: string | null | undefined; member?: MemberServe | undefined }): Response {
  const url = new URL(request.url);
  const origin = `${url.protocol}//${url.host}`;
  const main = options.primary ? `${url.protocol}//${options.primary}` : origin;
  const base: Record<string, string> = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'cache-control': options.preview ? 'private, no-store' : 'no-cache' };
  if (options.preview) {
    base['content-security-policy'] = 'sandbox allow-scripts allow-forms allow-popups allow-modals';
    base['x-robots-tag'] = 'noindex, nofollow';
    base['access-control-allow-origin'] = '*';
  }
  const member = options.member;
  if (member) {
    base['cache-control'] = 'private, no-store';
    base['x-robots-tag'] = 'noindex, nofollow';
    base['referrer-policy'] = 'strict-origin';
    base['content-security-policy'] = `frame-ancestors ${member.ancestors.length > 0 ? member.ancestors.join(' ') : "'none'"}`;
  }
  const live = !options.preview && !member;
  const head = request.method === 'HEAD';
  if (url.pathname === '/robots.txt') {
    const text = !live ? 'User-agent: *\nDisallow: /\n' : servedRobots(found.files['robots.txt']?.body, `${main}/sitemap.xml`, found.meta.aiCrawlers);
    return new Response(head ? null : text, { status: 200, headers: { ...base, 'content-type': 'text/plain; charset=utf-8' } });
  }
  if (url.pathname === '/llms.txt' && live) {
    if (found.meta.llmsTxt === false) return plain(404, 'Not found.', base);
    const text = found.files['llms.txt']?.body ?? defaultLlms(found.meta.name ?? found.meta.pages[0]?.title ?? 'Website', found.meta.description ?? undefined, found.meta.pages, main);
    return new Response(head ? null : text, { status: 200, headers: { ...base, 'content-type': 'text/plain; charset=utf-8' } });
  }
  if (url.pathname === '/sitemap.xml' && live) {
    const more = [...(found.blog ? postUrls(main, found.blog.posts) : []), ...(found.store ? found.store.products.map((p) => ({ loc: `${main}/products/${p.id}`, lastmod: '' })) : [])];
    return new Response(head ? null : sitemap(main, found.meta, more), { status: 200, headers: { ...base, 'content-type': 'application/xml; charset=utf-8' } });
  }
  if (live && found.meta.indexNowKey && url.pathname === `/${found.meta.indexNowKey}.txt`) {
    return new Response(head ? null : found.meta.indexNowKey, { status: 200, headers: { ...base, 'content-type': 'text/plain; charset=utf-8' } });
  }
  const canonicalPath = url.pathname.length > 1 && url.pathname.endsWith('/') && !found.meta.pages.some((p) => p.path === url.pathname) ? url.pathname.replace(/\/+$/, '') : url.pathname;
  if (found.blog) {
    const answered = blogAnswer(request, found.blog.place, found.blog.posts, base, !live ? undefined : (html, path) => headExtras(html, main, path, found.meta));
    if (answered && (answered.status !== 404 || !Object.hasOwn(found.files, fileFor(url.pathname)))) return answered;
  }
  if (found.store) {
    const pictured = REVIEW_PHOTO_PATH.exec(url.pathname);
    if (pictured) {
      const photo = found.store.products.some((p) => p.id === pictured[1]) ? found.store.photo : null;
      if (!photo) return plain(404, 'Not found.', { ...base, 'x-robots-tag': 'noindex' });
      return new Response(head ? null : Buffer.from(photo.contentBase64, 'base64'), {
        status: 200,
        headers: { ...base, 'content-type': 'image/jpeg', 'content-security-policy': "default-src 'none'" },
      });
    }
    const productId = PRODUCT_PATH.exec(url.pathname)?.[1];
    if (productId !== undefined) {
      const product = found.store.products.find((p) => p.id === productId);
      if (!product) {
        const missing = found.files['404.html'];
        return missing ? new Response(head ? null : missing.body, { status: 404, headers: { ...base, 'content-type': missing.contentType, 'x-robots-tag': 'noindex' } }) : plain(404, 'Not found.', base);
      }
      const page = productPage(product, found.files['index.html']?.body ?? null, `${main}/products/${product.id}`, found.store.reviews ?? null, reviewQuery(url.searchParams));
      return new Response(head ? null : !live ? page : headExtras(page, main, `/products/${product.id}`, found.meta), { status: 200, headers: { ...base, 'content-type': 'text/html; charset=utf-8' } });
    }
  }
  const redirect = found.meta.redirects.find((r) => r.from === url.pathname || `${r.from}/` === url.pathname);
  if (redirect) {
    const to = redirect.to.startsWith('/') ? `${origin}${redirect.to}` : redirect.to;
    return new Response(null, { status: 301, headers: { ...base, location: to } });
  }
  const personal = found.webinar !== undefined && /^\/watch\/[A-Za-z0-9_-]{20,200}\/?$/.test(url.pathname);
  if (personal) {
    base['referrer-policy'] = 'no-referrer';
    base['x-robots-tag'] = 'noindex, nofollow';
  }
  const path = personal ? 'watch/index.html' : fileFor(url.pathname);
  const split = found.splits?.find((s) => {
    const page = found.meta.pages.find((m) => m.id === s.pageId);
    return page !== undefined && fileFor(page.path) === path;
  });
  const second: BuiltFile | undefined = split !== undefined && (split.kept || url.searchParams.get('ps-split') === 'b') ? { contentType: 'text/html; charset=utf-8', body: split.html } : undefined;
  if (second !== undefined && split?.kept === false) base['x-robots-tag'] = 'noindex';
  const file = second ?? (path !== '' && !path.startsWith('_') && Object.hasOwn(found.files, path) ? found.files[path] : undefined);
  const notFound = file === undefined;
  const served = file ?? found.files['404.html'];
  if (!served) return plain(404, 'Not found.', base);
  let body = served.body;
  if (served.contentType.startsWith('text/html')) {
    body = applyConditions(body, url.searchParams);
    if (found.blog) body = fillPosts(body, found.blog.posts);
    if (found.store) body = fillProducts(body, found.store.products, path === 'index.html');
    if (found.webinar) body = fillWebinar(body, found.webinar);
    if (options.preview) body = body.replace('<head>', `<head><meta name="robots" content="noindex, nofollow">${PREVIEW_STYLE}`).replace('</body>', () => `${PREVIEW_PICKER}</body>`);
    else if (!notFound && !personal && live) body = headExtras(body, main, canonicalPath, found.meta);
  }
  if (member && !served.base64 && /^(text\/(html|css|javascript)|application\/(javascript|json))/.test(served.contentType)) body = body.replace(/(["'(=\s,])\/assets\//g, `$1${member.prefix}/assets/`);
  const headers: Record<string, string> = { ...base, 'content-type': served.contentType };
  if (notFound) headers['x-robots-tag'] = 'noindex';
  const bytes = served.base64 ? Buffer.from(body, 'base64') : body;
  if (live && !notFound) {
    headers['etag'] = `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 27)}"`;
    if (unchanged(request.headers.get('if-none-match'), headers['etag'])) return new Response(null, { status: 304, headers });
  }
  return new Response(head ? null : bytes, { status: notFound ? 404 : 200, headers });
}

function unchanged(asked: string | null, tag: string): boolean {
  if (asked === null) return false;
  return asked.split(',').some((one) => {
    const t = one.trim();
    return t === '*' || t.replace(/^W\//, '') === tag;
  });
}

const PRIMARY_HOST = `(SELECT CASE WHEN m.root_mode = 'redirect-to-www' THEN 'www.' || m.host ELSE m.host END FROM sites_domains m
      WHERE m.sub_account_id = p.sub_account_id AND m.account_id = p.account_id AND m.project_id = p.id AND m.status = 'verified' AND m.purpose = 'site' ORDER BY m.created_at LIMIT 1) AS primary_host`;

interface LiveRow {
  files: Record<string, BuiltFile>;
  primary_host: string | null;
  build_id: string | null;
  sub_account_id: string;
  account_id: string;
  id: string;
  type: string;
  name: string;
  settings: Record<string, unknown>;
}

export interface SiteHost {
  matches(host: string): boolean;
  fetch(request: Request): Promise<Response>;
}

export interface SitesHosts {
  sites: SiteHost;
  previews: SiteHost;
  editors: SiteHost;
  forms: SiteHost;
  domains: SiteHost;
}

export interface Routing {
  set(host: string, mode: 'site' | 'redirect' | null): void;
  has(host: string): boolean;
  load(reader: Pool): Promise<void>;
}

const RELOAD_MS = 10_000;

export function createRouting(options: { reader?: Pool; now?: () => number } = {}): Routing {
  let hosts = new Map<string, 'site' | 'redirect'>();
  const now = options.now ?? (() => performance.now());
  let loadedAt = -Infinity;
  let loading: Promise<void> | null = null;
  let since: Map<string, 'site' | 'redirect' | null> | null = null;
  async function read(reader: Pool): Promise<void> {
    const mine = new Map<string, 'site' | 'redirect' | null>();
    since = mine;
    try {
      const { rows } = await reader.query<{ host: string; root_mode: string | null }>(`SELECT host, root_mode FROM sites_domains WHERE status = 'verified' AND purpose = 'site' AND tenancy.sub_account_live(account_id, sub_account_id)`);
      const next = new Map<string, 'site' | 'redirect'>();
      for (const row of rows) {
        if (row.root_mode === 'redirect-to-www') {
          next.set(row.host, 'redirect');
          next.set(`www.${row.host}`, 'site');
        } else next.set(row.host, 'site');
      }
      for (const [host, mode] of mine) {
        if (mode === null) next.delete(host);
        else next.set(host, mode);
      }
      hosts = next;
      loadedAt = now();
    } finally {
      since = null;
    }
  }
  const load = (reader: Pool): Promise<void> => {
    loading ??= read(reader).finally(() => {
      loading = null;
    });
    return loading;
  };
  return {
    set: (host, mode) => {
      const name = host.toLowerCase();
      if (mode === null) hosts.delete(name);
      else hosts.set(name, mode);
      since?.set(name, mode);
    },
    has: (host) => {
      if (options.reader !== undefined && loading === null && now() - loadedAt >= RELOAD_MS) void load(options.reader).catch(() => undefined);
      return hosts.has((host.split(':')[0] ?? host).toLowerCase());
    },
    load,
  };
}

function label(host: string, suffix: string, pattern: RegExp): string | null {
  const name = host.toLowerCase().split(':')[0] ?? '';
  if (!name.endsWith(suffix)) return null;
  const key = name.slice(0, -suffix.length);
  return pattern.test(key) ? key : null;
}

const SITE_KEY = /^[a-z0-9]{8,40}$/;
const PREVIEW_TOKEN = /^[a-f0-9]{48}$/;
const MEMBER_PATH = /^\/_ps\/member\/([a-f0-9]{48})(\/.*)?$/;
const ONE_PAGE = "(v.files->'_site.json'->>'body')::jsonb->>'only' IS NOT NULL";

export function liveHostReader(options: { reader: Pool; sitesDomain: string; previewDomain: string; editorDomain: string; formBase: string; now: () => number }): (host: string) => Promise<boolean> {
  const siteSuffix = `.${options.sitesDomain}`;
  const previewSuffix = `.${options.previewDomain}`;
  const editorSuffix = `.${options.editorDomain}`;
  const formsHost = new URL(options.formBase).hostname.toLowerCase();
  const found = async (sql: string, values: unknown[]) => (await options.reader.query(sql, values)).rows.length > 0;
  return async (host) => {
    const name = (host.split(':')[0] ?? '').toLowerCase();
    if (name === '') return false;
    if (name === formsHost || name === options.sitesDomain.toLowerCase()) return true;
    const site = label(name, siteSuffix, SITE_KEY);
    if (site !== null)
      return found(
        `SELECT 1 FROM sites_projects p WHERE p.site_key = $1 AND p.deleted_at IS NULL AND p.purged_at IS NULL AND tenancy.sub_account_live(p.account_id, p.sub_account_id)
           AND (p.live IS NOT NULL OR EXISTS (SELECT 1 FROM sites_previews v WHERE v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id AND v.expires_at > $2 AND ${ONE_PAGE}))`,
        [site, new Date(options.now())],
      );
    const preview = label(name, previewSuffix, PREVIEW_TOKEN);
    if (preview !== null) return found('SELECT 1 FROM sites_previews WHERE token_hash = $1 AND expires_at > $2 AND tenancy.sub_account_live(account_id, sub_account_id)', [hashToken(preview), new Date(options.now())]);
    const editor = label(name, editorSuffix, SITE_KEY);
    if (editor !== null) return found('SELECT 1 FROM sites_projects WHERE site_key = $1 AND deleted_at IS NULL AND purged_at IS NULL AND tenancy.sub_account_live(account_id, sub_account_id)', [editor]);
    const root = name.startsWith('www.') ? name.slice(4) : null;
    return found(`SELECT 1 FROM sites_domains WHERE status = 'verified' AND purpose = 'site' AND (host = $1 OR (root_mode = 'redirect-to-www' AND host = $2)) AND tenancy.sub_account_live(account_id, sub_account_id)`, [name, root]);
  };
}

export function sitesHosts(options: {
  turnstile?: boolean;
  reader: Pool;
  sitesDomain: string;
  previewDomain: string;
  editorDomain: string;
  formBase: string;
  routing: Routing;
  now: () => number;
  previewKey?: Buffer;
  catalogue?: (place: { subAccountId: string; accountId: string; projectId: string }) => Promise<StoreProduct[]>;
  storeReviews?: (place: { subAccountId: string; accountId: string; projectId: string }, productId: string, order: ReviewOrder, after: string | undefined) => Promise<StoreReviews | null>;
  reviewPhoto?: (place: { subAccountId: string; accountId: string; projectId: string }, productId: string, reviewId: string) => Promise<{ contentBase64: string } | null>;
  reviews?: { matches(pathname: string): boolean; fetch(request: Request): Promise<Response> };
}): SitesHosts {
  const siteSuffix = `.${options.sitesDomain}`;
  const previewSuffix = `.${options.previewDomain}`;
  const siteKey = (host: string) => label(host, siteSuffix, SITE_KEY);
  const previewKey = (host: string) => label(host, previewSuffix, PREVIEW_TOKEN);
  const scriptsHost = (host: string) => (host.toLowerCase().split(':')[0] ?? '') === options.sitesDomain.toLowerCase();
  const scheme = new URL(options.formBase).protocol === 'http:' ? 'http' : 'https';
  const local = options.sitesDomain === 'localhost' || options.sitesDomain.endsWith('.localhost');
  const shared = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' };
  const embedded = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (options.reviews?.matches(url.pathname)) return options.reviews.fetch(request);
    const name = (EMBEDDED as Readonly<Record<string, Embedded | undefined>>)[url.pathname];
    if (name !== undefined) return new Response(await embedScript(name), { headers: { ...shared, 'content-type': 'text/javascript; charset=utf-8' } });
    if (url.pathname === '/_ps/api') {
      const found = await apiFor(options.reader, scheme, url.searchParams.get('key') ?? '');
      if (found === null) return plain(404, 'This key names nothing here.', { 'access-control-allow-origin': '*' });
      return new Response(JSON.stringify(found), { headers: { ...shared, ...(found.design ? { 'cache-control': 'no-cache' } : {}), 'content-type': 'application/json; charset=utf-8' } });
    }
    if (url.pathname === '/_ps/chat-preview') {
      return new Response(CHAT_PREVIEW_PAGE, {
        headers: {
          ...shared,
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src https: http: data:; font-src https: data:; frame-ancestors *; base-uri 'none'; form-action 'none'",
        },
      });
    }
    if (url.pathname === '/_ps/chat-test') {
      const key = url.searchParams.get('key') ?? '';
      const found = /^[A-Za-z0-9_-]{1,100}$/.test(key) ? await apiFor(options.reader, scheme, key) : null;
      if (found === null || !found.design) return plain(404, 'This key names no chat widget.');
      return new Response(chatTestPage(key), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex', 'referrer-policy': 'strict-origin' } });
    }
    return plain(404, 'Not found.');
  };
  const withBlog = async (row: LiveRow, url: URL): Promise<Found> => {
    const found: Found = { files: row.files, meta: metaOf(row.files), splits: await servedSplits(options.reader, row) };
    if (row.type === 'store') {
      const place = { subAccountId: row.sub_account_id, accountId: row.account_id, projectId: row.id };
      const products = options.catalogue ? await options.catalogue(place) : [];
      const pictured = REVIEW_PHOTO_PATH.exec(url.pathname);
      const productId = PRODUCT_PATH.exec(url.pathname)?.[1];
      const sold = (id: string | undefined) => id !== undefined && products.some((p) => p.id === id && p.reviews !== null && p.reviews !== undefined);
      if (pictured && sold(pictured[1]) && options.reviewPhoto) return { ...found, store: { products, photo: await options.reviewPhoto(place, pictured[1] ?? '', pictured[2] ?? '') } };
      if (productId !== undefined && sold(productId) && options.storeReviews) {
        const asked = reviewQuery(url.searchParams);
        return { ...found, store: { products, reviews: await options.storeReviews(place, productId, asked.order, asked.after) } };
      }
      return { ...found, store: { products } };
    }
    if (row.type === 'webinar') return { ...found, webinar: await servedWebinar(options.reader, row, scheme, options.now()) };
    if (row.type !== 'blog') return found;
    const place: BlogPlace = { subAccountId: row.sub_account_id, accountId: row.account_id, projectId: row.id, name: row.name, feed: row.settings['feed'] !== false };
    return { ...found, blog: { place, posts: await livePosts(options.reader, place, options.now()) } };
  };
  const metaOf = (files: Record<string, BuiltFile>): SiteMeta => {
    try {
      return JSON.parse(files['_site.json']?.body ?? '') as SiteMeta;
    } catch {
      return { pages: [], redirects: [] };
    }
  };
  const memberPage = async (request: Request, key: string, token: string, rest: string): Promise<Response> => {
    const gone = () => plain(404, 'This page link has expired or does not exist.', { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'private, no-store' });
    const { rows } = await options.reader.query<{ files: Record<string, BuiltFile>; account_id: string; sub_account_id: string }>(
      `SELECT v.files, v.account_id::text, v.sub_account_id::text FROM sites_previews v
         JOIN sites_projects p ON p.sub_account_id = v.sub_account_id AND p.account_id = v.account_id AND p.id = v.project_id
        WHERE v.token_hash = $1 AND v.expires_at > $2 AND p.site_key = $3 AND p.deleted_at IS NULL AND p.purged_at IS NULL AND ${ONE_PAGE} AND tenancy.sub_account_live(v.account_id, v.sub_account_id)`,
      [hashToken(token), new Date(options.now()), key],
    );
    const found = rows[0];
    if (!found) return gone();
    const hosts = await portalHostsOf(options.reader, found.account_id, found.sub_account_id);
    const ancestors = local ? [...hosts.flatMap((host) => [`https://${host}`, `http://${host}`]), 'http://127.0.0.1:*', 'http://localhost:*'] : hosts.map((host) => `${scheme}://${host}`);
    const url = new URL(request.url);
    const inner = new Request(new URL(`${rest}${url.search}`, url.origin), { method: request.method, headers: request.headers });
    return answer(inner, { files: found.files, meta: metaOf(found.files) }, { preview: false, member: { prefix: `/_ps/member/${token}`, ancestors } });
  };
  return {
    editors: editorHost({ reader: options.reader, editorDomain: options.editorDomain, previewDomain: options.previewDomain, formBase: options.formBase }),
    forms: formHost({ turnstile: !!options.turnstile, reader: options.reader, formBase: options.formBase, now: options.now, ...(options.previewKey ? { previewKey: options.previewKey } : {}) }),
    domains: {
      matches: (host) => options.routing.has(host),
      async fetch(request) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed.');
        const url = new URL(request.url);
        const host = (url.host.split(':')[0] ?? '').toLowerCase();
        const { rows } = await options.reader.query<{ host: string; root_mode: string | null } & Omit<LiveRow, 'files'> & { files: Record<string, BuiltFile> | null }>(
          `SELECT d.host, d.root_mode, b.files, p.live->>'buildId' AS build_id, p.sub_account_id::text, p.account_id::text, p.id::text, p.type, p.name, p.settings, ${PRIMARY_HOST} FROM sites_domains d
           JOIN sites_projects p ON p.sub_account_id = d.sub_account_id AND p.account_id = d.account_id AND p.id = d.project_id
           LEFT JOIN sites_builds b ON b.sub_account_id = p.sub_account_id AND b.account_id = p.account_id AND b.id = (p.live->>'buildId')::uuid AND p.deleted_at IS NULL AND p.purged_at IS NULL
           WHERE d.status = 'verified' AND (d.host = $1 OR (d.root_mode = 'redirect-to-www' AND 'www.' || d.host = $1)) AND tenancy.sub_account_live(d.account_id, d.sub_account_id)`,
          [host],
        );
        const found = rows[0];
        if (!found) return plain(404, 'Not found.');
        if (found.root_mode === 'redirect-to-www' && host === found.host) return new Response(null, { status: 301, headers: { location: `https://www.${found.host}${url.pathname}${url.search}`, 'cache-control': 'no-cache' } });
        if (!found.files) return plain(404, 'Not found.');
        return answer(request, await withBlog({ ...found, files: found.files }, url), { preview: false, primary: found.primary_host });
      },
    },
    sites: {
      matches: (host) => siteKey(host) !== null || scriptsHost(host),
      async fetch(request) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed.');
        if (scriptsHost(new URL(request.url).host)) return embedded(request);
        const key = siteKey(new URL(request.url).host);
        if (key === null) return plain(404, 'Not found.');
        const memberPath = MEMBER_PATH.exec(new URL(request.url).pathname);
        if (memberPath) return memberPage(request, key, memberPath[1] ?? '', memberPath[2] ?? '/');
        const { rows } = await options.reader.query<LiveRow>(
          `SELECT b.files, p.live->>'buildId' AS build_id, p.sub_account_id::text, p.account_id::text, p.id::text, p.type, p.name, p.settings, ${PRIMARY_HOST} FROM sites_projects p
           JOIN sites_builds b ON b.sub_account_id = p.sub_account_id AND b.account_id = p.account_id AND b.id = (p.live->>'buildId')::uuid
           WHERE p.site_key = $1 AND p.deleted_at IS NULL AND p.purged_at IS NULL AND p.live IS NOT NULL AND tenancy.sub_account_live(p.account_id, p.sub_account_id)`,
          [key],
        );
        const found = rows[0];
        if (!found) return plain(404, 'Not found.');
        return answer(request, await withBlog(found, new URL(request.url)), { preview: false, primary: found.primary_host });
      },
    },
    previews: {
      matches: (host) => previewKey(host) !== null,
      async fetch(request) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed.');
        const token = previewKey(new URL(request.url).host);
        if (token === null) return plain(404, 'Not found.', { 'x-robots-tag': 'noindex, nofollow' });
        const { rows } = await options.reader.query<{ files: Record<string, BuiltFile> }>('SELECT files FROM sites_previews WHERE token_hash = $1 AND expires_at > $2 AND tenancy.sub_account_live(account_id, sub_account_id)', [hashToken(token), new Date(options.now())]);
        const files = rows[0]?.files;
        if (!files) return plain(404, 'This preview link has expired or does not exist.', { 'x-robots-tag': 'noindex, nofollow' });
        return answer(request, { files, meta: metaOf(files) }, { preview: true });
      },
    },
  };
}
