// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { rightInWords, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changed, dbOf, EXAMPLE_ID, forbidden, mayDo, PRINCIPALS, hiddenFileFields, Id, invalid, iso, loadField, notFound, one, type Place, placeOf, type RecordInfo, recordLines, recordTool, requireKindRight, rows, saveStates, stateOf, kept, visibleRecord } from '@mados/record-core';
import { FileFolder, RecordFile } from '../schemas.ts';
import { base64Size, FILE_SIZE_LIMIT_BYTES } from '../files.ts';
import type { Records } from '../types.ts';
import { databaseNow } from '@mados/db';
import { BoundedInstant } from '@mados/shared/local-time';

export interface FileRow {
  id: string;
  recordId: string;
  name: string;
  contentType: string;
  size: number;
  folderId: string | null;
  fieldId: string | null;
  noteId: string | null;
  createdAt: string;
  deletedAt: string | null;
  version: number;
}

interface Row {
  id: string;
  record_id: string;
  name: string;
  content_type: string;
  size: string;
  folder_id: string | null;
  field_id: string | null;
  note_id: string | null;
  created_at: Date;
  deleted_at: Date | null;
  version: string;
}

const COLUMNS = 'id, record_id, name, content_type, size, folder_id, field_id, note_id, created_at, deleted_at, version';

const toFile = (row: Row): FileRow => ({
  id: row.id,
  recordId: row.record_id,
  name: row.name,
  contentType: row.content_type,
  size: Number(row.size),
  folderId: row.folder_id,
  fieldId: row.field_id,
  noteId: row.note_id,
  createdAt: row.created_at.toISOString(),
  deletedAt: iso(row.deleted_at),
  version: Number(row.version),
});

export const fileOut = (f: FileRow) => ({
  id: f.id,
  recordId: f.recordId,
  name: f.name,
  contentType: f.contentType,
  size: f.size,
  folderId: f.folderId,
  fieldId: f.fieldId,
  deletedAt: f.deletedAt,
});

const fileSnapshot = (f: FileRow) => ({ ...fileOut(f), noteId: f.noteId });

export function logFile(context: ToolContext, before: FileRow | null, after: FileRow): void {
  changed(context, 'file', after.id, before && { value: fileSnapshot(before), version: before.version }, { value: fileSnapshot(after), version: after.version });
}

