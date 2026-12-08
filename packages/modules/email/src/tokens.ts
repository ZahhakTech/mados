// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readClaims, signClaims } from '@mados/tools';

export const LINK_TOKEN_KIND = 'email.link';

export type TokenPurpose = 'unsubscribe' | 'preferences' | 'confirm';

export interface LinkClaims {
  purpose: TokenPurpose;
  accountId: string;
  subAccountId: string;
  address: string;
  emailId: string | null;
  at: number;
}

export const CONFIRM_TTL_MS = 7 * 86_400_000;

export function linkExpiry(claims: Pick<LinkClaims, 'purpose' | 'at'>): number | null {
  return claims.purpose === 'confirm' ? claims.at + CONFIRM_TTL_MS : null;
}

export function signLink(key: string, claims: LinkClaims): string {
  return signClaims(key, [claims.purpose, claims.accountId, claims.subAccountId, claims.address, claims.emailId, claims.at]);
}

export function readLink(key: string, token: string): LinkClaims | null {
  const parts = readClaims(key, token)?.claims;
  if (!Array.isArray(parts) || parts.length !== 6) return null;
  const [purpose, accountId, subAccountId, address, emailId, at] = parts as unknown[];
  if (purpose !== 'unsubscribe' && purpose !== 'preferences' && purpose !== 'confirm') return null;
  if (typeof accountId !== 'string' || typeof subAccountId !== 'string' || typeof address !== 'string' || typeof at !== 'number') return null;
  if (emailId !== null && typeof emailId !== 'string') return null;
  return { purpose, accountId, subAccountId, address, emailId, at };
}

export function linkUrl(origin: string, path: 'unsubscribe' | 'preferences' | 'confirm', token: string): string {
  return `${origin.replace(/\/$/, '')}/email/${path}?token=${encodeURIComponent(token)}`;
}
