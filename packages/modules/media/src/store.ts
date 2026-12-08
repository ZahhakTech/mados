// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ChangeLine } from '@mados/outbox';
import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { MediaKind } from './detect.ts';
import type { MediaFile } from './schemas.ts';

export const MODULE = 'media';
export const FILE_KIND = 'media-file';
export const FOLDER_KIND = 'media-folder';
export const OWNER_KIND = 'media-file';
export const TRASH_DAYS = 30;
const DAY_MS = 24 * 3_600_000;

export interface MediaFiles {
  put(db: ClientBase, place: Place, key: string, content: Buffer): Promise<void>;
  get(place: Place, key: string): Promise<Buffer | null>;
}

export interface MediaLinks {
  issue(place: Place, fileId: string): { url: string; expiresAt: string };
  publicUrl(place: Place, fileId: string): string;
  previousPublicUrl?(place: Place, fileId: string): string;
}

export interface Deps {
  files: MediaFiles;
  links: MediaLinks;
  now: () => number;
}

export interface FileRow {
  id: string;
  name: string;
  kind: MediaKind;
  folder_id: string | null;
  file_version: number;
  owned_file_id: string;
  uploaded_by: string;
  row_version: string;
  created_at: Date;
  deleted_at: Date | null;
  purge_at: Date | null;
  purged_at: Date | null;
  content_type: string;
  size: string;
  width: number | null;
  height: number | null;
  storage_key: string;
  versions: number[];
}

export interface FolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  row_version: string;
  deleted_at: Date | null;
}

const FILE_SELECT = `SELECT f.id, f.name, f.kind, f.folder_id, f.file_version, f.owned_file_id, f.uploaded_by, f.version::text AS row_version,
    f.created_at, f.deleted_at, f.purge_at, f.purged_at, v.content_type, v.size::text AS size, v.width, v.height, v.storage_key, f.versions
  FROM media_files f
  JOIN media_file_versions v ON v.sub_account_id = f.sub_account_id AND v.account_id = f.account_id AND v.file_id = f.id AND v.version = f.file_version`;

export function notPurged(at: string): string {
  return `(f.purged_at IS NULL AND (f.purge_at IS NULL OR f.purge_at > ${at}))`;
}

export function nowIso(deps: Deps): string {
  return new Date(deps.now()).toISOString();
}

export async function loadFiles(db: ClientBase, place: Place, ids: readonly string[], now: string, options: { lock?: boolean } = {}): Promise<Map<string, FileRow>> {
  const found = await rows<FileRow>(
    db,
    `${FILE_SELECT} WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id = ANY ($3::uuid[]) AND ${notPurged('$4::timestamptz')}
     ORDER BY f.id ${options.lock ? 'FOR UPDATE OF f' : ''}`,
    [place.subAccountId, place.accountId, [...new Set(ids)], now],
  );
  return new Map(found.map((row) => [row.id, row]));
}

export async function loadFile(db: ClientBase, place: Place, id: string, now: string, options: { lock?: boolean } = {}): Promise<FileRow | null> {
  return (await loadFiles(db, place, [id], now, options)).get(id) ?? null;
}

export async function requireFiles(db: ClientBase, place: Place, ids: readonly string[], now: string): Promise<FileRow[]> {
  const found = await loadFiles(db, place, ids, now, { lock: true });
  const out: FileRow[] = [];
  for (const id of new Set(ids)) {
    const row = found.get(id);
    if (!row) throw notFound();
    out.push(row);
  }
  return out;
}

export async function queryFiles(db: ClientBase, where: string, order: string, params: unknown[], limit: number, offset: number): Promise<FileRow[]> {
  return rows<FileRow>(db, `${FILE_SELECT} WHERE ${where} ORDER BY ${order} LIMIT ${limit + 1} OFFSET ${offset}`, params);
}

