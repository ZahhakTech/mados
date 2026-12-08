// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { embedScript } from './embed.ts';

export const REVIEW_WIDGET_TOKEN = 'marketing.review-widget';
const TOKEN = /^[A-Za-z0-9_-]{22,128}$/;
const KEEP_MS = 5_000;
const KEPT_MAX = 2_000;

export type ReviewWidgetReader = (place: { subAccountId: string; accountId: string }, token: string) => Promise<unknown>;

const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src https: http:; frame-ancestors *; base-uri 'none'; form-action 'none'";
const PREVIEW_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; media-src https: http:; frame-ancestors *; base-uri 'none'; form-action 'none'";

const framePage = (src: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Reviews</title><style>html,body{margin:0;background:transparent}</style></head><body><script src="${src}" data-review-frame="1"></script></body></html>`;

const PREVIEW_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Review widget preview</title><style>html,body{margin:0;background:transparent}body{min-height:100vh}</style></head><body><script src="reviews.js" data-preview="1"></script></body></html>';

const html = (body: string, csp: string) =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'content-security-policy': csp } });

const plain = (status: number, text: string) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' } });

export const REVIEW_PATHS = ['/_ps/reviews.js', '/_ps/reviews', '/_ps/review-preview', '/_ps/review-widget/*', '/review-widget/*'] as const;

export function reviewEmbed(options: { reader: Pool; shown?: ReviewWidgetReader; now?: () => number }): { matches(pathname: string): boolean; fetch(request: Request): Promise<Response> } {
  const now = options.now ?? (() => performance.now());
  const kept = new Map<string, { at: number; body: string }>();

  async function placeOf(token: string): Promise<{ subAccountId: string; accountId: string } | null> {
    const { rows } = await options.reader.query<{ sub_account_id: string; account_id: string }>(
      `SELECT sub_account_id::text, account_id::text FROM tenancy.public_tokens
        WHERE kind = $1 AND token_sha256 = $2 AND (expires_at IS NULL OR expires_at > now()) AND tenancy.sub_account_live(account_id, sub_account_id)`,
      [REVIEW_WIDGET_TOKEN, createHash('sha256').update(token, 'utf8').digest('hex')],
    );
    const found = rows[0];
    return found ? { subAccountId: found.sub_account_id, accountId: found.account_id } : null;
  }

  async function shownJson(token: string): Promise<string | null> {
    const at = now();
    const hit = kept.get(token);
    if (hit && at - hit.at < KEEP_MS) return hit.body;
    const place = options.shown ? await placeOf(token) : null;
    const data = place && options.shown ? await options.shown(place, token) : null;
    if (data === null || data === undefined) {
      kept.delete(token);
      return null;
    }
    const body = JSON.stringify(data);
    if (kept.size >= KEPT_MAX) kept.clear();
    kept.set(token, { at, body });
    return body;
  }

  const matches = (pathname: string) => pathname === '/_ps/reviews.js' || pathname === '/_ps/reviews' || pathname === '/_ps/review-preview' || pathname.startsWith('/_ps/review-widget/') || pathname.startsWith('/review-widget/');

  return {
    matches,
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed.');
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === '/_ps/reviews.js') {
        return new Response(await embedScript('reviews'), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' } });
      }
      if (path === '/_ps/reviews') {
        const token = url.searchParams.get('widget') ?? '';
        if (!TOKEN.test(token)) return plain(404, 'No such review widget.');
        const body = await shownJson(token);
        if (body === null) return plain(404, 'No such review widget.');
        return new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=5', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' } });
      }
      if (path === '/_ps/review-preview') return html(PREVIEW_PAGE, PREVIEW_CSP);
      if (path.startsWith('/_ps/review-widget/')) return html(framePage('../reviews.js'), PAGE_CSP);
      if (path.startsWith('/review-widget/')) return html(framePage('../_ps/reviews.js'), PAGE_CSP);
      return plain(404, 'Not found.');
    },
  };
}
