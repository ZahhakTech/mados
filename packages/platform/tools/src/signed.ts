// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, timingSafeEqual } from 'node:crypto';

const b64 = (data: Buffer | string): string => Buffer.from(data).toString('base64url');
const mac = (key: string | Buffer, body: string): Buffer => createHmac('sha256', key).update(body).digest();

export function signClaims(key: string | Buffer, claims: unknown): string {
  const body = b64(JSON.stringify(claims));
  return `${body}.${b64(mac(key, body))}`;
}

export function readClaims(key: string | Buffer, token: string): { claims: unknown } | null {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;
  const given = Buffer.from(signature, 'base64url');
  const wanted = mac(key, body);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted) || b64(given) !== signature) return null;
  try {
    return { claims: JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown };
  } catch {
    return null;
  }
}

export function claimsPart(token: string): string {
  return token.split('.')[0] ?? '';
}
