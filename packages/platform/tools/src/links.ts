// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readClaims, signClaims } from './signed.ts';

export const TOOL_LINK_PATH = '/l/';

export interface ToolLink {
  tool: string;
  input: Record<string, unknown>;
  subAccountId: string | null;
  expiresAt: number;
}

export function toolLinkPath(key: string | Buffer, link: ToolLink): string {
  return `${TOOL_LINK_PATH}${signClaims(key, { t: link.tool, i: link.input, s: link.subAccountId, x: link.expiresAt })}`;
}

function claimsOf(key: string | Buffer, token: string): ToolLink | null {
  const read = readClaims(key, token);
  if (!read || typeof read.claims !== 'object' || read.claims === null) return null;
  const c = read.claims as { t?: unknown; i?: unknown; s?: unknown; x?: unknown };
  if (typeof c.t !== 'string' || typeof c.i !== 'object' || c.i === null || Array.isArray(c.i) || (c.s !== null && typeof c.s !== 'string') || typeof c.x !== 'number') return null;
  return { tool: c.t, input: c.i as Record<string, unknown>, subAccountId: c.s, expiresAt: c.x };
}

export function readToolLink(key: string | Buffer, token: string, now: number): ToolLink | null {
  const link = claimsOf(key, token);
  return link === null || link.expiresAt < now ? null : link;
}

export function toolLinkExpired(key: string | Buffer, token: string, now: number): boolean {
  const link = claimsOf(key, token);
  return link !== null && link.expiresAt < now;
}
