// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { blockedHosts } from './tools/surfaces.ts';

export interface PublicScript {
  path: string;
  tokenKind: string;
  source(apiOrigin: string, id: string): string;
}

export interface ScriptHostOptions {
  migrator: Pool;
  scripts: readonly PublicScript[];
  scheme?: 'https' | 'http';
}

const SCRIPT_SECONDS = 300;
const MISSING_SECONDS = 60;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const headers = (seconds: number): Record<string, string> => ({
  'content-type': 'application/javascript; charset=utf-8',
  'cache-control': `public, max-age=${seconds}`,
  'x-content-type-options': 'nosniff',
  'access-control-allow-origin': '*',
  'cross-origin-resource-policy': 'cross-origin',
});

export function createScriptHost(options: ScriptHostOptions): Hono {
  const app = new Hono();
  const scheme = options.scheme ?? 'https';
  const missing = () => new Response('/* not found */\n', { status: 404, headers: headers(MISSING_SECONDS) });
  for (const script of options.scripts) {
    app.get(`/${script.path}/:file`, async (c) => {
      const file = c.req.param('file');
      const id = file.endsWith('.js') ? file.slice(0, -'.js'.length).toLowerCase() : '';
      if (!ID.test(id)) return missing();
      const { rows } = await options.migrator.query<{ host: string }>(
        `SELECT h.host FROM tenancy.public_tokens t
           JOIN public.sub_accounts s ON s.id = t.sub_account_id AND s.account_id = t.account_id AND s.deleted_at IS NULL
           JOIN identity.hosts h ON h.account_id = s.account_id AND h.brand_id = s.brand_id AND h.kind = 'app' AND h.removed_at IS NULL
          WHERE t.kind = $1 AND t.token_sha256 = $2
          ORDER BY h.created_at, h.host LIMIT 1`,
        [script.tokenKind, createHash('sha256').update(id, 'utf8').digest('hex')],
      );
      const host = rows[0]?.host;
      if (host === undefined || (await blockedHosts(options.migrator, [host])).size > 0) return missing();
      return new Response(script.source(`${scheme}://${host}`, id), { status: 200, headers: headers(SCRIPT_SECONDS) });
    });
  }
  return app;
}
