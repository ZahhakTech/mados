// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUserOf, type TenantContext } from '@mados/shared';
import type { RecordVisibility } from '@mados/tools';
import type { ClientBase } from 'pg';
import { checkFields, filterEnv, filterFields, type Filter as FilterShape, type Sort as SortShape } from './filter.ts';
import { iso, one, type Place } from './util.ts';

export interface SmartListRow {
  id: string;
  name: string;
  kind: string;
  ownerId: string;
  filter: FilterShape | null;
  columns: string[];
  sort: SortShape[];
  sharedWith: { userIds: string[]; subAccount: boolean };
  deletedAt: string | null;
  version: number;
}

export interface SmartListDbRow {
  id: string;
  name: string;
  kind: string;
  owner_id: string;
  filter: FilterShape | null;
  columns: string[];
  sort: SortShape[];
  shared_user_ids: string[];
  shared_sub_account: boolean;
  deleted_at: Date | null;
  version: string;
}

export const SMART_LIST_COLUMNS = 'id, name, kind, owner_id, filter, columns, sort, shared_user_ids, shared_sub_account, deleted_at, version';

export const toSmartList = (row: SmartListDbRow): SmartListRow => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  ownerId: row.owner_id,
  filter: row.filter,
  columns: row.columns,
  sort: row.sort,
  sharedWith: { userIds: [...row.shared_user_ids].sort(), subAccount: row.shared_sub_account },
  deletedAt: iso(row.deleted_at),
  version: Number(row.version),
});

export const listOut = (l: SmartListRow) => ({
  id: l.id,
  name: l.name,
  kind: l.kind,
  ownerId: l.ownerId,
  filter: l.filter,
  columns: l.columns,
  sort: l.sort,
  sharedWith: l.sharedWith,
  deletedAt: l.deletedAt,
});

export async function loadSmartList(db: ClientBase, place: Place, id: string, lock = false): Promise<SmartListRow | null> {
  const row = await one<SmartListDbRow>(db, `SELECT ${SMART_LIST_COLUMNS} FROM smart_lists WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? toSmartList(row) : null;
}

export const PLATFORM_VIEWER = { platform: true } as const;

export type ListViewer = string | typeof PLATFORM_VIEWER | null;

export function listViewer(tenant: TenantContext, viewerId: string | null = actingUserOf(tenant.principal)): ListViewer {
  return tenant.principal.kind === 'system' ? PLATFORM_VIEWER : viewerId;
}

export function seesList(list: SmartListRow, viewer: ListViewer): boolean {
  if (list.deletedAt !== null || viewer === null) return false;
  if (typeof viewer === 'object') return true;
  return list.ownerId === viewer || list.sharedWith.subAccount || list.sharedWith.userIds.includes(viewer);
}

export async function resolveSmartList(
  db: ClientBase,
  place: Place,
  id: string,
  viewer: ListViewer,
  visibility: RecordVisibility,
): Promise<{ list: SmartListRow; broken: string[] } | null> {
  const list = await loadSmartList(db, place, id);
  if (!list || !seesList(list, viewer)) return null;
  const env = await filterEnv(db, place, list.kind, visibility);
  const columns = list.columns.filter((c) => !env.hidden.has(c));
  const sort = list.sort.filter((s) => !env.hidden.has(s.field));
  const hiddenConditions = filterFields(list.filter).filter((f) => env.hidden.has(f));
  const broken = [...checkFields(env, hiddenConditions.length ? null : list.filter, columns, sort), ...hiddenConditions];
  return { list: { ...list, columns, sort }, broken: [...new Set(broken)] };
}
