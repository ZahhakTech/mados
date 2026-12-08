// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, one, rowSnapshot, rows, type RecordUndoTarget } from '@mados/record-core';
import type { JsonObject } from '@mados/outbox';
import { ToolError, type ToolContext } from '@mados/tools';
import { readJob } from '@mados/engine';
import type { ClientBase } from 'pg';
import { databaseNow } from '@mados/db';

export const ITEM_KIND = 'shared-item';
export const COPY_KIND = 'shared-item-copy';
export const PUSH_KIND = 'shared-item-push';

export interface BindingValue {
  name: string;
  kind: string;
  value: string | null;
}

export interface Saved {
  userId: string | null;
  userName: string | null;
  subAccountId: string;
  subAccountName: string | null;
}

export interface ItemRow {
  id: string;
  kind: string;
  name: string;
  settingKey: string | null;
  version: number;
  locked: boolean;
  linked: string[];
  saved: Saved | null;
  rowVersion: number;
  deletedAt: string | null;
}

export type CopyState = 'following' | 'overridden' | 'unlinked';

export interface CopyRow {
  id: string;
  subAccountId: string;
  itemId: string;
  objectId: string;
  version: number;
  state: CopyState;
  bindings: BindingValue[];
  parts: Record<string, string>;
  enabled: boolean;
  placed: Record<string, string>;
  note?: string | null;
  rowVersion: number;
}

export interface PushResult {
  subAccountId: string;
  status: 'pending' | 'updated' | 'skipped' | 'failed' | 'rolled-back';
  reason: string | null;
  fromVersion: number | null;
}

export interface PushRow {
  id: string;
  itemId: string;
  version: number;
  stageSize: number;
  status: 'running' | 'paused' | 'finished' | 'rolled-back';
  results: PushResult[];
  entryId: string | null;
  rowVersion: number;
  startedAt: string;
}

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

interface ItemDb {
  id: string;
  kind: string;
  name: string;
  setting_key: string | null;
  version: number;
  locked: boolean;
  linked: string[];
  saved: Saved | null;
  row_version: string;
  deleted_at: Date | null;
}

const toItem = (r: ItemDb): ItemRow => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  settingKey: r.setting_key,
  version: r.version,
  locked: r.locked,
  linked: r.linked,
  saved: r.saved,
  rowVersion: Number(r.row_version),
  deletedAt: iso(r.deleted_at),
});

const ITEM_COLUMNS = 'id, kind, name, setting_key, version, locked, linked::text[] AS linked, saved, row_version, deleted_at';

