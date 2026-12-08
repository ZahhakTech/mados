// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { LivePublisher, Publication } from './notices.ts';

export interface CentrifugoApi {
  url: string;
  key: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

interface Reply {
  error?: { code: number; message: string };
}

const PER_REQUEST = 500;

export function centrifugoPublisher(api: CentrifugoApi): LivePublisher {
  const send = api.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const endpoint = `${api.url.replace(/\/+$/, '')}/api/batch`;
  return {
    async publish(publications: readonly Publication[], signal?: AbortSignal) {
      for (let at = 0; at < publications.length; at += PER_REQUEST) {
        const chunk = publications.slice(at, at + PER_REQUEST);
        const response = await send(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': api.key },
          body: JSON.stringify({ commands: chunk.map((p) => ({ publish: { channel: p.feed, data: p.notice, idempotency_key: p.key } })), parallel: true }),
          signal: signal === undefined ? AbortSignal.timeout(api.timeoutMs ?? 5_000) : AbortSignal.any([signal, AbortSignal.timeout(api.timeoutMs ?? 5_000)]),
        });
        if (!response.ok) throw new Error(`Centrifugo's API answered ${response.status}`);
        const body = (await response.json()) as { error?: Reply['error']; replies?: Reply[] };
        if (body.error) throw new Error(`Centrifugo refused the batch: ${body.error.code} ${body.error.message}`);
        const replies = body.replies ?? [];
        if (replies.length !== chunk.length) throw new Error(`Centrifugo answered ${replies.length} of ${chunk.length} publications`);
        const failed = replies.findIndex((reply) => reply.error);
        const error = replies[failed]?.error;
        if (error) throw new Error(`Centrifugo refused the publication on ${chunk[failed]?.feed ?? '?'}: ${error.code} ${error.message}`);
      }
    },
  };
}

export interface LiveConfig {
  api: CentrifugoApi;
  tokenSecret: string;
  url: string | null;
}

export function liveFromEnv(env: NodeJS.ProcessEnv): LiveConfig | null {
  const url = env['LIVE_API_URL'];
  const key = env['LIVE_API_KEY'];
  const tokenSecret = env['LIVE_TOKEN_SECRET'];
  if (!url || !key || !tokenSecret) return null;
  return { api: { url, key }, tokenSecret, url: env['LIVE_PUBLIC_URL'] || null };
}
