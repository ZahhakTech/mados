// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import type { JsonObject } from '@mados/outbox';
import { dbOf, json, one, rows, type RecordUndoTarget, type UndoPlace } from '@mados/record-core';
import { uuidv7, type TenantContext, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export interface AiPlace {
  accountId: string;
  subAccountId: string | null;
}

export const aiPlaceOf = (tenant: TenantContext): AiPlace => ({ accountId: tenant.accountId, subAccountId: tenant.subAccountId });

export const inPlace = (n: number): string => `(sub_account_id = $${n} OR ($${n}::uuid IS NULL AND sub_account_id IS NULL))`;

export const ITEM_KINDS = ['chat', 'chat-message', 'preview', 'assistant-settings', 'project', 'skill', 'memory', 'memory-settings', 'dispatch-link', 'dispatch-text', 'connector', 'agent-review'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const lineKind = (kind: string): string => `ai.${kind}`;

export interface Item<D = Record<string, unknown>> {
  id: string;
  kind: string;
  userId: string | null;
  parentId: string | null;
  name: string | null;
  data: D;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

interface Row {
  id: string;
  kind: string;
  user_id: string | null;
  parent_id: string | null;
  name: string | null;
  data: Record<string, unknown>;
  version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'id, kind, user_id, parent_id, name, data, version, created_at, updated_at, deleted_at';

function toItem<D>(row: Row): Item<D> {
  return {
    id: row.id,
    kind: row.kind,
    userId: row.user_id,
    parentId: row.parent_id,
    name: row.name,
    data: row.data as D,
    version: Number(row.version),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at === null ? null : row.deleted_at.toISOString(),
  };
}

export async function findItem<D = Record<string, unknown>>(
  db: ClientBase,
  place: AiPlace,
  kind: ItemKind,
  id: string,
  options: { lock?: boolean; deleted?: boolean } = {},
): Promise<Item<D> | null> {
  const row = await one<Row>(
    db,
    `SELECT ${COLUMNS} FROM ai_items WHERE ${inPlace(1)} AND account_id = $2 AND id = $3 AND kind = $4 ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id, kind],
  );
  if (!row) return null;
  const item = toItem<D>(row);
  return item.deletedAt !== null && !options.deleted ? null : item;
}

export async function listItems<D = Record<string, unknown>>(db: ClientBase, place: AiPlace, kind: ItemKind, where = 'true', values: unknown[] = []): Promise<Item<D>[]> {
  const found = await rows<Row>(
    db,
    `SELECT ${COLUMNS} FROM ai_items WHERE ${inPlace(1)} AND account_id = $2 AND kind = $3 AND deleted_at IS NULL AND (${where}) ORDER BY created_at, id`,
    [place.subAccountId, place.accountId, kind, ...values],
  );
  return found.map((row) => toItem<D>(row));
}

function snapshot(item: Pick<Item, 'data' | 'userId' | 'parentId' | 'name' | 'deletedAt'>): JsonObject {
  return json({ data: item.data, userId: item.userId, parentId: item.parentId, name: item.name, deletedAt: item.deletedAt });
}

export interface NewItem<D> {
  kind: ItemKind;
  data: D;
  userId?: string | null;
  parentId?: string | null;
  name?: string | null;
  id?: string;
  secretHash?: string | null;
}

export async function createItem<D extends object>(context: ToolContext, input: NewItem<D>, options: { quiet?: boolean } = {}): Promise<Item<D>> {
  const db = dbOf(context);
  const place = aiPlaceOf(context.tenant);
  const row = await one<Row>(
    db,
    `INSERT INTO ai_items (sub_account_id, account_id, id, kind, user_id, parent_id, name, data, secret_hash, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, to_timestamp($10 / 1000.0), to_timestamp($10 / 1000.0))
     RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, input.id ?? uuidv7(), input.kind, input.userId ?? null, input.parentId ?? null, input.name ?? null, JSON.stringify(input.data), input.secretHash ?? null, context.now()],
  );
  const made = toItem<D>(row as Row);
  if (!options.quiet) {
    context.activity.change({ recordKind: lineKind(input.kind), recordId: made.id, before: null, after: snapshot(made as Item), versionBefore: null, versionAfter: made.version });
  }
  return made;
}

export async function saveItem<D extends object>(
  context: ToolContext,
  before: Item<D>,
  data: D,
  options: { deleted?: boolean; name?: string | null; userId?: string | null; secretHash?: string | null; quiet?: boolean } = {},
): Promise<Item<D>> {
  const deleted = options.deleted ?? before.deletedAt !== null;
  const name = options.name === undefined ? before.name : options.name;
  const userId = options.userId === undefined ? before.userId : options.userId;
  const unchanged = JSON.stringify(sorted(data)) === JSON.stringify(sorted(before.data)) && deleted === (before.deletedAt !== null) && name === before.name && userId === before.userId;
  if (unchanged && options.secretHash === undefined) return before;
  const place = aiPlaceOf(context.tenant);
  const row = await one<Row>(
    dbOf(context),
    `UPDATE ai_items SET data = $4::jsonb, name = $5, user_id = $10,
       deleted_at = CASE WHEN $6 THEN coalesce(deleted_at, to_timestamp($8 / 1000.0)) ELSE NULL END,
       secret_hash = CASE WHEN $7 THEN $9 ELSE secret_hash END,
       version = version + 1, updated_at = to_timestamp($8 / 1000.0)
     WHERE ${inPlace(1)} AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, before.id, JSON.stringify(data), name, deleted, options.secretHash !== undefined, context.now(), options.secretHash ?? null, userId],
  );
  const after = toItem<D>(row as Row);
  if (!options.quiet && !unchanged) {
    context.activity.change({
      recordKind: lineKind(before.kind),
      recordId: before.id,
      before: snapshot(before as Item),
      after: snapshot(after as Item),
      versionBefore: before.version,
      versionAfter: after.version,
    });
  }
  return after;
}

export async function secretOf(db: ClientBase, place: AiPlace, id: string): Promise<string | null> {
  const row = await one<{ secret_hash: string | null }>(db, `SELECT secret_hash FROM ai_items WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
  return row?.secret_hash ?? null;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, sorted((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

export function itemUndoTargets(): Record<string, RecordUndoTarget> {
  const target = (kind: string): RecordUndoTarget => ({
    account: { module: 'contacts', action: 'view' },
    async lockVersion(db, place: UndoPlace, id) {
      const row = await one<{ version: string }>(db, `SELECT version::text FROM ai_items WHERE ${inPlace(1)} AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : 0;
    },
    async restore(db, place: UndoPlace, id, state) {
      const s = state as { data?: Record<string, unknown>; userId?: string | null; parentId?: string | null; name?: string | null; deletedAt?: string | null } | null;
      if (s === null) {
        const gone = await one<{ data: Record<string, unknown> }>(db, `DELETE FROM ai_items WHERE ${inPlace(1)} AND account_id = $2 AND id = $3 RETURNING data`, [place.subAccountId, place.accountId, id]);
        const keyId = gone?.data['keySecretId'];
        if (typeof keyId === 'string') await secrets.delete(db, keyId);
        return { version: 0 };
      }
      const row = await one<{ version: string }>(
        db,
        `INSERT INTO ai_items (sub_account_id, account_id, id, kind, user_id, parent_id, name, data, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz)
         ON CONFLICT (account_id, id) DO UPDATE SET data = EXCLUDED.data, name = EXCLUDED.name, user_id = EXCLUDED.user_id, deleted_at = EXCLUDED.deleted_at,
           version = ai_items.version + 1, updated_at = now()
         RETURNING version::text`,
        [place.subAccountId, place.accountId, id, kind, s.userId ?? null, s.parentId ?? null, s.name ?? null, JSON.stringify(s.data ?? {}), s.deletedAt ?? null],
      );
      return { version: Number(row?.version ?? 0) };
    },
  });
  return Object.fromEntries(ITEM_KINDS.map((kind) => [lineKind(kind), target(kind)]));
}

export async function touchItem(context: ToolContext, id: string): Promise<void> {
  const place = aiPlaceOf(context.tenant);
  await dbOf(context).query(`UPDATE ai_items SET updated_at = to_timestamp($4 / 1000.0) WHERE ${inPlace(1)} AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, context.now()]);
}