export async function loadItem(db: ClientBase, id: string, lock = false): Promise<ItemRow | null> {
  const row = await one<ItemDb>(db, `SELECT ${ITEM_COLUMNS} FROM shared_items WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return row && row.deleted_at === null ? toItem(row) : null;
}

export async function loadItems(db: ClientBase, kind: string | null): Promise<ItemRow[]> {
  const found = await rows<ItemDb>(db, `SELECT ${ITEM_COLUMNS} FROM shared_items WHERE account_id = tenancy.account_id() AND deleted_at IS NULL AND ($1::text IS NULL OR kind = $1) ORDER BY id`, [kind]);
  return found.map(toItem);
}

async function anyItem(db: ClientBase, id: string): Promise<ItemRow | null> {
  const row = await one<ItemDb>(db, `SELECT ${ITEM_COLUMNS} FROM shared_items WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE`, [id]);
  return row ? toItem(row) : null;
}

export async function saveItem(db: ClientBase, item: Omit<ItemRow, 'rowVersion'>): Promise<ItemRow> {
  const row = await one<ItemDb>(
    db,
    `INSERT INTO shared_items (account_id, id, kind, name, setting_key, version, locked, linked, saved, deleted_at)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7::uuid[], $8::jsonb, $9)
     ON CONFLICT (account_id, id) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, setting_key = EXCLUDED.setting_key,
       version = EXCLUDED.version, locked = EXCLUDED.locked, linked = EXCLUDED.linked, saved = EXCLUDED.saved, deleted_at = EXCLUDED.deleted_at,
       row_version = shared_items.row_version + 1
     RETURNING ${ITEM_COLUMNS}`,
    [item.id, item.kind, item.name, item.settingKey, item.version, item.locked, item.linked, item.saved === null ? null : JSON.stringify(item.saved), item.deletedAt],
  );
  if (!row) throw new Error('a Shared item write returned nothing');
  return toItem(row);
}

export async function saveVersion(db: ClientBase, itemId: string, version: number, definition: JsonObject): Promise<void> {
  await db.query(
    `INSERT INTO shared_item_versions (account_id, item_id, version, definition) VALUES (tenancy.account_id(), $1, $2, $3::jsonb)
     ON CONFLICT (account_id, item_id, version) DO UPDATE SET definition = EXCLUDED.definition, created_at = now()`,
    [itemId, version, JSON.stringify(definition)],
  );
}

export async function definitionOf(db: ClientBase, item: ItemRow, version = item.version): Promise<JsonObject> {
  const row = await one<{ definition: JsonObject }>(db, 'SELECT definition FROM shared_item_versions WHERE account_id = tenancy.account_id() AND item_id = $1 AND version = $2', [
    item.id,
    version,
  ]);
  if (!row) throw new Error(`Shared item ${item.id} has no version ${version}`);
  return row.definition;
}

export async function definitionsAt(db: ClientBase, copies: readonly Pick<CopyRow, 'id' | 'itemId' | 'version'>[]): Promise<Map<string, JsonObject>> {
  if (copies.length === 0) return new Map();
  const found = await rows<{ item_id: string; version: number; definition: JsonObject }>(
    db,
    'SELECT item_id, version, definition FROM shared_item_versions WHERE account_id = tenancy.account_id() AND (item_id, version) IN (SELECT * FROM unnest($1::uuid[], $2::int[]))',
    [copies.map((c) => c.itemId), copies.map((c) => c.version)],
  );
  const byVersion = new Map(found.map((r) => [`${r.item_id}:${r.version}`, r.definition]));
  return new Map(copies.flatMap((c) => {
    const definition = byVersion.get(`${c.itemId}:${c.version}`);
    return definition === undefined ? [] : [[c.id, definition] as const];
  }));
}

export async function savedNames(db: ClientBase, userId: string | null, subAccountId: string): Promise<{ userName: string | null; subAccountName: string | null }> {
  const named = (row: { name: string | null } | undefined) => (row?.name != null && row.name.trim() !== '' ? row.name : null);
  const user = userId === null ? undefined : await one<{ name: string | null }>(db, 'SELECT name FROM users WHERE account_id = tenancy.account_id() AND id = $1', [userId]);
  const sub = await one<{ name: string | null }>(db, 'SELECT name FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [subAccountId]);
  return { userName: named(user), subAccountName: named(sub) };
}

export function forAdapter(item: ItemRow, definition: JsonObject): JsonObject {
  return item.settingKey === null ? definition : { ...definition, key: item.settingKey };
}

interface CopyDb {
  id: string;
  sub_account_id: string;
  item_id: string;
  object_id: string;
  version: number;
  state: CopyState;
  bindings: BindingValue[];
  parts: Record<string, string>;
  enabled: boolean;
  placed: Record<string, string> | null;
  note: string | null;
  row_version: string;
}

const toCopy = (r: CopyDb): CopyRow => ({
  id: r.id,
  subAccountId: r.sub_account_id,
  itemId: r.item_id,
  objectId: r.object_id,
  version: r.version,
  state: r.state,
  bindings: r.bindings,
  parts: r.parts,
  enabled: r.enabled,
  placed: r.placed ?? {},
  note: r.note,
  rowVersion: Number(r.row_version),
});

const COPY_COLUMNS = 'id, sub_account_id, item_id, object_id, version, state, bindings, parts, enabled, placed, note, row_version';

export async function loadCopies(db: ClientBase, itemId: string, options: { lock?: boolean; all?: boolean } = {}): Promise<CopyRow[]> {
  const found = await rows<CopyDb>(
    db,
    `SELECT ${COPY_COLUMNS} FROM shared_item_copies WHERE account_id = tenancy.account_id() AND item_id = $1 ${options.all ? '' : "AND state <> 'unlinked'"}
     ORDER BY sub_account_id ${options.lock ? 'FOR UPDATE' : ''}`,
    [itemId],
  );
  return found.map(toCopy);
}

export async function loadCopy(db: ClientBase, subAccountId: string, itemId: string, lock = false): Promise<CopyRow | null> {
  const row = await one<CopyDb>(
    db,
    `SELECT ${COPY_COLUMNS} FROM shared_item_copies WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND item_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [subAccountId, itemId],
  );
  return row ? toCopy(row) : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CopyOfObject {
  copy: CopyRow;
  itemKind: string;
  itemName: string;
  locked: boolean;
  saved: Saved | null;
}

