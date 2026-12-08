// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7, type RoleAction, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { rows, type Place } from './util.ts';

export interface FilePut {
  put(db: ClientBase, place: Place, key: string, content: Buffer): Promise<void>;
}

export async function addRecordFile(
  db: ClientBase,
  place: Place,
  store: FilePut,
  file: { recordId: string; name: string; contentType: string; content: Buffer; createdBy: { kind: string; id: string } },
): Promise<{ id: string; version: number }> {
  const id = uuidv7();
  const key = `${place.subAccountId}/${file.recordId}/${id}`;
  await store.put(db, place, key, file.content);
  const [row] = await rows<{ version: string }>(
    db,
    `INSERT INTO record_files (sub_account_id, account_id, id, record_id, name, content_type, size, storage_key, created_by_kind, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING version`,
    [place.subAccountId, place.accountId, id, file.recordId, file.name.slice(0, 255), file.contentType, file.content.length, key, file.createdBy.kind, file.createdBy.id],
  );
  return { id, version: Number(row?.version ?? 1) };
}

export interface Attachments {
  notes: string[];
  links: { id: string; side: 'from' | 'to' }[];
  files: string[];
  notesWere?: string[];
}

export function attachedAcross(before: Attachments, after: Attachments): { before: Attachments; after: Attachments } {
  return { before: { ...before, notesWere: after.notes }, after: { ...after, notesWere: before.notes } };
}

export async function attachmentsOf(db: ClientBase, place: Place, recordId: string, options: { trashedNotes?: boolean } = {}): Promise<Attachments> {
  const args = [place.subAccountId, place.accountId, recordId];
  const notes = await rows<{ id: string }>(
    db,
    `SELECT rn.note_id AS id FROM record_note_records rn
     JOIN record_notes n ON n.sub_account_id = rn.sub_account_id AND n.account_id = rn.account_id AND n.id = rn.note_id${options.trashedNotes === true ? '' : ' AND n.deleted_at IS NULL'}
     WHERE rn.sub_account_id = $1 AND rn.account_id = $2 AND rn.record_id = $3 ORDER BY 1`,
    args,
  );
  const links = await rows<{ id: string; side: 'from' | 'to' }>(
    db,
    `SELECT id, CASE WHEN from_id = $3 THEN 'from' ELSE 'to' END AS side FROM record_links
     WHERE sub_account_id = $1 AND account_id = $2 AND (from_id = $3 OR to_id = $3) AND deleted_at IS NULL ORDER BY 1`,
    args,
  );
  const files = await rows<{ id: string }>(
    db,
    `SELECT id FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL ORDER BY 1`,
    args,
  );
  return { notes: notes.map((r) => r.id), links: links.map((r) => ({ id: r.id, side: r.side })), files: files.map((r) => r.id) };
}

