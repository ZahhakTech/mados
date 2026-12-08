// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Condition, Sort } from '../types.ts';
import { EMPTY_FILTER, type FilterDraft } from './filter-builder.tsx';

export interface ListView {
  smartListId: string | null;
  listInDraft: boolean;
  draft: FilterDraft;
  sort: Sort[];
  columns: string[] | null;
}

export const LIST_KEYS = ['list', 'listBy', 'filter', 'sort', 'columns'] as const;

const isCondition = (value: unknown): value is Condition =>
  typeof value === 'object' && value !== null && 'field' in value && typeof value.field === 'string' && 'op' in value && typeof value.op === 'string';

const isSort = (value: unknown): value is Sort =>
  typeof value === 'object' && value !== null && 'field' in value && typeof value.field === 'string' && 'direction' in value && (value.direction === 'asc' || value.direction === 'desc');

function draftIn(value: unknown): FilterDraft | null {
  if (typeof value !== 'object' || value === null || !('conditions' in value) || !Array.isArray(value.conditions)) return null;
  const match = 'match' in value && value.match === 'any' ? 'any' : 'all';
  const conditions: unknown[] = value.conditions;
  return conditions.every(isCondition) ? { match, conditions } : null;
}

function listOf<T>(value: unknown, is: (item: unknown) => item is T): T[] | null {
  if (!Array.isArray(value)) return null;
  const items: unknown[] = value;
  return items.every(is) ? items : null;
}

export function readListSearch(search: Readonly<Record<string, unknown>>): ListView {
  const list = search['list'];
  const smartListId = typeof list === 'string' && list !== '' ? list : null;
  return {
    smartListId,
    listInDraft: smartListId !== null && search['listBy'] !== 'id',
    draft: draftIn(search['filter']) ?? EMPTY_FILTER,
    sort: listOf(search['sort'], isSort) ?? [],
    columns: listOf(search['columns'], (c): c is string => typeof c === 'string'),
  };
}

export function listSearchOf(view: ListView): Record<string, unknown> {
  return {
    ...(view.smartListId !== null ? { list: view.smartListId } : {}),
    ...(view.smartListId !== null && !view.listInDraft ? { listBy: 'id' } : {}),
    ...(view.draft.conditions.length > 0 ? { filter: view.draft } : {}),
    ...(view.sort.length > 0 ? { sort: view.sort } : {}),
    ...(view.columns !== null ? { columns: view.columns } : {}),
  };
}