export async function loadFile(db: ClientBase, place: Place, id: string, lock = false): Promise<FileRow | null> {
  const row = await one<Row>(db, `SELECT ${COLUMNS} FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? toFile(row) : null;
}

export async function filesOfNotes(db: ClientBase, place: Place, noteIds: readonly string[]): Promise<FileRow[]> {
  if (noteIds.length === 0) return [];
  return (
    await rows<Row>(db, `SELECT ${COLUMNS} FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND note_id = ANY ($3::uuid[]) ORDER BY created_at, id`, [
      place.subAccountId,
      place.accountId,
      [...noteIds],
    ])
  ).map(toFile);
}

export function checkSize(contentBase64: string, path: string): Buffer {
  if (base64Size(contentBase64) > FILE_SIZE_LIMIT_BYTES) {
    throw invalid(path, `A file may hold at most ${FILE_SIZE_LIMIT_BYTES / 1024 / 1024} MB.`);
  }
  return Buffer.from(contentBase64, 'base64');
}

export async function saveFile(
  records: Records,
  db: ClientBase,
  place: Place,
  context: ToolContext,
  record: RecordInfo,
  file: { name: string; contentType: string; content: Buffer; folderId?: string | null; fieldId?: string | null; noteId?: string | null },
): Promise<FileRow> {
  const id = uuidv7();
  const key = `${place.subAccountId}/${record.id}/${id}`;
  await records.files.put(db, place, key, file.content);
  const made = await one<Row>(
    db,
    `INSERT INTO record_files (sub_account_id, account_id, id, record_id, name, content_type, size, folder_id, field_id, note_id, storage_key,
       created_by_kind, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${COLUMNS}`,
    [
      place.subAccountId,
      place.accountId,
      id,
      record.id,
      file.name.slice(0, 255),
      file.contentType,
      file.content.length,
      file.folderId ?? null,
      file.fieldId ?? null,
      file.noteId ?? null,
      key,
      context.tenant.principal.kind,
      context.tenant.principal.id,
    ],
  );
  const saved = toFile(made as Row);
  logFile(context, null, saved);
  return saved;
}

export interface FolderRow {
  id: string;
  recordId: string;
  name: string;
  parentId: string | null;
  deletedAt: string | null;
  version: number;
}

interface FolderDbRow {
  id: string;
  record_id: string;
  name: string;
  parent_id: string | null;
  deleted_at: Date | null;
  version: string;
}

const FOLDER_COLUMNS = 'id, record_id, name, parent_id, deleted_at, version';
const toFolder = (r: FolderDbRow): FolderRow => ({ id: r.id, recordId: r.record_id, name: r.name, parentId: r.parent_id, deletedAt: iso(r.deleted_at), version: Number(r.version) });
const folderOut = (f: FolderRow) => ({ id: f.id, recordId: f.recordId, name: f.name, parentId: f.parentId });
const folderSnapshot = (f: FolderRow) => ({ ...folderOut(f), deletedAt: f.deletedAt });

function logFolder(context: ToolContext, before: FolderRow | null, after: FolderRow): void {
  changed(context, 'file-folder', after.id, before && { value: folderSnapshot(before), version: before.version }, { value: folderSnapshot(after), version: after.version });
}

async function loadFolder(db: ClientBase, place: Place, id: string, lock = false): Promise<FolderRow | null> {
  const row = await one<FolderDbRow>(
    db,
    `SELECT ${FOLDER_COLUMNS} FROM record_file_folders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ? toFolder(row) : null;
}

async function folderOf(db: ClientBase, place: Place, recordId: string, id: string, path: string): Promise<FolderRow> {
  const folder = await loadFolder(db, place, id);
  if (!folder || folder.deletedAt !== null || folder.recordId !== recordId) throw invalid(path, "There is no such folder in this Record's files.");
  return folder;
}

async function folderNameFree(db: ClientBase, place: Place, recordId: string, parentId: string | null, name: string, except: string | null): Promise<void> {
  const clash = await one<{ id: string; name: string }>(
    db,
    `SELECT id, name FROM record_file_folders WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND parent_id IS NOT DISTINCT FROM $4
       AND lower(name) = lower($5) AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, recordId, parentId, name],
  );
  if (clash && clash.id !== except) throw invalid('name', `A folder named "${clash.name}" is already there.`);
}

async function visibleFile(context: ToolContext, place: Place, fileId: string, lock = false): Promise<{ file: FileRow; record: RecordInfo }> {
  const file = await loadFile(context.db as ClientBase, place, fileId, lock);
  if (!file || file.deletedAt !== null) throw notFound();
  const record = await visibleRecord(context, place, file.recordId, { lock });
  if (file.fieldId !== null && (await hiddenFileFields(context, place, record.kind)).has(file.fieldId)) throw notFound();
  if (file.noteId !== null && !(await mayDo(context, place, 'notes', 'view'))) throw notFound();
  return { file, record };
}

async function setFileColumns(db: ClientBase, place: Place, id: string, folderId: string | null, deletedAt: string | null): Promise<FileRow> {
  const saved = await one<Row>(
    db,
    `UPDATE record_files SET folder_id = $4, deleted_at = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, id, folderId, deletedAt],
  );
  return toFile(saved as Row);
}

export function fileTools(records: Records): AnyTool[] {
  const EDIT = { module: 'contacts', action: 'edit' } as const;

  const upload = recordTool({
    name: 'records.files.upload',
    title: 'Upload a file to a Record',
    description: `Uploads a file (at most ${FILE_SIZE_LIMIT_BYTES / 1024 / 1024} MB) to a Record, optionally into one of its folders or into one of its file custom fields.`,
    input: z.object({
      recordId: Id,
      name: z.string().min(1),
      contentType: z.string().trim().min(1),
      contentBase64: z.string(),
      folderId: Id.optional(),
      fieldId: Id.optional(),
    }),
    output: RecordFile,
    tables: ['record_files', 'record_file_blobs', 'record_state'],
    actionClass: 'reversible',
    permission: EDIT,
    examples: [{ recordId: EXAMPLE_ID, name: 'brief.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const content = checkSize(input.contentBase64, 'contentBase64');
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      if (input.folderId !== undefined) await folderOf(db, place, record.id, input.folderId, 'folderId');
      if (input.fieldId !== undefined) {
        const def = await loadField(db, place, input.fieldId);
        if (!def || def.deletedAt !== null || def.kind !== record.kind || def.type !== 'file' || (await hiddenFileFields(context, place, record.kind)).has(def.id)) {
          throw invalid('fieldId', 'There is no file field of this kind with that id.');
        }
      }
      const file = await saveFile(records, db, place, context, record, {
        name: input.name,
        contentType: input.contentType,
        content,
        folderId: input.folderId ?? null,
        fieldId: input.fieldId ?? null,
      });
      if (input.fieldId !== undefined) {
        const next = stateOf(record);
        next.fields = { ...next.fields, [input.fieldId]: file.id };
        recordLines(context, await saveStates(db, place, [{ record, next }], (kind) => records.defs(db, place, kind)));
      }
      return fileOut(file);
    },
  });

  const link = recordTool({
    name: 'records.files.link',
    title: 'Open a file',
    description:
      "A short-lived link (at most 15 minutes) to one file, on the file host, issued after checking that the caller may see its Record, or, for a file of another object (an import's rejected rows, an export), that object.",
    input: z.object({ fileId: Id }),
    output: z.object({ url: z.url(), expiresAt: BoundedInstant }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ fileId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      if (!(await loadFile(db, place, input.fileId))) {
        const owned = await one<{ owner_kind: string; owner_id: string }>(
          db,
          'SELECT owner_kind, owner_id FROM owned_files WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
          [place.subAccountId, place.accountId, input.fileId],
        );
        const owner = owned ? records.fileOwners[owned.owner_kind] : undefined;
        if (!owned || !owner || !(await owner.canOpen(context, place, owned.owner_id, input.fileId))) throw notFound();
        if (owner.right && !(await mayDo(context, place, owner.right.module, owner.right.action))) {
          throw forbidden(`Your Role does not allow you to ${rightInWords(owner.right.module, owner.right.action)}, which opening this file needs.`);
        }
        return records.links.issue(place, input.fileId);
      }
      const { file } = await visibleFile(context, place, input.fileId);
      return records.links.issue(place, file.id);
    },
  });

  const remove = recordTool({
    name: 'records.files.delete',
    title: 'Delete a file',
    description: 'Moves a file to the trash, where it can be restored for 30 days.',
    input: z.object({ fileId: Id }),
    output: RecordFile,
    tables: ['record_files'],
    actionClass: 'reversible',
    permission: EDIT,
    examples: [{ fileId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { file, record } = await visibleFile(context, place, input.fileId, true);
      await requireKindRight(context, place, record.kind, 'edit');
      const after = await setFileColumns(db, place, file.id, file.folderId, (await databaseNow(db)).toISOString());
      logFile(context, file, after);
      return fileOut(after);
    },
  });

  const list = recordTool({
    name: 'records.files.list',
    title: "List a Record's files",
    description: "A Record's files and file folders, out of the trash.",
    input: z.object({ recordId: Id }),
    output: z.object({ files: z.array(RecordFile), folders: z.array(FileFolder) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const record = await visibleRecord(context, place, input.recordId);
      const files = await rows<Row>(
        db,
        `SELECT ${COLUMNS} FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL ORDER BY created_at, id`,
        [place.subAccountId, place.accountId, record.id],
      );
      const folders = await rows<FolderDbRow>(
        db,
        `SELECT ${FOLDER_COLUMNS} FROM record_file_folders WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL ORDER BY lower(name)`,
        [place.subAccountId, place.accountId, record.id],
      );
      const hidden = await hiddenFileFields(context, place, record.kind);
      const notes = await mayDo(context, place, 'notes', 'view');
      return { files: files.map(toFile).filter((f) => (f.fieldId === null || !hidden.has(f.fieldId)) && (notes || f.noteId === null)).map(fileOut), folders: folders.map((r) => folderOut(toFolder(r))) };
    },
  });

  const content = recordTool({
    name: 'records.files.content',
    title: "Read a Record file's bytes",
    description: "The bytes of a file on a Record the caller sees, for a tool that works on them (an AI agent reading a photo the Contact sent); it runs only inside those tools. A file in the trash is not found.",
    input: z.object({ fileId: Id }),
    output: z.object({ id: Id, name: z.string(), contentType: z.string(), size: z.number().int().nonnegative(), contentBase64: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    principals: [...PRINCIPALS, 'live-ai-agent'],
    nestedIn: ['live-ai-agents.turns.run', 'ai.generate'],
    examples: [{ fileId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { file } = await visibleFile(context, place, input.fileId);
      const key = await one<{ storage_key: string }>(dbOf(context), 'SELECT storage_key FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, file.id]);
      const bytes = key ? await records.files.get(place, key.storage_key) : null;
      if (bytes === null) throw notFound();
      return { id: file.id, name: file.name, contentType: file.contentType, size: bytes.length, contentBase64: bytes.toString('base64') };
    },
  });

  const folderCreate = recordTool({
    name: 'records.files.folders.create',
    title: 'Add a file folder',
    description: "Adds a folder to a Record's files, at the top or inside another folder.",
    input: z.object({ recordId: Id, name: z.string().trim().min(1), parentId: Id.optional() }),
    output: FileFolder,
    tables: ['record_file_folders'],
    actionClass: 'reversible',
    permission: EDIT,
    examples: [{ recordId: EXAMPLE_ID, name: 'Contracts' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      const parentId = input.parentId === undefined ? null : (await folderOf(db, place, record.id, input.parentId, 'parentId')).id;
      await folderNameFree(db, place, record.id, parentId, input.name, null);
      const made = await one<FolderDbRow>(
        db,
        `INSERT INTO record_file_folders (sub_account_id, account_id, id, record_id, name, parent_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${FOLDER_COLUMNS}`,
        [place.subAccountId, place.accountId, uuidv7(), record.id, input.name, parentId],
      );
      const folder = toFolder(made as FolderDbRow);
      logFolder(context, null, folder);
      return folderOut(folder);
    },
  });

  const lockFolder = async (context: ToolContext, place: Place, id: string) => {
    const folder = await loadFolder(context.db as ClientBase, place, id, true);
    if (!folder || folder.deletedAt !== null) throw notFound();
    const record = await visibleRecord(context, place, folder.recordId, { lock: true });
    await requireKindRight(context, place, record.kind, 'edit');
    return folder;
  };

  const folderUpdate = recordTool({
    name: 'records.files.folders.update',
    title: 'Change a file folder',
    description: 'Renames a file folder or moves it into another folder of the same Record (null: to the top).',
    input: z.object({ id: Id, name: z.string().trim().min(1).optional(), parentId: Id.nullable().optional() }),
    output: FileFolder,
    tables: ['record_file_folders'],
    actionClass: 'reversible',
    permission: EDIT,
    examples: [{ id: EXAMPLE_ID, name: 'Signed contracts' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await lockFolder(context, place, input.id);
      let parentId = before.parentId;
      if (input.parentId !== undefined) {
        parentId = input.parentId === null ? null : (await folderOf(db, place, before.recordId, input.parentId, 'parentId')).id;
        for (let at = parentId; at !== null; at = (await loadFolder(db, place, at))?.parentId ?? null) {
          if (at === before.id) throw invalid('parentId', 'A folder cannot move inside itself.');
        }
      }
      const name = input.name ?? before.name;
      if (name === before.name && parentId === before.parentId) return kept(context, folderOut(before));
      await folderNameFree(db, place, before.recordId, parentId, name, before.id);
      const after = await restoreFileFolder(db, place, before.id, { name, parentId, deletedAt: null });
      logFolder(context, before, after);
      return folderOut(after);
    },
  });

  const folderDelete = recordTool({
    name: 'records.files.folders.delete',
    title: 'Delete a file folder',
    description: 'Deletes a file folder. Its files and folders move up one level and are kept.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, movedFileIds: z.array(Id) }),
    tables: ['record_file_folders', 'record_files'],
    actionClass: 'reversible',
    permission: EDIT,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await lockFolder(context, place, input.id);
      const files = await rows<Row>(
        db,
        `SELECT ${COLUMNS} FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND folder_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
        [place.subAccountId, place.accountId, before.id],
      );
      for (const row of files) {
        const file = toFile(row);
        logFile(context, file, await setFileColumns(db, place, file.id, before.parentId, null));
      }
      const children = await rows<FolderDbRow>(
        db,
        `SELECT ${FOLDER_COLUMNS} FROM record_file_folders WHERE sub_account_id = $1 AND account_id = $2 AND parent_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
        [place.subAccountId, place.accountId, before.id],
      );
      for (const row of children) {
        const child = toFolder(row);
        logFolder(context, child, await restoreFileFolder(db, place, child.id, { name: child.name, parentId: before.parentId, deletedAt: null }));
      }
      logFolder(context, before, await restoreFileFolder(db, place, before.id, { name: before.name, parentId: before.parentId, deletedAt: (await databaseNow(db)).toISOString() }));
      return { id: before.id, movedFileIds: files.map((f) => f.id) };
    },
  });

  const move = recordTool({
    name: 'records.files.move',
    title: 'Move a file',
    description: "Moves a file into one of its Record's folders, or to the top with null.",
    input: z.object({ fileId: Id, folderId: Id.nullable() }),
    output: RecordFile,
    tables: ['record_files'],
    actionClass: 'reversible',
    permission: EDIT,
    examples: [{ fileId: EXAMPLE_ID, folderId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { file, record } = await visibleFile(context, place, input.fileId, true);
      await requireKindRight(context, place, record.kind, 'edit');
      const folderId = input.folderId === null ? null : (await folderOf(db, place, record.id, input.folderId, 'folderId')).id;
      if (folderId === file.folderId) return kept(context, fileOut(file));
      const after = await setFileColumns(db, place, file.id, folderId, null);
      logFile(context, file, after);
      return fileOut(after);
    },
  });

  return [upload, link, remove, list, content, folderCreate, folderUpdate, folderDelete, move];
}

async function restoreFileFolder(db: ClientBase, place: Place, id: string, state: { name: string; parentId: string | null; deletedAt: string | null }): Promise<FolderRow> {
  const saved = await one<FolderDbRow>(
    db,
    `UPDATE record_file_folders SET name = $4, parent_id = $5, deleted_at = $6, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${FOLDER_COLUMNS}`,
    [place.subAccountId, place.accountId, id, state.name, state.parentId, state.deletedAt],
  );
  return toFolder(saved as FolderDbRow);
}

export async function restoreFile(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const before = await loadFile(db, place, id, true);
  if (!before) return 0;
  const after =
    state === null
      ? await setFileColumns(db, place, id, before.folderId, (await databaseNow(db)).toISOString())
      : await setFileColumns(db, place, id, (state['folderId'] ?? null) as string | null, (state['deletedAt'] ?? null) as string | null);
  return after.version;
}

export async function restoreFolderSnapshot(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const before = await loadFolder(db, place, id, true);
  if (!before) return 0;
  const next =
    state === null
      ? { name: before.name, parentId: before.parentId, deletedAt: (await databaseNow(db)).toISOString() }
      : { name: state['name'] as string, parentId: (state['parentId'] ?? null) as string | null, deletedAt: (state['deletedAt'] ?? null) as string | null };
  return (await restoreFileFolder(db, place, id, next)).version;
}

export async function fileVersion(db: ClientBase, place: Place, table: 'record_files' | 'record_file_folders', id: string): Promise<number | null> {
  const row = await one<{ version: string }>(db, `SELECT version FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? Number(row.version) : null;
}
