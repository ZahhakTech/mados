// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface CdnOptions {
  origin: string;
  keyName: string;
  key: string;
}

export interface SignedPrefix {
  query: string;
  expiresAt: Date;
}

const b64url = (bytes: Buffer): string => bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

function signature(key: string, policy: string): string {
  const raw = Buffer.from(key.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return b64url(createHmac('sha1', raw).update(policy).digest());
}

export interface CdnSigner {
  readonly origin: string;
  readonly host: string;
  url(path: string): string;
  sign(path: string, expiresAt: Date): SignedPrefix;
  verify(url: URL, now: number): boolean;
}

export function cdnSigner(options: CdnOptions): CdnSigner {
  const origin = options.origin.replace(/\/+$/, '');
  const url = (path: string) => `${origin}/${path.replace(/^\/+/, '')}`;
  return {
    origin,
    host: new URL(origin).host,
    url,
    sign(path, expiresAt) {
      const prefix = url(path);
      const expires = Math.floor(expiresAt.getTime() / 1000);
      const policy = `URLPrefix=${b64url(Buffer.from(prefix))}&Expires=${expires}&KeyName=${encodeURIComponent(options.keyName)}`;
      return { query: `${policy}&Signature=${signature(options.key, policy)}`, expiresAt: new Date(expires * 1000) };
    },
    verify(request, now) {
      const params = request.searchParams;
      const encoded = params.get('URLPrefix');
      const expires = Number(params.get('Expires'));
      const keyName = params.get('KeyName');
      const given = params.get('Signature');
      if (encoded === null || keyName === null || given === null || !Number.isFinite(expires)) return false;
      if (keyName !== options.keyName || expires * 1000 <= now) return false;
      const policy = `URLPrefix=${encoded}&Expires=${expires}&KeyName=${encodeURIComponent(keyName)}`;
      const wanted = Buffer.from(signature(options.key, policy));
      const got = Buffer.from(given);
      if (wanted.length !== got.length || !timingSafeEqual(wanted, got)) return false;
      const prefix = Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      const address = `${request.origin}${request.pathname}`;
      return prefix.endsWith('/') && address.startsWith(prefix) && !request.pathname.split('/').includes('..');
    },
  };
}
