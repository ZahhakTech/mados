// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { indexTypeOf, loadField, type FieldDef, type FieldType } from './fields.ts';
import { changed, iso, lockKey, one, rows, type Place } from './util.ts';

export async function addField(
  db: ClientBase,
  place: Place,
  field: { kind: string; key: string; name: string; type: FieldType; folderId: string; required?: boolean; options?: readonly string[] },
): Promise<FieldDef> {
  const id = uuidv7();
  await db.query('INSERT INTO custom_fields (sub_account_id, account_id, id, kind, index_type) VALUES ($1, $2, $3, $4, $5)', [
    place.subAccountId,
    place.accountId,
    id,
    field.kind,
    indexTypeOf(field.type),
  ]);
  await db.query(
    `INSERT INTO field_definitions (sub_account_id, account_id, id, kind, key, name, type, folder_id, required, options)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [place.subAccountId, place.accountId, id, field.kind, field.key, field.name, field.type, field.folderId, field.required ?? false, JSON.stringify(field.options ?? [])],
  );
  const made = await loadField(db, place, id);
  if (!made) throw new Error('a new field came back empty');
  return made;
}

export interface FolderRow {
  id: string;
  kind: string;
  name: string;
  position: number;
  isDefault: boolean;
  deletedAt: string | null;
  version: number;
}

interface FolderDbRow {
  id: string;
  kind: string;
  name: string;
  position: number;
  is_default: boolean;
  deleted_at: Date | null;
  version: string;
}

const FOLDER_COLUMNS = 'id, kind, name, position, is_default, deleted_at, version';

const toFolder = (row: FolderDbRow): FolderRow => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  position: row.position,
  isDefault: row.is_default,
  deletedAt: iso(row.deleted_at),
  version: Number(row.version),
});

export function folderSnapshot(f: FolderRow) {
  return { id: f.id, kind: f.kind, name: f.name, position: f.position, isDefault: f.isDefault, deletedAt: f.deletedAt };
}

export async function loadFolders(db: ClientBase, place: Place, kind: string, options: { deleted?: boolean } = {}): Promise<FolderRow[]> {
  return (
    await rows<FolderDbRow>(
      db,
      `SELECT ${FOLDER_COLUMNS} FROM field_folders WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 ${options.deleted ? '' : 'AND deleted_at IS NULL'}
       ORDER BY is_default DESC, position, name`,
      [place.subAccountId, place.accountId, kind],
    )
  ).map(toFolder);
}

export async function addFolder(db: ClientBase, place: Place, kind: string, name: string): Promise<FolderRow> {
  const last = await one<{ p: number | null }>(db, 'SELECT max(position) AS p FROM field_folders WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3', [
    place.subAccountId,
    place.accountId,
    kind,
  ]);
  const made = await one<FolderDbRow>(
    db,
    `INSERT INTO field_folders (sub_account_id, account_id, id, kind, name, position) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${FOLDER_COLUMNS}`,
    [place.subAccountId, place.accountId, uuidv7(), kind, name, (last?.p ?? 0) + 1],
  );
  if (!made) throw new Error('a new folder came back empty');
  return toFolder(made);
}

export interface LinkLabel {
  id: string;
  name: string;
  otherName: string;
  fromKind: string;
  toKind: string;
  fromMany: boolean;
  toMany: boolean;
  automatic: boolean;
  deletedAt: string | null;
  version: number;
}

interface LabelDbRow {
  id: string;
  name: string;
  other_name: string;
  from_kind: string;
  to_kind: string;
  from_many: boolean;
  to_many: boolean;
  automatic: boolean;
  deleted_at: Date | null;
  version: string;
}

const LABEL_COLUMNS = 'id, name, other_name, from_kind, to_kind, from_many, to_many, automatic, deleted_at, version';

const toLabel = (r: LabelDbRow): LinkLabel => ({
  id: r.id,
  name: r.name,
  otherName: r.other_name,
  fromKind: r.from_kind,
  toKind: r.to_kind,
  fromMany: r.from_many,
  toMany: r.to_many,
  automatic: r.automatic,
  deletedAt: iso(r.deleted_at),
  version: Number(r.version),
});

export function linkLabelSnapshot(l: LinkLabel) {
  return { id: l.id, name: l.name, otherName: l.otherName, fromKind: l.fromKind, toKind: l.toKind, fromMany: l.fromMany, toMany: l.toMany, automatic: l.automatic, deletedAt: l.deletedAt };
}

export async function loadLinkLabel(db: ClientBase, place: Place, id: string): Promise<LinkLabel | null> {
  const row = await one<LabelDbRow>(db, `SELECT ${LABEL_COLUMNS} FROM link_labels WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
  return row ? toLabel(row) : null;
}

export async function linkLabelsBetween(db: ClientBase, place: Place, a: string, b: string): Promise<LinkLabel[]> {
  return (
    await rows<LabelDbRow>(
      db,
      `SELECT ${LABEL_COLUMNS} FROM link_labels WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
         AND ((from_kind = $3 AND to_kind = $4) OR (from_kind = $4 AND to_kind = $3)) ORDER BY lower(name), id`,
      [place.subAccountId, place.accountId, a, b],
    )
  ).map(toLabel);
}

export async function addLinkLabel(
  db: ClientBase,
  place: Place,
  label: { name: string; otherName: string; fromKind: string; toKind: string; automatic?: boolean },
): Promise<LinkLabel> {
  const made = await one<LabelDbRow>(
    db,
    `INSERT INTO link_labels (sub_account_id, account_id, id, name, other_name, from_kind, to_kind, automatic) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${LABEL_COLUMNS}`,
    [place.subAccountId, place.accountId, uuidv7(), label.name, label.otherName, label.fromKind, label.toKind, label.automatic === true],
  );
  if (!made) throw new Error('a new link label came back empty');
  return toLabel(made);
}

export async function lockStandardLinkLabel(db: ClientBase, place: Place, fromKind: string, toKind: string): Promise<void> {
  await lockKey(db, 'record-core.standard-label', place.subAccountId, ...[fromKind, toKind].sort());
}

export async function standardLinkLabel(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  standard: { name: string; otherName: string; fromKind: string; toKind: string },
): Promise<LinkLabel> {
  await lockStandardLinkLabel(db, place, standard.fromKind, standard.toKind);
  const labels = await linkLabelsBetween(db, place, standard.fromKind, standard.toKind);
  const found = labels.find((l) => l.automatic) ?? [...labels].sort((a, b) => a.id.localeCompare(b.id))[0];
  if (found) return found;
  const made = await addLinkLabel(db, place, { ...standard, automatic: true });
  changed(context, 'link-label', made.id, null, { value: linkLabelSnapshot(made), version: made.version });
  return made;
}

export interface LinkRow {
  id: string;
  fromId: string;
  toId: string;
  labelId: string;
  deletedAt: string | null;
  version: number;
}

export function linkSnapshot(l: LinkRow) {
  return { id: l.id, fromId: l.fromId, toId: l.toId, labelId: l.labelId, deletedAt: l.deletedAt };
}

export async function linksToKind(db: ClientBase, place: Place, recordId: string, kind: string): Promise<(LinkRow & { otherId: string })[]> {
  const found = await rows<{ id: string; from_id: string; to_id: string; label_id: string; version: string }>(
    db,
    `SELECT l.id, l.from_id, l.to_id, l.label_id, l.version FROM record_links l
     JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id AND o.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END AND o.kind = $4
     WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND (l.from_id = $3 OR l.to_id = $3)
     ORDER BY l.created_at, l.id FOR UPDATE OF l`,
    [place.subAccountId, place.accountId, recordId, kind],
  );
  return found.map((r) => ({ id: r.id, fromId: r.from_id, toId: r.to_id, labelId: r.label_id, deletedAt: null, version: Number(r.version), otherId: r.from_id === recordId ? r.to_id : r.from_id }));
}

export async function removeLinks(db: ClientBase, place: Place, ids: readonly string[]): Promise<LinkRow[]> {
  if (ids.length === 0) return [];
  const gone = await rows<{ id: string; from_id: string; to_id: string; label_id: string; deleted_at: Date; version: string }>(
    db,
    `UPDATE record_links SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL
     RETURNING id, from_id, to_id, label_id, deleted_at, version`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  return gone.map((r) => ({ id: r.id, fromId: r.from_id, toId: r.to_id, labelId: r.label_id, deletedAt: r.deleted_at.toISOString(), version: Number(r.version) }));
}

export async function addLinks(db: ClientBase, place: Place, links: readonly { fromId: string; toId: string; labelId: string }[]): Promise<LinkRow[]> {
  if (links.length === 0) return [];
  const made = await rows<{ id: string; from_id: string; to_id: string; label_id: string; version: string }>(
    db,
    `INSERT INTO record_links (sub_account_id, account_id, id, from_id, to_id, label_id)
     SELECT $1, $2, x.id, x.from_id, x.to_id, x.label_id FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, from_id uuid, to_id uuid, label_id uuid)
     RETURNING id, from_id, to_id, label_id, version`,
    [place.subAccountId, place.accountId, JSON.stringify(links.map((l) => ({ id: uuidv7(), from_id: l.fromId, to_id: l.toId, label_id: l.labelId })))],
  );
  return made.map((r) => ({ id: r.id, fromId: r.from_id, toId: r.to_id, labelId: r.label_id, deletedAt: null, version: Number(r.version) }));
}
