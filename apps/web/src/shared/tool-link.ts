// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface ToolLink {
  tool: string;
  input: Record<string, unknown>;
  subAccountId: string | null;
  expiresAt: number;
}

export function peekToolLink(token: string): ToolLink | null {
  try {
    const body = (token.split('.')[0] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))));
    if (typeof claims !== 'object' || claims === null) return null;
    const { t, i, s, x } = claims as { t?: unknown; i?: unknown; s?: unknown; x?: unknown };
    if (typeof t !== 'string' || typeof i !== 'object' || i === null || Array.isArray(i) || (s !== null && typeof s !== 'string') || typeof x !== 'number') return null;
    return { tool: t, input: i as Record<string, unknown>, subAccountId: s, expiresAt: x };
  } catch {
    return null;
  }
}
