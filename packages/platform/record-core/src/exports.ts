// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RoleAction, ToolContext } from '@mados/tools';
import type { FileOwner } from './attachments.ts';
import { mayDo } from './access.ts';
import { hiddenKeys, loadFields } from './fields.ts';
import { actingUser, dbOf, forbidden, type Place } from './util.ts';

export interface ExportHolds {
  fields: Readonly<Record<string, readonly string[] | 'every'>>;
  views?: readonly string[];
}

export interface ExportFound {
  madeBy: { kind: string | null; id: string | null; for: string | null } | null;
  holds: ExportHolds | null;
}

export function holdsJson(holds: ExportHolds): { fields: Record<string, string[] | 'every'>; views: string[] } {
  const fields: Record<string, string[] | 'every'> = {};
  for (const [kind, keys] of Object.entries(holds.fields)) fields[kind] = keys === 'every' ? 'every' : [...new Set(keys)].sort();
  return { fields, views: [...new Set(holds.views ?? [])].sort() };
}

export function readHolds(value: unknown): ExportHolds | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { fields, views } = value as { fields?: unknown; views?: unknown };
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return null;
  const out: Record<string, readonly string[] | 'every'> = {};
  for (const [kind, keys] of Object.entries(fields)) {
    if (keys === 'every') out[kind] = 'every';
    else if (Array.isArray(keys) && keys.every((k): k is string => typeof k === 'string')) out[kind] = keys;
    else return null;
  }
  const modules = Array.isArray(views) ? views.filter((m): m is string => typeof m === 'string') : [];
  return { fields: out, views: modules };
}

const RUN_AGAIN = 'so it cannot be opened. Run a new export.';

export async function requireExportSeen(context: ToolContext, place: Place, holds: ExportHolds | null): Promise<void> {
  if (holds === null) {
    if (context.visibility.hiddenFields.length > 0) throw forbidden(`This export may hold a field your Role hides now, ${RUN_AGAIN}`);
    return;
  }
  const db = dbOf(context);
  for (const [kind, keys] of Object.entries(holds.fields)) {
    if (keys !== 'every' && keys.length === 0) continue;
    const hidden = hiddenKeys(await loadFields(db, place, kind), context.visibility);
    if (keys === 'every' ? hidden.size > 0 : keys.some((key) => hidden.has(key))) {
      throw forbidden(`This export holds a column your Role no longer lets you see, ${RUN_AGAIN}`);
    }
  }
  for (const module of holds.views ?? []) {
    if (!(await mayDo(context, place, module, 'view'))) throw forbidden(`This export holds figures from ${module}, which your Role no longer lets you view, ${RUN_AGAIN}`);
  }
}

function madeByCaller(context: ToolContext, madeBy: NonNullable<ExportFound['madeBy']>): boolean {
  const { kind, id } = context.tenant.principal;
  if (madeBy.kind !== null && madeBy.id !== null && madeBy.kind === kind && madeBy.id === id) return true;
  const user = actingUser(context.tenant);
  return user !== null && madeBy.for === user;
}

export function exportOwner(options: { right: { module: string; action: RoleAction }; find(context: ToolContext, place: Place, ownerId: string): Promise<ExportFound | null> }): FileOwner {
  return {
    right: options.right,
    async canOpen(context, place, ownerId) {
      const found = await options.find(context, place, ownerId);
      if (!found) return false;
      if (found.madeBy !== null && !madeByCaller(context, found.madeBy)) return false;
      if (!(await mayDo(context, place, options.right.module, options.right.action))) return true;
      await requireExportSeen(context, place, found.holds);
      return true;
    },
  };
}