export async function loadFolder(db: ClientBase, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<FolderRow | null> {
  const row = await one<FolderRow>(
    db,
    `SELECT id, name, parent_id, version::text AS row_version, deleted_at FROM media_folders
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${options.trash ? '' : 'AND deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ?? null;
}

export async function liveFolder(db: ClientBase, place: Place, id: string, lock = false): Promise<FolderRow> {
  const folder = await loadFolder(db, place, id, { lock });
  if (!folder) throw folderNotFound();
  return folder;
}

export function folderNotFound(): ToolError {
  return new ToolError({ code: 'not_found', message: 'Folder not found: it is missing or was deleted.' });
}

const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);

export function fileOut(deps: Deps, place: Place, row: FileRow): z.output<typeof MediaFile> {
  const live = row.deleted_at === null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    contentType: row.content_type,
    size: Number(row.size),
    width: row.width,
    height: row.height,
    folderId: row.folder_id,
    version: row.file_version,
    uploadedBy: row.uploaded_by,
    thumbnail: live && row.kind === 'image' && RASTER.has(row.content_type) ? deps.links.issue(place, row.owned_file_id) : null,
    publicUrl: deps.links.publicUrl(place, row.owned_file_id),
    createdAt: row.created_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
    purgeAt: row.purge_at?.toISOString() ?? null,
  };
}

export function folderOut(row: FolderRow): { id: string; name: string; parentId: string | null } {
  return { id: row.id, name: row.name, parentId: row.parent_id };
}

export interface FileState {
  name: string;
  folderId: string | null;
  fileVersion: number;
  versions: number[];
  deletedAt: string | null;
  purgeAt: string | null;
}

export function fileState(row: FileRow): FileState {
  return {
    name: row.name,
    folderId: row.folder_id,
    fileVersion: row.file_version,
    versions: row.versions,
    deletedAt: row.deleted_at?.toISOString() ?? null,
    purgeAt: row.purge_at?.toISOString() ?? null,
  };
}

export interface FolderState {
  name: string;
  parentId: string | null;
  deletedAt: string | null;
}

export function folderState(row: FolderRow): FolderState {
  return { name: row.name, parentId: row.parent_id, deletedAt: row.deleted_at?.toISOString() ?? null };
}

async function syncOwned(db: ClientBase, place: Place, id: string, now: string): Promise<void> {
  await db.query(
    `UPDATE owned_files o SET name = f.name, storage_key = v.storage_key, content_type = v.content_type, size = v.size,
       deleted_at = CASE WHEN f.deleted_at IS NULL AND f.purged_at IS NULL THEN NULL ELSE coalesce(o.deleted_at, $4::timestamptz) END,
       version = o.version + 1
     FROM media_files f
     JOIN media_file_versions v ON v.sub_account_id = f.sub_account_id AND v.account_id = f.account_id AND v.file_id = f.id AND v.version = f.file_version
     WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id = $3
       AND o.sub_account_id = f.sub_account_id AND o.account_id = f.account_id AND o.id = f.owned_file_id`,
    [place.subAccountId, place.accountId, id, now],
  );
}

export async function saveFile(db: ClientBase, place: Place, id: string, state: FileState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE media_files SET name = $4, folder_id = $5, file_version = $6, versions = $7, deleted_at = $8, purge_at = $9, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.name, state.folderId, state.fileVersion, [...new Set([...state.versions, state.fileVersion])].sort((a, b) => a - b), state.deletedAt, state.purgeAt],
  );
  if (!row) throw new Error(`media file ${id} vanished during the call`);
  const live = state.deletedAt === null ? [...state.versions, state.fileVersion] : [];
  await db.query(
    `UPDATE media_file_versions SET deleted_at = CASE WHEN version = ANY ($4::int[]) THEN NULL ELSE coalesce(deleted_at, $5::timestamptz) END
     WHERE sub_account_id = $1 AND account_id = $2 AND file_id = $3 AND (deleted_at IS NULL) <> (version = ANY ($4::int[]))`,
    [place.subAccountId, place.accountId, id, live, now],
  );
  await syncOwned(db, place, id, now);
  return Number(row.version);
}

export async function changeFile(context: ToolContext, db: ClientBase, place: Place, row: FileRow, next: Partial<FileState>, now: string): Promise<FileRow> {
  const before = fileState(row);
  const after = { ...before, ...next };
  const version = await saveFile(db, place, row.id, after, now);
  changed(context, FILE_KIND, row.id, { value: before, version: Number(row.row_version) }, { value: after, version });
  const fresh = await loadFiles(db, place, [row.id], '-infinity');
  const out = fresh.get(row.id);
  if (!out) throw new Error(`media file ${row.id} vanished during the call`);
  return out;
}

export async function saveFolder(db: ClientBase, place: Place, id: string, state: FolderState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE media_folders SET name = $4, parent_id = $5, deleted_at = $6, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.name, state.parentId, state.deletedAt],
  );
  if (!row) throw new Error(`media folder ${id} vanished during the call`);
  return Number(row.version);
}

export async function changeFolder(context: ToolContext, db: ClientBase, place: Place, row: FolderRow, next: Partial<FolderState>): Promise<void> {
  const before = folderState(row);
  const after = { ...before, ...next };
  const version = await saveFolder(db, place, row.id, after);
  changed(context, FOLDER_KIND, row.id, { value: before, version: Number(row.row_version) }, { value: after, version });
}

export function purgeAtFrom(now: number): string {
  return new Date(now + TRASH_DAYS * DAY_MS).toISOString();
}

export async function trashFolderTree(db: ClientBase, place: Place, folderId: string, now: string, purgeAt: string): Promise<ChangeLine[]> {
  const folders = await rows<FolderRow>(
    db,
    `WITH RECURSIVE tree AS (
       SELECT id FROM media_folders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL
       UNION ALL
       SELECT c.id FROM media_folders c JOIN tree t ON c.parent_id = t.id WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.deleted_at IS NULL
     )
     SELECT f.id, f.name, f.parent_id, f.version::text AS row_version, f.deleted_at FROM media_folders f
     WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id IN (SELECT id FROM tree) ORDER BY f.id FOR UPDATE`,
    [place.subAccountId, place.accountId, folderId],
  );
  const files = await queryFiles(
    db,
    'f.sub_account_id = $1 AND f.account_id = $2 AND f.deleted_at IS NULL AND f.folder_id = ANY ($3::uuid[])',
    'f.id',
    [place.subAccountId, place.accountId, folders.map((f) => f.id)],
    1_000_000,
    0,
  );
  const lines: ChangeLine[] = [];
  const line = (recordKind: string, recordId: string, before: object, after: object, versionBefore: number, versionAfter: number): ChangeLine => ({
    recordKind,
    recordId,
    before: json(before),
    after: json(after),
    versionBefore,
    versionAfter,
  });
  for (const file of files) {
    const before = fileState(file);
    const after = { ...before, deletedAt: now, purgeAt };
    lines.push(line(FILE_KIND, file.id, before, after, Number(file.row_version), await saveFile(db, place, file.id, after, now)));
  }
  for (const folder of folders) {
    const before = folderState(folder);
    const after = { ...before, deletedAt: now };
    lines.push(line(FOLDER_KIND, folder.id, before, after, Number(folder.row_version), await saveFolder(db, place, folder.id, after)));
  }
  return lines;
}

export function undoTargets(deps: Deps): Readonly<Record<string, RecordUndoTarget>> {
  const right = { module: MODULE, action: 'edit' } as const;
  return {
    [FILE_KIND]: {
      right,
      after: [FOLDER_KIND],
      async lockVersion(db, place, id) {
        const row = await loadFile(db, place, id, nowIso(deps), { lock: true });
        return row ? Number(row.row_version) : null;
      },
      async restore(db, place, id, state) {
        const now = nowIso(deps);
        const row = await loadFile(db, place, id, now, { lock: true });
        if (!row) throw new Error(`media file ${id} is gone`);
        let next: FileState;
        if (state === null) next = { ...fileState(row), deletedAt: row.deleted_at?.toISOString() ?? now, purgeAt: row.purge_at?.toISOString() ?? purgeAtFrom(deps.now()) };
        else {
          next = state as FileState;
          if (next.folderId !== null && !(await loadFolder(db, place, next.folderId))) next = { ...next, folderId: null };
        }
        return { version: await saveFile(db, place, id, next, now) };
      },
    },
    [FOLDER_KIND]: {
      right,
      async lockVersion(db, place, id) {
        const row = await loadFolder(db, place, id, { lock: true, trash: true });
        return row ? Number(row.row_version) : null;
      },
      async restore(db, place, id, state) {
        const row = await loadFolder(db, place, id, { lock: true, trash: true });
        if (!row) throw new Error(`media folder ${id} is gone`);
        if (state === null && row.deleted_at === null) {
          const lines = await trashFolderTree(db, place, id, nowIso(deps), purgeAtFrom(deps.now()));
          const own = lines.find((l) => l.recordKind === FOLDER_KIND && l.recordId === id);
          if (!own) throw new Error(`media folder ${id} vanished during the undo`);
          return { version: own.versionAfter, alsoChanged: lines.filter((l) => l !== own) };
        }
        const next = state === null ? { ...folderState(row), deletedAt: row.deleted_at?.toISOString() ?? nowIso(deps) } : (state as FolderState);
        return { version: await saveFolder(db, place, id, next) };
      },
    },
  };
}

interface TemplatePage {
  templates?: { id: string; name: string; document?: unknown }[];
  cursor?: string | null;
}

const PATH_GOES_ON = /[A-Za-z0-9\-._~%/]/;

function places(text: string, url: string): boolean {
  for (let at = text.indexOf(url); at !== -1; at = text.indexOf(url, at + 1)) {
    const next = text.charAt(at + url.length);
    if (next === '' || !PATH_GOES_ON.test(next)) return true;
  }
  return false;
}

function holds(value: unknown, url: string): boolean {
  if (typeof value === 'string') return places(value, url);
  if (Array.isArray(value)) return value.some((item) => holds(item, url));
  if (value !== null && typeof value === 'object') return Object.values(value).some((item) => holds(item, url));
  return false;
}

export async function usedIn(context: ToolContext, publicUrls: readonly string[]): Promise<{ kind: string; id: string; name: string }[]> {
  const out: { kind: string; id: string; name: string }[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 100; pages++) {
    const result = await context.tools.call('email-templates.list', { limit: 200, ...(cursor ? { cursor } : {}) });
    if (!result.ok) break;
    const page = result.data as TemplatePage;
    for (const template of page.templates ?? []) if (publicUrls.some(url => holds(template.document, url))) out.push({ kind: 'email-template', id: template.id, name: template.name });
    cursor = page.cursor ?? null;
    if (!cursor) break;
  }
  return out;
}
