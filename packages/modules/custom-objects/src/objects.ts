// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import {
  defaultFolderId,
  fieldOut,
  json,
  loadFields,
  loadFolders,
  one,
  rows,
  type FieldDef,
  type KindResolver,
  type Place,
  type RecordUndoTarget,
} from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { CustomObject } from './schemas.ts';
import { databaseNow } from '@mados/db';

export const OBJECT_LINE = 'custom-object';
export const PREFIX = 'custom:';

export const kindOf = (id: string) => `${PREFIX}${id}`;

export function objectIdOf(kind: string): string | null {
  const id = kind.startsWith(PREFIX) ? kind.slice(PREFIX.length) : '';
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
}

export interface ObjectRow {
  id: string;
  key: string;
  singular: string;
  plural: string;
  icon: string | null;
  nameFieldId: string;
  rightsModule: string;
  linkLabelIds: string[];
  unique: string[];
  deletedAt: string | null;
  version: number;
}

interface DbRow {
  id: string;
  key: string;
  singular: string;
  plural: string;
  icon: string | null;
  name_field_id: string;
  rights_module: string;
  link_label_ids: string[];
  unique_ids: string[];
  deleted_at: Date | null;
  version: string;
}

const SELECT = `SELECT o.id, o.key, o.singular, o.plural, o.icon, o.name_field_id, o.rights_module, o.link_label_ids, o.deleted_at, o.version,
  ARRAY(SELECT f.field_id::text FROM custom_object_fields f WHERE f.sub_account_id = o.sub_account_id AND f.account_id = o.account_id
        AND f.object_id = o.id AND f.is_unique ORDER BY f.field_id) AS unique_ids
  FROM custom_objects o`;

const toRow = (r: DbRow): ObjectRow => ({
  id: r.id,
  key: r.key,
  singular: r.singular,
  plural: r.plural,
  icon: r.icon,
  nameFieldId: r.name_field_id,
  rightsModule: r.rights_module,
  linkLabelIds: r.link_label_ids,
  unique: r.unique_ids,
  deletedAt: r.deleted_at?.toISOString() ?? null,
  version: Number(r.version),
});

