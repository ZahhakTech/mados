// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import path from 'node:path';
import type { CdnSigner } from './cdn.ts';
import type { VideoStore } from './storage.ts';

const TYPES: Readonly<Record<string, string>> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.vtt': 'text/vtt',
};

export interface MediaServer {
  readonly host: string;
  fetch(request: Request): Promise<Response>;
}

export function mediaServer(options: { store: VideoStore; signer: CdnSigner; now?: () => number }): MediaServer {
  const now = options.now ?? Date.now;
  return {
    host: options.signer.host,
    async fetch(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
      const url = new URL(request.url);
      if (!options.signer.verify(url, now())) return new Response('Forbidden', { status: 403 });
      const key = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      if (key.split('/').includes('..')) return new Response('Forbidden', { status: 403 });
      const body = await options.store.get(key);
      if (body === null) return new Response('Not found', { status: 404 });
      return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), {
        status: 200,
        headers: {
          'content-type': TYPES[path.extname(key)] ?? 'application/octet-stream',
          'cache-control': 'private, max-age=60',
          'x-content-type-options': 'nosniff',
          'access-control-allow-origin': '*',
        },
      });
    },
  };
}
