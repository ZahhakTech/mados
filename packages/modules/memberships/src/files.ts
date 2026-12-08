// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { hiddenFileFields, json, notFound, one, rows, type FileOwner, type Place, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { isMember, memberRow } from './members.ts';
import { partOn, portalOfPlace } from './portal.ts';

export const SHARE_LINE = 'membership-file-share';
export const SHARE_OWNER = 'membership-share';

export interface ShareRow {
  id: string;
  batch_id: string;
  contact_id: string;
  kind: 'file' | 'folder';
  target_id: string;
  name: string;
  files: { id: string; source: string; folder: string | null }[];
  created_at: Date;
  deleted_at: Date | null;
  version: string;
}

const COLUMNS = 's.id, s.batch_id, s.contact_id, s.kind, s.target_id, s.name, s.files, s.created_at, s.deleted_at, s.version';

export async function liveShares(db: ClientBase, place: Place, contactId: string, lock = false): Promise<ShareRow[]> {
  return rows<ShareRow>(
    db,
    `SELECT ${COLUMNS} FROM membership_file_shares s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.contact_id = $3 AND s.deleted_at IS NULL ORDER BY s.created_at, s.id ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, contactId],
  );
}

const shareState = (s: ShareRow) => ({ contactId: s.contact_id, kind: s.kind, targetId: s.target_id, name: s.name, deletedAt: s.deleted_at?.toISOString() ?? null });

export function logShare(context: ToolContext, before: ShareRow | null, after: ShareRow): void {
  context.activity.change({
    recordKind: SHARE_LINE,
    recordId: after.id,
    before: before === null ? null : json(shareState(before)),
    after: json(shareState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export async function fileRecord(db: ClientBase, place: Place, kind: 'file' | 'folder', id: string): Promise<string | null> {
  const table = kind === 'file' ? 'record_files' : 'record_file_folders';
  const found = await one<{ record_id: string }>(db, `SELECT record_id FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL`, [place.subAccountId, place.accountId, id]);
  return found?.record_id ?? null;
}

export async function contactFile(db: ClientBase, place: Place, contactId: string, kind: 'file' | 'folder', id: string): Promise<{ id: string; name: string } | null> {
  const table = kind === 'file' ? 'record_files' : 'record_file_folders';
  const found = await one<{ id: string; name: string }>(
    db,
    `SELECT id, name FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND id = $4 AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, contactId, id],
  );
  return found ?? null;
}

async function filesCovered(db: ClientBase, place: Place, share: Pick<ShareRow, 'contact_id' | 'kind' | 'target_id'>) {
  return rows<{ id: string; name: string; content_type: string; size: string; storage_key: string; folder: string | null }>(
    db,
    share.kind === 'file'
      ? `SELECT f.id, f.name, f.content_type, f.size, f.storage_key, NULL::text AS folder FROM record_files f
          WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.record_id = $3 AND f.id = $4 AND f.deleted_at IS NULL`
      : `WITH RECURSIVE inside AS (
           SELECT d.id, d.name::text AS path FROM record_file_folders d WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.record_id = $3 AND d.id = $4 AND d.deleted_at IS NULL
           UNION ALL
           SELECT d.id, inside.path || ' / ' || d.name FROM record_file_folders d JOIN inside ON d.parent_id = inside.id
            WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.record_id = $3 AND d.deleted_at IS NULL
         )
         SELECT f.id, f.name, f.content_type, f.size, f.storage_key, inside.path AS folder FROM record_files f JOIN inside ON f.folder_id = inside.id
          WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.record_id = $3 AND f.deleted_at IS NULL ORDER BY inside.path, f.name, f.id`,
    [place.subAccountId, place.accountId, share.contact_id, share.target_id],
  );
}

export async function insertShare(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  init: { batchId: string | null; contactId: string; kind: 'file' | 'folder'; targetId: string; name: string; sharedBy: unknown },
): Promise<ShareRow> {
  const id = uuidv7();
  const at = new Date(context.now());
  const row = await one<ShareRow>(
    db,
    `INSERT INTO membership_file_shares AS s (sub_account_id, account_id, id, batch_id, contact_id, kind, target_id, name, shared_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, id, init.batchId ?? id, init.contactId, init.kind, init.targetId, init.name, JSON.stringify(init.sharedBy), at],
  );
  if (!row) throw new Error('a file share came back empty');
  const files: ShareRow['files'] = [];
  for (const f of await filesCovered(db, place, row)) {
    const owned = uuidv7();
    await db.query(
      `INSERT INTO owned_files (sub_account_id, account_id, id, owner_kind, owner_id, name, content_type, size, storage_key, created_by_kind, created_by_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [place.subAccountId, place.accountId, owned, SHARE_OWNER, row.id, f.name, f.content_type, f.size, f.storage_key, context.tenant.principal.kind, context.tenant.principal.id, at],
    );
    files.push({ id: owned, source: f.id, folder: f.folder });
  }
  const made = files.length
    ? await one<ShareRow>(db, `UPDATE membership_file_shares s SET files = $4::jsonb WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.id = $3 RETURNING ${COLUMNS}`, [
        place.subAccountId,
        place.accountId,
        row.id,
        JSON.stringify(files),
      ])
    : row;
  if (!made) throw notFound();
  logShare(context, null, made);
  return made;
}

