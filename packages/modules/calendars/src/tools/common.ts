// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, notFound, type Place } from '@mados/record-core';
import { ToolError, type ToolContext, type ToolDefinition } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { CalendarData } from '../calendar.ts';
import type { AddOnOut, Money } from '../schemas.ts';
import { KINDS, findBySlug, findObject, type Obj } from '../store.ts';
import { localOf, resolveLocal } from '../time.ts';

export const isVisitor = (context: ToolContext): boolean => context.tenant.principal.kind === 'visitor';

export function visitorAnswer<T>(context: ToolContext, answer: T): T {
  if (!isVisitor(context) || (context.via?.length ?? 0) > 0 || answer === null || typeof answer !== 'object') return answer;
  const out: Record<string, unknown> = { ...answer, contactId: null };
  const visit = out['visit'];
  if (Array.isArray(visit)) out['visit'] = visit.map((b: unknown) => (b !== null && typeof b === 'object' ? { ...b, contactId: null } : b));
  return out as T;
}

export function toVisitor<I extends z.ZodObject, O extends z.ZodObject>(tool: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return { ...tool, handler: async (input, context) => visitorAnswer(context, await tool.handler(input, context)) };
}

export const selfService = (context: ToolContext): boolean => context.tenant.principal.kind === 'visitor' || context.tenant.principal.kind === 'member';

export interface StartInput {
  start?: string | undefined;
  local?: { date: string; time: string; offset?: string | undefined } | undefined;
  timeZone?: string | undefined;
}

export function startOf(input: StartInput, zone: string): { at: number; path: 'start' | 'local' } {
  if (input.start !== undefined) return { at: Date.parse(input.start), path: 'start' };
  if (input.local !== undefined) {
    const resolved = resolveLocal(input.local.date, input.local.time, zone, input.local.offset);
    if (!resolved.exists) {
      throw invalid('local.time', `${input.local.time} does not exist on ${input.local.date} in ${zone}: the clocks change then. Pick another time.`);
    }
    if (input.local.offset !== undefined && localOf(resolved.at, zone).offset !== input.local.offset) {
      throw invalid('local.offset', `${input.local.time} on ${input.local.date} in ${zone} is never at UTC${input.local.offset}.`);
    }
    return { at: resolved.at, path: 'local' };
  }
  throw invalid('start', 'Give the start, as an instant or as a local date and time.');
}

export interface LinkData {
  calendarId: string;
  contactId: string | null;
  expiresAt: string | null;
  usedAt: string | null;
}

export function linkProblem(link: Obj<LinkData>, now: number): string | null {
  if (link.deletedAt !== null) return 'This link no longer works.';
  if (link.data.usedAt !== null) return 'This link was used and no longer works.';
  if (link.data.expiresAt !== null && Date.parse(link.data.expiresAt) <= now) return 'This link expired and no longer works.';
  return null;
}

export async function findLink(db: ClientBase, place: Place, token: string): Promise<Obj<LinkData> | null> {
  const found = await findBySlug<LinkData>(db, place, token);
  return found && found.kind === KINDS.link ? found : null;
}

export interface MenuData {
  categories: { name: string; services: { calendarId: string; price: Money; addOns: AddOnOut[] }[] }[];
}

export async function menuOf(db: ClientBase, place: Place): Promise<Obj<MenuData> | null> {
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL LIMIT 1`, [
    place.subAccountId,
    place.accountId,
    KINDS.menu,
  ]);
  const id = rows[0]?.id;
  return id ? findObject<MenuData>(db, place, KINDS.menu, id) : null;
}

export function addOnsOf(cal: CalendarData, calendarId: string, menu: Obj<MenuData> | null): AddOnOut[] {
  const fromMenu = menu?.data.categories.flatMap((c) => c.services).find((s) => s.calendarId === calendarId)?.addOns ?? [];
  return [...(cal.rental?.addOns ?? []), ...fromMenu];
}

export function pickAddOns(available: readonly AddOnOut[], ids: readonly string[], path: string): AddOnOut[] {
  return ids.map((id, i) => {
    const found = available.find((a) => a.id === id);
    if (!found) throw invalid(`${path}.${i}`, 'No such add-on on this Calendar.');
    return found;
  });
}

export function passOn(error: { code: string; message: string }): ToolError {
  return new ToolError(error as ConstructorParameters<typeof ToolError>[0]);
}

export { notFound };
