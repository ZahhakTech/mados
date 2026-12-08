// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Sort, hiddenKeys, inputKey, loadFields, standardValues, type Place } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { dbOf, invalid } from './common.ts';
import { LocalDate, PageInput, jsonParam, listParam, z } from './schemas.ts';

export const ListInput = PageInput.extend({
  from: LocalDate.optional().describe('The first day (UTC) of the range, as YYYY-MM-DD.'),
  to: LocalDate.optional().describe('The last day (UTC) of the range, as YYYY-MM-DD.'),
  query: z.string().trim().max(100).optional().describe('Words to find, in any case.'),
  sort: listParam(jsonParam(Sort)).optional().describe('One or more { field, direction }; newest first when left out.'),
});

export type SortGiven = readonly { field: string; direction: 'asc' | 'desc' }[] | undefined;

export type SortFields<T> = Readonly<Record<string, (row: T) => string | number | boolean | null>>;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function compare(a: string | number | boolean | null, b: string | number | boolean | null): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return collator.compare(String(a), String(b));
}

export function sorted<T>(all: readonly T[], sort: SortGiven, fields: SortFields<T>): T[] {
  if (sort === undefined || sort.length === 0) return [...all];
  const by = sort.map((s, i) => {
    const read = Object.hasOwn(fields, s.field) ? fields[s.field] : undefined;
    if (read === undefined) throw invalid(`sort.${i}.field`, `This list sorts by ${Object.keys(fields).join(', ')}.`);
    return { read, sign: s.direction === 'desc' ? -1 : 1 };
  });
  const key = (row: T): SortKey => by.map(({ read }) => read(row));
  const order = (x: SortKey, y: SortKey): number => {
    for (const [i, { sign }] of by.entries()) {
      const a = x[i] ?? null;
      const b = y[i] ?? null;
      if (a === null || b === null) {
        if (a === b) continue;
        return a === null ? 1 : -1;
      }
      const c = compare(a, b);
      if (c !== 0) return c * sign;
    }
    return 0;
  };
  const out = [...all].sort((x, y) => order(key(x), key(y)));
  ORDERS.set(out, { key: key as (row: unknown) => SortKey, order });
  return out;
}

type SortKey = readonly (string | number | boolean | null)[];

const ORDERS = new WeakMap<readonly unknown[], { key: (row: unknown) => SortKey; order: (x: SortKey, y: SortKey) => number }>();

export interface Listed {
  created_at: Date;
}

export type Made<T> = (row: T) => string | Date | null;

interface After {
  k: string;
  a: string;
  m: number;
  v?: SortKey;
}

const isSortKey = (v: unknown): v is SortKey => Array.isArray(v) && v.every((x) => x === null || typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean');

function readAfter(raw: string, key: string): After {
  try {
    const cursor = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { k?: unknown; a?: unknown; m?: unknown; v?: unknown };
    if (cursor.k === key && typeof cursor.a === 'string' && typeof cursor.m === 'number' && Number.isFinite(cursor.m) && (cursor.v === undefined || isSortKey(cursor.v))) {
      return { k: key, a: cursor.a, m: cursor.m, ...(isSortKey(cursor.v) ? { v: cursor.v } : {}) };
    }
  } catch {
  }
  throw invalid('cursor', 'This cursor is not valid for this list: it came from another list, filter or sort. Ask for the first page again.');
}

export function pageOf<T extends { id: string }>(
  all: readonly T[],
  input: { cursor?: string | undefined; limit?: number | undefined },
  list: string,
  made: Made<T>,
  oldestFirst = false,
): { rows: T[]; cursor: string | null } {
  const limit = input.limit ?? 50;
  const key = inputKey(list, input);
  const sortedBy = ORDERS.get(all);
  const sign = oldestFirst ? 1 : -1;
  const place = (row: T): After => ({ k: key, a: row.id, m: madeAt(made(row)), ...(sortedBy ? { v: sortedBy.key(row) } : {}) });
  const order = (x: After, y: After): number => {
    const bySort = sortedBy && x.v !== undefined && y.v !== undefined ? sortedBy.order(x.v, y.v) : 0;
    if (bySort !== 0) return bySort;
    if (x.m !== y.m) return (x.m - y.m) * sign;
    return x.a === y.a ? 0 : (x.a < y.a ? -1 : 1) * sign;
  };
  let placed = all.map((row) => ({ row, at: place(row) })).sort((x, y) => order(x.at, y.at));
  if (input.cursor !== undefined) {
    const after = readAfter(input.cursor, key);
    placed = placed.filter((p) => order(p.at, after) > 0);
  }
  const rows = placed.slice(0, limit);
  const last = rows.at(-1);
  const more = placed.length > limit && last ? last.at : null;
  return { rows: rows.map((p) => p.row), cursor: more === null ? null : Buffer.from(JSON.stringify(more)).toString('base64url') };
}

function madeAt(at: string | Date | null): number {
  const ms = at === null ? Number.NaN : at instanceof Date ? at.getTime() : Date.parse(at);
  return Number.isFinite(ms) ? ms : 0;
}

export function inRange(at: string | null, from: string | undefined, to: string | undefined): boolean {
  if (from === undefined && to === undefined) return true;
  if (at === null) return false;
  const d = at.slice(0, 10);
  return (from === undefined || d >= from) && (to === undefined || d <= to);
}

export function holdsWords(query: string | undefined, texts: readonly (string | null | undefined)[]): boolean {
  if (query === undefined || query === '') return true;
  const q = query.toLowerCase();
  return texts.some((t) => typeof t === 'string' && t.toLowerCase().includes(q));
}

export async function contactWords(context: ToolContext, place: Place, ids: readonly (string | null)[], query: string | undefined): Promise<(id: string | null) => string | null> {
  if (query === undefined || query === '') return () => null;
  const db = dbOf(context);
  const hidden = hiddenKeys(await loadFields(db, place, 'contact'), context.visibility);
  const keys = ['firstName', 'lastName', 'email'].filter((k) => !hidden.has(k));
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (keys.length === 0 || wanted.length === 0) return () => null;
  const values = await standardValues(db, place, 'contact', wanted, keys);
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  return (id) => {
    const v = id === null ? undefined : values.get(id);
    if (!v) return null;
    return `${[str(v['firstName']), str(v['lastName'])].filter(Boolean).join(' ')} ${str(v['email'])}`.trim();
  };
}
