// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, findRecords, holdRecords, invalid, lockRecords, notFound, principalRef, seenIds, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { bigWholeNumber, wholeNumber, type ToolContext } from '@mados/tools';
import { BoundedOffsetInstant, isTimeZone } from '@mados/shared/local-time';
import * as z from 'zod';

export { Id };

export const Instant = BoundedOffsetInstant;
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: bigWholeNumber({ min: 0 }), currency: Currency });
export const TimeZone = z.string().max(64).refine(isTimeZone, 'a named IANA time zone, such as Europe/Paris');
export const Recurring = z.object({ interval: z.enum(['day', 'week', 'month', 'year']), every: wholeNumber({ min: 1, max: 36 }).default(1) });

export const MEMBER = ['member'] as const;

export function actor(context: ToolContext): { kind: string; id: string; onBehalfOf?: string } {
  const ref = principalRef(context.tenant);
  const behalf = (context.tenant.principal as { onBehalfOf?: unknown }).onBehalfOf;
  return typeof behalf === 'string' ? { ...ref, onBehalfOf: behalf } : ref;
}

export function instantOf(value: string | null | undefined, path: string): Date | null {
  if (value === undefined || value === null) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw invalid(path, `${value} is not a date and time.`);
  return at;
}

export function nameOf(value: string, path = 'name'): string {
  const name = value.trim();
  if (name === '') throw invalid(path, 'The name needs text; it cannot be empty or only spaces.');
  return name;
}

export const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

export async function visibleContacts(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const found = await findRecords(db, place, unique(ids));
  const live = [...found.values()].filter((r) => r.kind === 'contact' && r.deletedAt === null);
  if (context.tenant.principal.kind === 'member') return new Set(live.map((r) => r.id));
  return seenIds(context, place, live);
}

export async function heldContacts(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  await holdRecords(db, place, unique(ids));
  return requireContacts(context, db, place, ids);
}

export async function lockedContacts(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  await lockRecords(db, place, unique(ids));
  return requireContacts(context, db, place, ids);
}

export async function requireContacts(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  const wanted = unique(ids);
  const seen = await visibleContacts(context, db, place, wanted);
  for (const id of wanted) if (!seen.has(id)) throw notFound();
  return wanted;
}
