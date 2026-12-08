// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7 } from '@mados/tools';
import type { ClientBase } from 'pg';
import { invalid, rows, type Place } from './util.ts';

export interface TagRow {
  id: string;
  name: string;
  color: string | null;
  category: string | null;
  version: number;
  deletedAt: string | null;
}

export interface TagDbRow {
  id: string;
  name: string;
  color: string | null;
  category: string | null;
  version: string;
  deleted_at: Date | null;
}

export const toTag = (row: TagDbRow): TagRow => ({
  id: row.id,
  name: row.name,
  color: row.color,
  category: row.category,
  version: Number(row.version),
  deletedAt: row.deleted_at?.toISOString() ?? null,
});

export const tagOut = (tag: TagRow) => ({ id: tag.id, name: tag.name, color: tag.color, category: tag.category });

export async function tagsByIds(db: ClientBase, place: Place, ids: readonly string[], lock = false): Promise<TagRow[]> {
  if (ids.length === 0) return [];
  const found = await rows<TagDbRow>(
    db,
    `SELECT id, name, color, category, version, deleted_at FROM tags WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  const byId = new Map(found.map((r) => [r.id, toTag(r)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export async function tagsByName(db: ClientBase, place: Place, names: readonly string[]): Promise<Map<string, TagRow>> {
  if (names.length === 0) return new Map();
  const found = await rows<TagDbRow & { wanted: string }>(
    db,
    `SELECT x.wanted, t.id, t.name, t.color, t.category, t.version, t.deleted_at
     FROM unnest($3::text[]) AS x(wanted)
     JOIN tags t ON t.sub_account_id = $1 AND t.account_id = $2 AND t.deleted_at IS NULL
       AND (lower(t.name) = lower(x.wanted) OR lower(t.name COLLATE pg_c_utf8) = lower(x.wanted COLLATE pg_c_utf8))
     ORDER BY t.id`,
    [place.subAccountId, place.accountId, [...names]],
  );
  const out = new Map<string, TagRow>();
  for (const row of found) {
    const key = row.wanted.toLowerCase();
    if (!out.has(key)) out.set(key, toTag(row));
  }
  return out;
}

export function tagNames(names: readonly string[], path = 'tags'): string[] {
  const out: string[] = [];
  names.forEach((raw, i) => {
    const name = raw.trim();
    if (name === '') throw invalid(`${path}.${i}`, 'A tag needs a name; this one is empty.');
    if (name.length > 100) throw invalid(`${path}.${i}`, 'A tag name has at most 100 characters.');
    if (!out.some((n) => n.toLowerCase() === name.toLowerCase())) out.push(name);
  });
  return out;
}

export async function ensureTags(db: ClientBase, place: Place, names: readonly string[], log: (tag: TagRow) => void): Promise<TagRow[]> {
  const existing = await tagsByName(db, place, names);
  const made = new Set<string>();
  const missing = names.filter((name) => !existing.has(name.toLowerCase())).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  for (const name of missing) {
    const key = name.toLowerCase();
    const inserted = await rows<TagDbRow>(
      db,
      `INSERT INTO tags (sub_account_id, account_id, id, name) VALUES ($1, $2, $3, $4)
       ON CONFLICT (sub_account_id, lower(name)) WHERE deleted_at IS NULL DO NOTHING
       RETURNING id, name, color, category, version, deleted_at`,
      [place.subAccountId, place.accountId, uuidv7(), name],
    );
    const row = inserted[0];
    const tag = row ? toTag(row) : (await tagsByName(db, place, [name])).get(key);
    if (!tag) throw new Error(`the tag ${name} another call made is not there`);
    if (row) made.add(key);
    existing.set(key, tag);
  }
  return names.map((name) => {
    const tag = existing.get(name.toLowerCase());
    if (!tag) throw new Error(`the tag ${name} is not there`);
    if (made.delete(name.toLowerCase())) log(tag);
    return tag;
  });
}
