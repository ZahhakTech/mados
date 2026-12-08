// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { rolldown } from 'rolldown';
import { CHAT_TYPES, designOf, type ChatDesign, type ChatType } from './chat-design.ts';
import { TRACKING_PREFIX } from './visitors/site.ts';

export const EMBEDDED = { '/_ps/chat.js': 'chat', '/_ps/track.js': 'track', '/_ps/consent.js': 'consent', '/_ps/reviews.js': 'reviews' } as const;
export type Embedded = (typeof EMBEDDED)[keyof typeof EMBEDDED];

const built = new Map<Embedded, Promise<string>>();

export function embedScript(name: Embedded): Promise<string> {
  let script = built.get(name);
  if (script === undefined) {
    script = (async () => {
      const bundle = await rolldown({ input: fileURLToPath(new URL(`../embed/${name}.ts`, import.meta.url)), platform: 'browser', logLevel: 'silent' });
      try {
        const out = await bundle.generate({ format: 'iife', minify: true, codeSplitting: false });
        const chunk = out.output[0];
        return chunk.type === 'chunk' ? chunk.code : '';
      } finally {
        await bundle.close();
      }
    })();
    script.catch(() => built.delete(name));
    built.set(name, script);
  }
  return script;
}

export interface ChatFacts {
  type: ChatType;
  links: { whatsapp: string | null; facebook: string | null; instagram: string | null };
  brand: string;
}

const linkOf = (links: unknown, name: string): string | null => {
  const value = links !== null && typeof links === 'object' ? (links as Record<string, unknown>)[name] : null;
  return typeof value === 'string' && /^https:\/\/(wa\.me|m\.me|ig\.me)\//.test(value) ? value : null;
};

export async function apiFor(reader: Pool, scheme: string, key: string, host?: string): Promise<{ api: string; design?: ChatDesign; chat?: ChatFacts } | null> {
  if (key === '' || key.length > 200) return null;
  const widget = !key.startsWith(TRACKING_PREFIX) && !/^[a-z0-9]{8,40}$/.test(key);
  const owner = key.startsWith(TRACKING_PREFIX)
    ? 'SELECT sub_account_id, account_id, NULL::jsonb AS design, NULL::jsonb AS facts FROM sites_tracking WHERE install_key = $1 AND deleted_at IS NULL'
    : !widget
      ? 'SELECT sub_account_id, account_id, NULL::jsonb AS design, NULL::jsonb AS facts FROM sites_projects WHERE site_key = $1 AND live IS NOT NULL AND deleted_at IS NULL AND purged_at IS NULL'
      : "SELECT sub_account_id, account_id, state->'design' AS design, jsonb_build_object('type', state->'type', 'links', state->'links') AS facts FROM sites_chat_widgets WHERE widget_key = $1";
  const { rows } = await reader.query<{ host: string; design: unknown; facts: { type?: unknown; links?: unknown } | null; brand: string }>(
    `SELECT h.host, o.design, o.facts, b.name AS brand FROM (${owner}) o
       JOIN public.sub_accounts s ON s.id = o.sub_account_id AND s.account_id = o.account_id AND s.deleted_at IS NULL
       JOIN public.brands b ON b.account_id = s.account_id AND b.id = s.brand_id
       JOIN identity.hosts h ON h.account_id = s.account_id AND h.brand_id = s.brand_id AND h.kind = 'app' AND h.removed_at IS NULL
      WHERE tenancy.sub_account_live(o.account_id, o.sub_account_id)
      ORDER BY h.host = $2 DESC, h.created_at, h.host LIMIT 1`,
    [key, host ?? ''],
  );
  const found = rows[0];
  if (found === undefined) return null;
  if (!widget) return { api: `${scheme}://${found.host}` };
  const type = found.facts?.type;
  const links = found.facts?.links;
  return {
    api: `${scheme}://${found.host}`,
    design: designOf(found.design),
    chat: {
      type: typeof type === 'string' && (CHAT_TYPES as readonly string[]).includes(type) ? (type as ChatType) : 'live',
      links: { whatsapp: linkOf(links, 'whatsapp'), facebook: linkOf(links, 'facebook'), instagram: linkOf(links, 'instagram') },
      brand: found.brand,
    },
  };
}

export const CHAT_PREVIEW_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chat preview</title>
<style>html,body{height:100%}body{margin:0;font-family:system-ui,sans-serif;background:#fff;color:#98a2b3}main{max-width:960px;margin:0 auto;padding:24px}nav,section,div.row>div{background:#f2f4f7;border-radius:8px}nav{height:40px;margin-bottom:28px}section{height:180px;margin-bottom:24px}div.row{display:flex;gap:16px;margin-bottom:24px}div.row>div{flex:1;height:120px}#inline{display:flex;justify-content:center}</style>
</head><body><main><nav aria-hidden="true"></nav><section aria-hidden="true"></section><div class="row" aria-hidden="true"><div></div><div></div><div></div></div><div id="inline" data-chat-widget="preview"></div></main><script src="/_ps/chat.js" data-preview="1"></script></body></html>`;

export const chatTestPage = (key: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Chat widget test page</title>
<style>html,body{height:100%}body{margin:0;font-family:system-ui,sans-serif;background:#fff;color:#475467}main{max-width:720px;margin:0 auto;padding:48px 24px}h1{font-size:20px;color:#101828;margin:0 0 8px}p{font-size:14px;line-height:20px;margin:0 0 24px}</style>
</head><body><main><h1>Chat widget test page</h1><p>This page carries your saved chat widget, as your website will. A message you send here is a real chat: it arrives in Conversations.</p><div data-chat-widget="${key}"></div></main><script async src="/_ps/chat.js" data-widget-key="${key}"></script></body></html>`;

export const TRACK_PATHS = ['/_ps/track.js', '/_ps/api'] as const;

export function trackEmbed(options: { reader: Pool; scheme: string }): { fetch(request: Request): Promise<Response> } {
  const shared = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' };
  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/_ps/track.js') return new Response(await embedScript('track'), { headers: { ...shared, 'content-type': 'text/javascript; charset=utf-8' } });
      if (url.pathname === '/_ps/api') {
        const key = url.searchParams.get('key') ?? '';
        const found = key.startsWith(TRACKING_PREFIX) ? await apiFor(options.reader, options.scheme, key, url.host.toLowerCase()) : null;
        if (found === null) return new Response('This key names nothing here.', { status: 404, headers: { 'access-control-allow-origin': '*', 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' } });
        return new Response(JSON.stringify(found), { headers: { ...shared, 'content-type': 'application/json; charset=utf-8' } });
      }
      return new Response('Not found.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    },
  };
}
