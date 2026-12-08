// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import { hashToken } from './tools/render.ts';

const missing = () => new Response('Not found.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

export interface BuilderHosts {
  previews: { host: string; fetch(request: Request): Promise<Response> };
  sites: {
    matches(host: string): boolean;
    fetch(request: Request): Promise<Response>;
    live(host: string): Promise<boolean>;
  };
}

export function builderHosts(options: { reader: Pool; previewOrigin: string; sitesDomain: string; now: () => number }): BuilderHosts {
  const previewHost = new URL(options.previewOrigin).host;
  const suffix = `.${options.sitesDomain}`;
  const siteKey = (host: string) => {
    const name = host.toLowerCase().split(':')[0] ?? '';
    if (!name.endsWith(suffix)) return null;
    const key = name.slice(0, -suffix.length);
    return /^[a-z0-9]{8,40}$/.test(key) ? key : null;
  };
  return {
    previews: {
      host: previewHost,
      async fetch(request) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed.', { status: 405 });
        const url = new URL(request.url);
        if (url.host !== previewHost) return missing();
        const token = /^\/p\/([A-Za-z0-9_-]{43})$/.exec(url.pathname)?.[1];
        if (!token) return missing();
        const { rows } = await options.reader.query<{ content_type: string; body: Buffer }>(
          'SELECT content_type, body FROM builder_previews WHERE token_hash = $1 AND expires_at > $2 AND tenancy.sub_account_live(account_id, sub_account_id)',
          [hashToken(token), new Date(options.now())],
        );
        const found = rows[0];
        if (!found) return missing();
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(found.body), {
          status: 200,
          headers: {
            'content-type': found.content_type,
            'content-security-policy': "sandbox; default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; font-src https: data:",
            'x-robots-tag': 'noindex, nofollow',
            'cache-control': 'private, no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
          },
        });
      },
    },
    sites: {
      matches: (host) => siteKey(host) !== null,
      async live(host) {
        const key = siteKey(host);
        if (key === null) return false;
        const { rows } = await options.reader.query('SELECT 1 FROM builder_projects WHERE site_key = $1 AND deleted_at IS NULL AND live IS NOT NULL AND tenancy.sub_account_live(account_id, sub_account_id)', [key]);
        return rows.length > 0;
      },
      async fetch(request) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed.', { status: 405 });
        const url = new URL(request.url);
        const key = siteKey(url.host);
        if (key === null) return missing();
        const path = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
        const { rows } = await options.reader.query<{ files: Record<string, { contentType: string; body: string }> }>(
          `SELECT b.files FROM builder_projects p
           JOIN builder_builds b ON b.sub_account_id = p.sub_account_id AND b.account_id = p.account_id AND b.id = (p.live->>'buildId')::uuid
           WHERE p.site_key = $1 AND p.deleted_at IS NULL AND p.live IS NOT NULL AND tenancy.sub_account_live(p.account_id, p.sub_account_id)`,
          [key],
        );
        const files = rows[0]?.files;
        const file = files && Object.hasOwn(files, path) ? files[path] : undefined;
        if (!file || typeof file.body !== 'string') return missing();
        return new Response(request.method === 'HEAD' ? null : file.body, {
          status: 200,
          headers: { 'content-type': file.contentType, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' },
        });
      },
    },
  };
}