export async function linkedRecords(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, { kind: string; id: string }[]>> {
  const out = new Map<string, { kind: string; id: string }[]>();
  if (ids.length === 0) return out;
  const found = await rows<{ record_id: string; other_id: string; other_kind: string }>(
    db,
    `SELECT x.record_id, o.id AS other_id, o.kind AS other_kind
       FROM record_links l
       CROSS JOIN LATERAL (VALUES (l.from_id, l.to_id), (l.to_id, l.from_id)) AS x(record_id, other)
       JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id AND o.id = x.other AND o.deleted_at IS NULL
      WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND x.record_id = ANY ($3::uuid[])
        AND (l.from_id = ANY ($3::uuid[]) OR l.to_id = ANY ($3::uuid[]))
      ORDER BY l.created_at, l.id`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of found) out.set(row.record_id, [...(out.get(row.record_id) ?? []), { kind: row.other_kind, id: row.other_id }]);
  return out;
}

export async function automaticLabel(db: ClientBase, place: Place, first: string, second: string): Promise<{ id: string; firstIsFrom: boolean } | null> {
  const [found] = await rows<{ id: string; from_kind: string }>(
    db,
    `SELECT id, from_kind FROM link_labels WHERE sub_account_id = $1 AND account_id = $2 AND automatic AND deleted_at IS NULL
        AND ((from_kind = $3 AND to_kind = $4) OR (from_kind = $4 AND to_kind = $3))
      ORDER BY (from_kind = $3) DESC, id LIMIT 1`,
    [place.subAccountId, place.accountId, first, second],
  );
  return found ? { id: found.id, firstIsFrom: found.from_kind === first } : null;
}

export interface FileOwner {
  canOpen(context: ToolContext, place: Place, ownerId: string, fileId?: string): Promise<boolean>;
  right?: { module: string; action: RoleAction };
}

export async function addOwnedFile(
  db: ClientBase,
  place: Place,
  store: FilePut,
  file: { ownerKind: string; ownerId: string; name: string; contentType: string; content: Buffer; createdBy: { kind: string; id: string } },
): Promise<{ id: string; version: number }> {
  const id = uuidv7();
  const key = `${place.subAccountId}/${file.ownerKind}/${file.ownerId}/${id}`;
  await store.put(db, place, key, file.content);
  const [row] = await rows<{ version: string }>(
    db,
    `INSERT INTO owned_files (sub_account_id, account_id, id, owner_kind, owner_id, name, content_type, size, storage_key, created_by_kind, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING version`,
    [place.subAccountId, place.accountId, id, file.ownerKind, file.ownerId, file.name.slice(0, 255), file.contentType, file.content.length, key, file.createdBy.kind, file.createdBy.id],
  );
  return { id, version: Number(row?.version ?? 1) };
}

export async function moveAttachments(db: ClientBase, place: Place, fromId: string, toId: string): Promise<{ notes: number; links: number; files: number }> {
  const from = await attachmentsOf(db, place, fromId);
  const args = [place.subAccountId, place.accountId, fromId, toId];
  await db.query(
    `INSERT INTO record_note_records (sub_account_id, account_id, note_id, record_id)
     SELECT sub_account_id, account_id, note_id, $4 FROM record_note_records WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3
     ON CONFLICT DO NOTHING`,
    args,
  );
  await db.query('DELETE FROM record_note_records WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3', args.slice(0, 3));
  const primaries = await rows<{ id: string }>(
    db,
    `SELECT id FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
       AND ((primary_from AND from_id = $3 AND to_id <> $4) OR (primary_to AND to_id = $3 AND from_id <> $4))`,
    args,
  );
  const fromLinks = await db.query(
    `UPDATE record_links SET from_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND from_id = $3 AND to_id <> $4 AND deleted_at IS NULL`,
    args,
  );
  const toLinks = await db.query(
    `UPDATE record_links SET to_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND to_id = $3 AND from_id <> $4 AND deleted_at IS NULL`,
    args,
  );
  await db.query(
    `UPDATE record_links l SET primary_from = l.primary_from AND l.from_id <> $3, primary_to = l.primary_to AND l.to_id <> $3, version = l.version + 1
     FROM records o
     WHERE l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND l.id = ANY ($4::uuid[])
       AND o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id AND o.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END
       AND EXISTS (
         SELECT 1 FROM record_links p JOIN records po ON po.sub_account_id = p.sub_account_id AND po.account_id = p.account_id
           AND po.id = CASE WHEN p.from_id = $3 THEN p.to_id ELSE p.from_id END
         WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL AND NOT (p.id = ANY ($4::uuid[])) AND po.kind = o.kind
           AND ((p.primary_from AND p.from_id = $3) OR (p.primary_to AND p.to_id = $3)))`,
    [place.subAccountId, place.accountId, toId, primaries.map((p) => p.id)],
  );
  await db.query(`UPDATE record_files SET record_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL`, args);
  return { notes: from.notes.length, links: (fromLinks.rowCount ?? 0) + (toLinks.rowCount ?? 0), files: from.files.length };
}

export async function eraseShared(db: ClientBase, place: Place, recordId: string): Promise<{ objectIds: string[]; version: number }> {
  const args = [place.subAccountId, place.accountId, recordId];
  const before = await attachmentsOf(db, place, recordId);
  await db.query(`UPDATE record_state SET owner_id = NULL, fields = '{}', updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3`, args);
  await db.query('DELETE FROM custom_field_index WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3', args);
  await db.query('DELETE FROM record_followers WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3', args);
  await db.query('DELETE FROM record_tags WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3', args);
  await db.query('UPDATE record_links SET deleted_at = coalesce(deleted_at, now()), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND (from_id = $3 OR to_id = $3)', args);
  const files = await rows<{ id: string; storage_key: string }>(
    db,
    `UPDATE record_files SET name = 'erased', deleted_at = coalesce(deleted_at, now()), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 RETURNING id, storage_key`,
    args,
  );
  if (files.length) {
    await db.query(`UPDATE record_file_blobs SET content = '\\x'::bytea WHERE sub_account_id = $1 AND account_id = $2 AND storage_key = ANY ($3::text[])`, [
      place.subAccountId,
      place.accountId,
      files.map((f) => f.storage_key),
    ]);
  }
  const notes = await rows<{ note_id: string }>(db, 'DELETE FROM record_note_records WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 RETURNING note_id', args);
  const lonely = await rows<{ id: string }>(
    db,
    `UPDATE record_notes n SET body = '', deleted_at = coalesce(n.deleted_at, now()), version = n.version + 1
     WHERE n.sub_account_id = $1 AND n.account_id = $2 AND n.id = ANY ($3::uuid[])
       AND NOT EXISTS (SELECT 1 FROM record_note_records o WHERE o.sub_account_id = n.sub_account_id AND o.account_id = n.account_id AND o.note_id = n.id)
     RETURNING n.id`,
    [place.subAccountId, place.accountId, notes.map((n) => n.note_id)],
  );
  const [row] = await rows<{ version: string }>(
    db,
    `UPDATE records SET deleted_at = coalesce(deleted_at, now()), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    args,
  );
  return { objectIds: [...new Set([...lonely.map((n) => n.id), ...files.map((f) => f.id), ...before.files])], version: Number(row?.version ?? 0) };
}

export async function setAttachments(db: ClientBase, place: Place, recordId: string, wanted: Attachments): Promise<void> {
  const args = [place.subAccountId, place.accountId, recordId];
  if (wanted.notesWere === undefined) {
    await db.query(
      'DELETE FROM record_note_records WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND NOT (note_id = ANY ($4::uuid[]))',
      [...args, wanted.notes],
    );
  } else {
    const gone = wanted.notesWere.filter((id) => !wanted.notes.includes(id));
    if (gone.length) {
      await db.query('DELETE FROM record_note_records WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND note_id = ANY ($4::uuid[])', [...args, gone]);
    }
  }
  if (wanted.notes.length) {
    await db.query(
      `INSERT INTO record_note_records (sub_account_id, account_id, note_id, record_id)
       SELECT $1, $2, n.id, $3 FROM record_notes n WHERE n.sub_account_id = $1 AND n.account_id = $2 AND n.id = ANY ($4::uuid[])
       ON CONFLICT DO NOTHING`,
      [...args, wanted.notes],
    );
  }
  const ends = (side: 'from' | 'to') => wanted.links.filter((l) => l.side === side).map((l) => l.id);
  await db.query(
    `UPDATE record_links SET from_id = $3 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($4::uuid[]) AND to_id <> $3 AND from_id <> $3`,
    [...args, ends('from')],
  );
  await db.query(
    `UPDATE record_links SET to_id = $3 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($4::uuid[]) AND from_id <> $3 AND to_id <> $3`,
    [...args, ends('to')],
  );
  await db.query(`UPDATE record_files SET record_id = $3 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($4::uuid[]) AND record_id <> $3`, [
    ...args,
    wanted.files,
  ]);
}