type CopyOfObjectDb = CopyDb & { item_kind: string; item_name: string; locked: boolean; saved: Saved | null };

const copyOfObject = (row: CopyOfObjectDb): CopyOfObject => ({ copy: toCopy(row), itemKind: row.item_kind, itemName: row.item_name, locked: row.locked, saved: row.saved });

export const COPIES_OF_KINDS_MOST = 500;

export async function copiesOfKinds(db: ClientBase, subAccountId: string, kinds: readonly string[]): Promise<CopyOfObject[]> {
  const found = await rows<CopyOfObjectDb>(
    db,
    `SELECT ${COPY_COLUMNS.split(', ').map((c) => `c.${c}`).join(', ')}, i.kind AS item_kind, i.name AS item_name, i.locked, i.saved
     FROM shared_item_copies c JOIN shared_items i ON i.account_id = c.account_id AND i.id = c.item_id
     WHERE c.sub_account_id = $1 AND c.account_id = tenancy.account_id() AND i.kind = ANY ($2::text[]) AND c.state <> 'unlinked' AND i.deleted_at IS NULL
     ORDER BY c.item_id DESC LIMIT ${COPIES_OF_KINDS_MOST}`,
    [subAccountId, [...kinds]],
  );
  return found.map(copyOfObject);
}

export async function copiesOfObjects(
  db: ClientBase,
  subAccountId: string,
  objectIds: readonly string[],
  options: { lock?: boolean; undoneItems?: boolean } = {},
): Promise<CopyOfObject[]> {
  const ids = [...new Set(objectIds.filter((id) => UUID.test(id)))];
  if (ids.length === 0) return [];
  const found = await rows<CopyOfObjectDb>(
    db,
    `SELECT ${COPY_COLUMNS.split(', ').map((c) => `c.${c}`).join(', ')}, i.kind AS item_kind, i.name AS item_name, i.locked, i.saved
     FROM shared_item_copies c JOIN shared_items i ON i.account_id = c.account_id AND i.id = c.item_id
     WHERE c.sub_account_id = $1 AND c.account_id = tenancy.account_id() AND c.object_id = ANY ($2::uuid[]) AND c.state <> 'unlinked'
       ${options.undoneItems ? '' : 'AND i.deleted_at IS NULL'}
     ORDER BY c.object_id, c.item_id ${options.lock ? 'FOR UPDATE OF c' : ''}`,
    [subAccountId, ids],
  );
  return found.map(copyOfObject);
}

export async function saveCopy(db: ClientBase, copy: Omit<CopyRow, 'rowVersion' | 'placed'> & { placed?: Record<string, string> | undefined }): Promise<CopyRow> {
  const row = await one<CopyDb>(
    db,
    `INSERT INTO shared_item_copies (sub_account_id, account_id, item_id, id, object_id, version, state, bindings, parts, enabled, placed, note)
     VALUES ($1, tenancy.account_id(), $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10::jsonb, $11)
     ON CONFLICT (sub_account_id, account_id, item_id) DO UPDATE SET id = EXCLUDED.id, object_id = EXCLUDED.object_id, version = EXCLUDED.version,
       state = EXCLUDED.state, bindings = EXCLUDED.bindings, parts = EXCLUDED.parts, enabled = EXCLUDED.enabled, placed = EXCLUDED.placed, note = EXCLUDED.note,
       row_version = shared_item_copies.row_version + 1
     RETURNING ${COPY_COLUMNS}`,
    [copy.subAccountId, copy.itemId, copy.id, copy.objectId, copy.version, copy.state, JSON.stringify(copy.bindings), JSON.stringify(copy.parts), copy.enabled, JSON.stringify(copy.placed ?? {}), copy.state === 'overridden' ? (copy.note ?? null) : null],
  );
  if (!row) throw new Error('a copy write returned nothing');
  return toCopy(row);
}