export async function loadObject(db: ClientBase, place: Place, id: string, lock = false): Promise<ObjectRow | null> {
  if (lock) await db.query('SELECT 1 FROM custom_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
  const row = await one<DbRow>(db, `${SELECT} WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $3`, [place.subAccountId, place.accountId, id]);
  return row ? toRow(row) : null;
}

export async function loadObjectByKey(db: ClientBase, place: Place, key: string): Promise<ObjectRow | null> {
  const row = await one<DbRow>(db, `${SELECT} WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.key = $3`, [place.subAccountId, place.accountId, key]);
  return row ? toRow(row) : null;
}

export async function loadObjects(db: ClientBase, place: Place, trash: boolean): Promise<ObjectRow[]> {
  return (
    await rows<DbRow>(db, `${SELECT} WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.deleted_at IS ${trash ? 'NOT NULL' : 'NULL'} ORDER BY lower(o.plural), o.id`, [
      place.subAccountId,
      place.accountId,
    ])
  ).map(toRow);
}

export async function liveObject(db: ClientBase, place: Place, id: string, lock = false): Promise<ObjectRow | null> {
  const found = await loadObject(db, place, id, lock);
  return found && found.deletedAt === null ? found : null;
}

export function objectSnapshot(o: ObjectRow): JsonObject {
  return json({
    key: o.key,
    singular: o.singular,
    plural: o.plural,
    icon: o.icon,
    nameFieldId: o.nameFieldId,
    rightsModule: o.rightsModule,
    linkLabelIds: o.linkLabelIds,
    unique: o.unique,
    deletedAt: o.deletedAt,
  });
}

export function logObject(context: ToolContext, before: ObjectRow | null, after: ObjectRow): void {
  context.activity.change({
    recordKind: OBJECT_LINE,
    recordId: after.id,
    before: before === null ? null : objectSnapshot(before),
    after: objectSnapshot(after),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export async function writeObject(
  db: ClientBase,
  place: Place,
  id: string,
  next: Pick<ObjectRow, 'singular' | 'plural' | 'icon' | 'linkLabelIds' | 'unique' | 'deletedAt'>,
): Promise<ObjectRow> {
  await db.query(
    `UPDATE custom_objects SET singular = $4, plural = $5, icon = $6, link_label_ids = $7::uuid[], deleted_at = $8, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, id, next.singular, next.plural, next.icon, next.linkLabelIds, next.deletedAt],
  );
  await db.query(
    `UPDATE custom_object_fields SET is_unique = (field_id = ANY ($4::uuid[])) WHERE sub_account_id = $1 AND account_id = $2 AND object_id = $3`,
    [place.subAccountId, place.accountId, id, next.unique],
  );
  const saved = await loadObject(db, place, id);
  if (!saved) throw new Error(`the custom object ${id} is gone`);
  return saved;
}

export async function addObjectFields(db: ClientBase, place: Place, objectId: string, fields: readonly { id: string; unique: boolean }[]): Promise<void> {
  if (fields.length === 0) return;
  await db.query(
    `INSERT INTO custom_object_fields (sub_account_id, account_id, object_id, field_id, is_unique)
     SELECT $1, $2, $3, x.field_id, x.is_unique FROM jsonb_to_recordset($4::jsonb) AS x(field_id uuid, is_unique boolean) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, objectId, JSON.stringify(fields.map((f) => ({ field_id: f.id, is_unique: f.unique })))],
  );
}

export type ObjectOut = z.input<typeof CustomObject>;

export async function objectOut(db: ClientBase, place: Place, o: ObjectRow): Promise<ObjectOut> {
  const kind = kindOf(o.id);
  const defs = await loadFields(db, place, kind);
  const folders = await loadFolders(db, place, kind);
  const defaultId = defaultFolderId(place, kind);
  const nameKey = (await one<{ key: string }>(db, 'SELECT key FROM field_definitions WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, o.nameFieldId]))?.key ?? '';
  return {
    id: o.id,
    kind,
    key: o.key,
    singular: o.singular,
    plural: o.plural,
    icon: o.icon,
    nameFieldKey: nameKey,
    rightsModule: o.rightsModule,
    fields: defs.map((d) => ({ ...fieldOut(d), unique: o.unique.includes(d.id) })),
    folders: [
      ...(folders.some((f) => f.id === defaultId) ? [] : [{ id: defaultId, name: 'General' }]),
      ...folders.map((f) => ({ id: f.id, name: f.name })),
    ],
    linkLabelIds: o.linkLabelIds,
    deletedAt: o.deletedAt,
  };
}

export function nameField(o: ObjectRow, defs: readonly FieldDef[]): FieldDef | undefined {
  return defs.find((d) => d.id === o.nameFieldId);
}

export const resolveObjectKind: KindResolver = async (db, place, kind) => {
  const id = objectIdOf(kind);
  if (id === null) return null;
  const o = await one<{ key: string; singular: string; plural: string; name_field_id: string; rights_module: string }>(
    db,
    'SELECT key, singular, plural, name_field_id, rights_module FROM custom_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
    [place.subAccountId, place.accountId, id],
  );
  if (!o || !/^[0-9a-f-]{36}$/.test(o.name_field_id)) return null;
  return {
    module: o.rights_module,
    word: o.singular.toLowerCase(),
    words: o.plural.toLowerCase(),
    stateName: `(s.fields ->> '${o.name_field_id}')`,
    nameFieldId: o.name_field_id,
    key: o.key,
  };
};

export const customObjectUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    return (await loadObject(db, place, id, true))?.version ?? null;
  },
  async restore(db, place, id, state) {
    const current = await loadObject(db, place, id, true);
    if (!current) throw new Error(`the custom object ${id} is gone`);
    if (state === null) {
      const saved = await writeObject(db, place, id, { ...current, deletedAt: current.deletedAt ?? (await databaseNow(db)).toISOString() });
      return { version: saved.version };
    }
    const s = state as Partial<ObjectRow>;
    const saved = await writeObject(db, place, id, {
      singular: typeof s.singular === 'string' ? s.singular : current.singular,
      plural: typeof s.plural === 'string' ? s.plural : current.plural,
      icon: s.icon === undefined ? current.icon : s.icon,
      linkLabelIds: Array.isArray(s.linkLabelIds) ? s.linkLabelIds : current.linkLabelIds,
      unique: Array.isArray(s.unique) ? s.unique : current.unique,
      deletedAt: s.deletedAt === undefined ? null : s.deletedAt,
    });
    return { version: saved.version };
  },
  async describe(db, place, id) {
    const o = await loadObject(db, place, id);
    return o ? `it is now ${o.singular} / ${o.plural}${o.deletedAt ? ', in the trash' : ''}` : 'it is gone';
  },
};
