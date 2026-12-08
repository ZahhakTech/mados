// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, timingSafeEqual } from 'node:crypto';
import { safeUrl } from '@mados/shared';
import { ToolError, defineTool, type PrincipalKind, type ToolDefinition } from '@mados/tools';
import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const Id = z.uuid();
export const Instant = BoundedOffsetInstant;
export const Scope = z.string().regex(/^[a-z][a-z0-9-]{0,62}\.[a-z-]+$/);
export const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

export const PEOPLE: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine'];

export const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'The marketplace and its reviews are not a Sub-account\'s setup.' } as const;

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy';

export function marketTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible'
      ? { tool: 'activity-log.undo' }
      : definition.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : { none: 'A new decision replaces it.' });
  return defineTool({
    scope: 'either',
    caps: {},
    spends: false,
    principals: PEOPLE,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: NOT_COPIED,
    ...definition,
    undo,
  });
}

export function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export function forbidden(message: string): ToolError {
  return new ToolError({ code: 'forbidden', message });
}

export function notFound(): ToolError {
  return new ToolError({ code: 'not_found', message: 'Not found.' });
}

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export function sameHash(kept: string | null, given: string): boolean {
  if (kept === null || !/^[0-9a-f]{64}$/.test(kept) || !/^[0-9a-f]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(kept, 'hex'), Buffer.from(given, 'hex'));
}

export function httpsUrl(value: string, path: string): string {
  const url = safeUrl(value, ['https']);
  if (url === null) throw invalid(path, `${value} is not an https address.`);
  return url;
}

export const PriceInput = z.object({ kind: z.enum(['free', 'paid']) });
export const Price = z.object({ kind: z.literal('free') });

export const SupportContact = z.object({ email: z.email().optional(), url: z.string().max(2048).optional() });

export const ContentInput = {
  name: z.string().trim().min(1).max(100).optional(),
  tagline: z.string().trim().max(160).optional(),
  description: z.string().trim().min(1).max(10_000),
  screenshots: z.array(z.string().max(2048)).max(10).optional(),
  price: PriceInput.optional(),
  supportContact: SupportContact,
  scopes: z.array(Scope).min(1).optional(),
};

export interface Version {
  n: number;
  name: string;
  tagline: string | null;
  description: string;
  screenshots: string[];
  price: { kind: 'free' };
  supportContact: { email: string | null; url: string | null };
  scopes: string[];
  submittedAt: string;
}

export const VersionOut = z.object({
  n: z.number().int(),
  name: z.string(),
  tagline: z.string().nullable(),
  description: z.string(),
  screenshots: z.array(z.string()),
  price: Price,
  supportContact: z.object({ email: z.string().nullable(), url: z.string().nullable() }),
  scopes: z.array(Scope),
  submittedAt: Instant,
});

export const ListingStatus = z.enum(['in-review', 'rejected', 'listed', 'unlisted']);
export type ListingStatus = z.output<typeof ListingStatus>;

export const ListingOut = z.object({
  developerAppId: Id,
  status: ListingStatus,
  live: VersionOut.nullable(),
  pending: VersionOut.nullable(),
  pendingState: z.enum(['in-review', 'rejected']).nullable(),
  reviewNote: z.string().nullable(),
  withdrawn: z.boolean(),
  takenDown: z.boolean(),
  hasPrivateLink: z.boolean(),
});

export const ScopeOut = z.object({ scope: Scope, sensitive: z.boolean() });
export const scopesOut = (scopes: readonly string[]) => scopes.map((scope) => ({ scope, sensitive: scope.startsWith('sensitive.') }));