interface PushDb {
  id: string;
  item_id: string;
  version: number;
  stage_size: number;
  status: PushRow['status'];
  results: PushResult[];
  entry_id: string | null;
  row_version: string;
  started_at: Date;
}

const toPush = (r: PushDb): PushRow => ({
  id: r.id,
  itemId: r.item_id,
  version: r.version,
  stageSize: r.stage_size,
  status: r.status,
  results: r.results,
  entryId: r.entry_id,
  rowVersion: Number(r.row_version),
  startedAt: new Date(r.started_at).toISOString(),
});

const PUSH_COLUMNS = 'id, item_id, version, stage_size, status, results, entry_id, row_version, started_at';

export async function loadPush(db: ClientBase, id: string, lock = false): Promise<PushRow | null> {
  const row = await one<PushDb>(db, `SELECT ${PUSH_COLUMNS} FROM shared_item_pushes WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return row ? toPush(row) : null;
}

export async function savePush(db: ClientBase, push: Omit<PushRow, 'rowVersion'>): Promise<PushRow> {
  const row = await one<PushDb>(
    db,
    `INSERT INTO shared_item_pushes (account_id, id, item_id, version, stage_size, status, results, entry_id, started_at)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     ON CONFLICT (account_id, id) DO UPDATE SET status = EXCLUDED.status, results = EXCLUDED.results, entry_id = EXCLUDED.entry_id,
       row_version = shared_item_pushes.row_version + 1
     RETURNING ${PUSH_COLUMNS}`,
    [push.id, push.itemId, push.version, push.stageSize, push.status, JSON.stringify(push.results), push.entryId, push.startedAt],
  );
  if (!row) throw new Error('a push write returned nothing');
  return toPush(row);
}

const FROM_JOB = { pending: 'pending', done: 'updated', failed: 'failed', skipped: 'skipped' } as const;

export async function withJob(db: ClientBase, push: PushRow): Promise<PushRow> {
  if (push.status === 'rolled-back' || !push.results.some((r) => r.status === 'pending')) return push;
  const job = await readJob(db, push.id);
  if (!job) return push;
  const results = push.results.map((r): PushResult => {
    const item = r.status === 'pending' ? job.items.find((i) => i.subAccountId === r.subAccountId) : undefined;
    return item ? { ...r, status: FROM_JOB[item.status], reason: item.reason } : r;
  });
  const status = job.status === 'running' ? 'running' : job.status === 'paused' ? 'paused' : 'finished';
  return { ...push, status, results };
}

export async function reach(db: ClientBase, withTrash = false): Promise<Set<string>> {
  const found = await rows<{ id: string }>(
    db,
    'SELECT r.id::text AS id FROM (SELECT unnest(tenancy.sub_account_ids()) AS id) r WHERE $1::boolean OR tenancy.sub_account_live((SELECT tenancy.account_id()), r.id)',
    [withTrash],
  );
  return new Set(found.map((r) => r.id));
}

export async function accountName(db: ClientBase): Promise<string> {
  return (await one<{ name: string }>(db, 'SELECT name FROM accounts WHERE id = tenancy.account_id()'))?.name ?? 'the Account';
}

const itemValue = (i: ItemRow): JsonObject => rowSnapshot('public.shared_items', json({ ...i, rowVersion: undefined }));
const copyValue = (c: CopyRow): JsonObject => rowSnapshot('public.shared_item_copies', json({ ...c, rowVersion: undefined }));
const pushValue = (p: PushRow): JsonObject => rowSnapshot('public.shared_item_pushes', json({ ...p, rowVersion: undefined }));

export function logItem(context: ToolContext, before: ItemRow | null, after: ItemRow): void {
  context.activity.change({
    recordKind: ITEM_KIND,
    recordId: after.id,
    subAccountId: null,
    before: before && itemValue(before),
    after: itemValue(after),
    versionBefore: before?.rowVersion ?? null,
    versionAfter: after.rowVersion,
  });
}

export function logCopy(context: ToolContext, before: CopyRow | null, after: CopyRow): void {
  context.activity.change({
    recordKind: COPY_KIND,
    recordId: after.id,
    subAccountId: after.subAccountId,
    before: before && copyValue(before),
    after: copyValue(after),
    versionBefore: before?.rowVersion ?? null,
    versionAfter: after.rowVersion,
  });
}

export function logPush(context: ToolContext, before: PushRow | null, after: PushRow): void {
  context.activity.change({
    recordKind: PUSH_KIND,
    recordId: after.id,
    subAccountId: null,
    before: before && pushValue(before),
    after: pushValue(after),
    versionBefore: before?.rowVersion ?? null,
    versionAfter: after.rowVersion,
  });
}

async function refuseLeavingCopiesAhead(db: ClientBase, itemId: string, version: number): Promise<void> {
  const inReach = await reach(db, true);
  const pushes = await rows<PushDb>(
    db,
    `SELECT ${PUSH_COLUMNS} FROM shared_item_pushes WHERE account_id = tenancy.account_id() AND item_id = $1 AND version > $2 AND status <> 'rolled-back'`,
    [itemId, version],
  );
  const outside = new Set<string>();
  for (const p of pushes) for (const r of (await withJob(db, toPush(p))).results) if (r.status === 'updated' && !inReach.has(r.subAccountId)) outside.add(r.subAccountId);
  if (outside.size === 0) return;
  throw new ToolError({
    code: 'forbidden',
    message: `This change also updated copies in ${outside.size === 1 ? 'a Sub-account' : `${outside.size} Sub-accounts`} outside your reach, which would be left on a later version than the item. Roll back its push for the copies you reach, or ask someone who reaches them all to undo it.`,
    next: 'Roll back the push for the copies you reach with shared-items.pushes.rollback, or ask someone who reaches every copy to undo this change.',
  });
}

const ACCOUNT_UNDO = { module: 'shared-items', action: 'edit' } as const;

export const sharedItemUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [ITEM_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await anyItem(db, id))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      const now = await anyItem(db, id);
      if (state === null) {
        if (!now) throw new Error(`no Shared item ${id}`);
        return { version: (await saveItem(db, { ...now, deletedAt: (await databaseNow(db)).toISOString() })).rowVersion };
      }
      const s = state as Omit<ItemRow, 'rowVersion'>;
      if (now && s.version < now.version) await refuseLeavingCopiesAhead(db, id, s.version);
      return { version: (await saveItem(db, { ...s, saved: s.saved ?? null, deletedAt: s.deletedAt ?? null })).rowVersion };
    },
  },
  [COPY_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      const row = await one<{ row_version: string }>(db, 'SELECT row_version FROM shared_item_copies WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
      return row ? Number(row.row_version) : null;
    },
    async restore(db, _place, id, state) {
      if (state === null) {
        const row = await one<CopyDb>(db, `SELECT ${COPY_COLUMNS} FROM shared_item_copies WHERE account_id = tenancy.account_id() AND id = $1`, [id]);
        if (!row) throw new Error(`no copy ${id}`);
        return { version: (await saveCopy(db, { ...toCopy(row), state: 'unlinked' })).rowVersion };
      }
      return { version: (await saveCopy(db, state as Omit<CopyRow, 'rowVersion'>)).rowVersion };
    },
  },
  [PUSH_KIND]: {
    account: ACCOUNT_UNDO,
    async lockVersion(db, _place, id) {
      return (await loadPush(db, id, true))?.rowVersion ?? null;
    },
    async restore(db, _place, id, state) {
      if (state === null) {
        const now = await loadPush(db, id, true);
        if (!now) throw new Error(`no push ${id}`);
        return { version: (await savePush(db, { ...now, status: 'rolled-back' })).rowVersion };
      }
      const back = state as Omit<PushRow, 'rowVersion'>;
      if (back.status === 'running' || back.status === 'paused') {
        if (await readJob(db, id)) await db.query('SELECT was, became FROM engine.job_control($1, $2)', [id, back.status === 'paused' ? 'pause' : 'resume']);
      }
      return { version: (await savePush(db, back)).rowVersion };
    },
  },
};