export async function endShare(context: ToolContext, db: ClientBase, place: Place, share: ShareRow): Promise<ShareRow> {
  const at = new Date(context.now());
  const after = await one<ShareRow>(
    db,
    `UPDATE membership_file_shares s SET deleted_at = $4, version = version + 1 WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, share.id, at],
  );
  if (!after) throw notFound();
  await setOwnedGone(db, place, share.id, at);
  logShare(context, share, after);
  return after;
}

async function setOwnedGone(db: ClientBase, place: Place, shareId: string, at: Date | 'now' | null): Promise<void> {
  if (at === null) {
    await db.query('UPDATE owned_files SET deleted_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND owner_kind = $3 AND owner_id = $4 AND deleted_at IS NOT NULL', [
      place.subAccountId,
      place.accountId,
      SHARE_OWNER,
      shareId,
    ]);
    return;
  }
  await db.query(
    'UPDATE owned_files SET deleted_at = coalesce($5::timestamptz, now()), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND owner_kind = $3 AND owner_id = $4 AND deleted_at IS NULL',
    [place.subAccountId, place.accountId, SHARE_OWNER, shareId, at === 'now' ? null : at],
  );
}

export interface SharedFile {
  id: string;
  shareId: string;
  sourceFileId: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  folder: string | null;
}

export async function sharedFiles(db: ClientBase, place: Place, contactId: string): Promise<SharedFile[]> {
  const found = await rows<{ id: string; owner_id: string; name: string; content_type: string; size: string; source: string | null; folder: string | null }>(
    db,
    `SELECT o.id, o.owner_id, o.name, o.content_type, o.size, f.source, f.folder FROM membership_file_shares s
       CROSS JOIN LATERAL jsonb_to_recordset(s.files) AS f(id uuid, source text, folder text)
       JOIN owned_files o ON o.sub_account_id = s.sub_account_id AND o.account_id = s.account_id AND o.id = f.id AND o.owner_kind = $3 AND o.owner_id = s.id AND o.deleted_at IS NULL
      WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.contact_id = $4 AND s.deleted_at IS NULL
      ORDER BY s.created_at, s.id, f.folder NULLS FIRST, o.name, o.id`,
    [place.subAccountId, place.accountId, SHARE_OWNER, contactId],
  );
  return found.map((f) => ({ id: f.id, shareId: f.owner_id, sourceFileId: f.source ?? '', name: f.name, contentType: f.content_type, sizeBytes: Number(f.size), folder: f.folder }));
}

export async function hiddenSources(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[]): Promise<Set<string>> {
  const named = ids.filter((id) => id !== '');
  const hidden = named.length === 0 ? new Set<string>() : await hiddenFileFields(context, place, 'contact');
  if (hidden.size === 0) return new Set();
  const found = await rows<{ id: string; field_id: string | null }>(db, 'SELECT id, field_id FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
    place.subAccountId,
    place.accountId,
    named,
  ]);
  return new Set(found.filter((f) => f.field_id !== null && hidden.has(f.field_id)).map((f) => f.id));
}

export function shareFileOwner(canSeeContact: (context: ToolContext, place: Place, contactId: string) => Promise<boolean>): FileOwner {
  return {
    async canOpen(context, place, ownerId, fileId) {
      const db = context.db;
      if (!db) return false;
      const share = await one<{ contact_id: string; files: ShareRow['files'] }>(db, 'SELECT contact_id, files FROM membership_file_shares WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
        ownerId,
      ]);
      if (!share) return false;
      const principal = context.tenant.principal;
      if (principal.kind === 'member') {
        if (principal.id !== share.contact_id || !isMember(await memberRow(db, place, share.contact_id))) return false;
        const portal = await portalOfPlace(db, place);
        return portal.settings.enabled && portal.published && partOn(portal, 'files');
      }
      if (!(await canSeeContact(context, place, share.contact_id))) return false;
      const source = share.files.find((f) => f.id.toLowerCase() === fileId?.toLowerCase())?.source;
      return source !== undefined && !(await hiddenSources(context, db, place, [source])).has(source);
    },
  };
}

export const shareUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_file_shares WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as { deletedAt?: string | null } | null;
    const ended = s === null || s.deletedAt != null;
    const row = await one<{ version: string }>(
      db,
      `UPDATE membership_file_shares SET deleted_at = ${ended ? 'coalesce(deleted_at, now())' : 'NULL'}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
      [place.subAccountId, place.accountId, id],
    );
    if (!row) throw notFound();
    await setOwnedGone(db, place, id, ended ? 'now' : null);
    return { version: Number(row.version) };
  },
};
