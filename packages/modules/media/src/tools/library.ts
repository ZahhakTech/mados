// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  AGENT_BULK_LIMIT,
  EXAMPLE_ID,
  actingUser,
  addOwnedFile,
  changed,
  dbOf,
  escapeLike,
  invalid,
  jsonParam,
  listKey,
  notFound,
  one,
  placeOf,
  readCursor,
  recordTool,
  rows,
  kept,
  writeCursor,
  Id,
  PRINCIPALS,
} from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { HEAD_BYTES, KIND_WORDS, SIZE_LIMITS, claimedKind, detect, limitText } from '../detect.ts';
import { imageSize } from '../codecs.ts';
import { Ids, Link, MediaFile, MediaFolder, MediaKind, MediaVersion, Name, PageInput, Usage } from '../schemas.ts';
import {
  FILE_KIND,
  FOLDER_KIND,
  MODULE,
  OWNER_KIND,
  changeFile,
  fileOut,
  fileState,
  folderOut,
  liveFolder,
  loadFile,
  loadFolder,
  notPurged,
  nowIso,
  purgeAtFrom,
  queryFiles,
  requireFiles,
  trashFolderTree,
  usedIn,
  type Deps,
  type FileRow,
  type FolderRow,
} from '../store.ts';

const KIND_PLURALS: Readonly<Record<string, string>> = { image: 'images', video: 'videos', audio: 'audio files', document: 'documents', other: 'files' };
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function base64Size(clean: string): number {
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

export function readUpload(name: string, contentType: string, contentBase64: string): { content: Buffer; contentType: string; kind: z.output<typeof MediaKind> } {
  const clean = contentBase64.replace(/\s/g, '');
  if (!BASE64.test(clean) || clean.length % 4 === 1) throw invalid('contentBase64', 'The content must be the file in base64.');
  const head = Buffer.from(clean.slice(0, Math.ceil(HEAD_BYTES / 3) * 4), 'base64');
  const found = detect(head, name);
  const claimed = claimedKind(name, contentType);
  const sizedAs = claimed ?? found.kind;
  const size = base64Size(clean);
  const limit = SIZE_LIMITS[sizedAs];
  if (size > limit) throw invalid('contentBase64', `This file is above the ${limitText(limit)} limit for ${KIND_PLURALS[sizedAs] ?? 'files'}.`);
  if (claimed !== null && claimed !== found.kind) throw invalid('contentBase64', `Its content is not ${KIND_WORDS[claimed]}, whatever its name or type says: its bytes are ${KIND_WORDS[found.kind]}.`);
  if (found.program) throw invalid('contentBase64', 'Its content is a program, and the media library does not take programs.');
  if (size === 0) throw invalid('contentBase64', 'The file is empty.');
  return { content: Buffer.from(clean, 'base64'), contentType: found.contentType, kind: found.kind };
}

export interface NewFile {
  name: string;
  kind: z.output<typeof MediaKind>;
  contentType: string;
  content: Buffer;
  folderId: string | null;
}

export async function addFile(context: ToolContext, deps: Deps, file: NewFile): Promise<FileRow> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const now = nowIso(deps);
  const id = uuidv7();
  const by = { kind: context.tenant.principal.kind, id: context.tenant.principal.id };
  const owned = await addOwnedFile(db, place, deps.files, { ownerKind: OWNER_KIND, ownerId: id, name: file.name, contentType: file.contentType, content: file.content, createdBy: by });
  const key = await one<{ storage_key: string }>(db, 'SELECT storage_key FROM owned_files WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, owned.id]);
  if (!key) throw new Error('the file just stored is missing');
  const size = file.kind === 'image' ? await imageSize(file.content, file.contentType) : null;
  await db.query(
    `INSERT INTO media_files (sub_account_id, account_id, id, name, kind, folder_id, file_version, owned_file_id, uploaded_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9)`,
    [place.subAccountId, place.accountId, id, file.name, file.kind, file.folderId, owned.id, actingUser(context.tenant) ?? context.tenant.principal.id, now],
  );
  await db.query(
    `INSERT INTO media_file_versions (sub_account_id, account_id, file_id, version, content_type, size, width, height, storage_key, created_at)
     VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)`,
    [place.subAccountId, place.accountId, id, file.contentType, file.content.length, size?.width ?? null, size?.height ?? null, key.storage_key, now],
  );
  const row = await loadFile(db, place, id, now);
  if (!row) throw new Error('the file just added is missing');
  changed(context, FILE_KIND, id, null, { value: fileState(row), version: 1 });
  return row;
}

function csvRows(content: string): number {
  return Math.max(0, content.split(/\r?\n/).filter((line) => line.trim() !== '').length - 1);
}

const TRASH_DAYS_TEXT = '30 days';

export function libraryTools(deps: Deps): AnyTool[] {
  const out = (context: ToolContext, row: FileRow) => fileOut(deps, placeOf(context.tenant), row);

  const upload = recordTool({
    name: 'media.files.upload',
    title: 'Upload a file',
    description:
      "Adds an image, video, audio file, document or other common file to the Sub-account's media library, at the top level or in a folder. Its real type is read from its bytes: a file whose bytes are another kind than its name or type says, a program, or a file above its kind's limit (images, documents and other files 25 MB, audio 100 MB, video 500 MB) is refused. Images get a thumbnail. The file has a stable public address for pages and emails.",
    input: z.object({ name: Name, contentType: z.string().min(1).max(255), contentBase64: z.string(), folderId: Id.optional() }),
    output: MediaFile,
    tables: ['media_files', 'media_file_versions', 'owned_files', 'record_file_blobs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'logo.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const read = readUpload(input.name, input.contentType, input.contentBase64);
      if (input.folderId !== undefined) await liveFolder(db, place, input.folderId);
      return out(context, await addFile(context, deps, { name: input.name, ...read, folderId: input.folderId ?? null }));
    },
  });

  const create = recordTool({
    name: 'media.files.create',
    title: 'Write a file',
    description:
      "Writes a file from text into the media library, as the assistant saves one for the User it acts for: a document (Markdown, saved as written), a CSV, or a diagram (Mermaid or SVG source). The User it is made for is its uploader. Its bytes are checked as an upload's are. For an agent, a CSV of more than 20 rows of Records is a bulk export, which a person approves.",
    input: z.object({ name: Name, format: z.enum(['document', 'csv', 'diagram']), content: z.string().max(20_000_000), folderId: Id.optional() }),
    output: MediaFile,
    tables: ['media_files', 'media_file_versions', 'owned_files', 'record_file_blobs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    sensitive: { kind: 'bulk-export', appliesTo: (input) => input.format === 'csv' && csvRows(input.content) > AGENT_BULK_LIMIT, agentsOnly: true },
    examples: [{ name: 'Onboarding checklist.md', format: 'document', content: '# Onboarding\n\n- [ ] Welcome call\n' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const svg = input.format === 'diagram' && /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(input.content);
      const extension = input.format === 'csv' ? '.csv' : input.format === 'document' ? '.md' : svg ? '.svg' : '.mmd';
      const name = /\.[a-z0-9]{1,5}$/i.test(input.name) ? input.name : `${input.name}${extension}`;
      const contentType = input.format === 'csv' ? 'text/csv' : input.format === 'document' ? 'text/markdown' : svg ? 'image/svg+xml' : 'text/plain';
      if (input.content.trim() === '') throw invalid('content', 'The file is empty.');
      let read: ReturnType<typeof readUpload>;
      try {
        read = readUpload(name, contentType, Buffer.from(input.content, 'utf8').toString('base64'));
      } catch (error) {
        if (error instanceof ToolError) throw invalid('content', error.body.message);
        throw error;
      }
      if (input.folderId !== undefined) await liveFolder(db, place, input.folderId);
      return out(context, await addFile(context, deps, { name, ...read, folderId: input.folderId ?? null }));
    },
  });

  const get = recordTool({
    name: 'media.files.get',
    title: 'Open a media file',
    description:
      'One media file with a short-lived link to open it (on the file host, at most 15 minutes), where it is used (pages, email templates, templates, courses) and its versions. A file in the trash is found too, with its delete and purge dates.',
    input: z.object({ id: Id }),
    output: MediaFile.extend({ link: Link, usedIn: z.array(Usage), versions: z.array(MediaVersion) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadFile(db, place, input.id, nowIso(deps));
      if (!row) throw notFound();
      const versions = await rows<{ version: number; size: string; width: number | null; height: number | null; created_at: Date }>(
        db,
        'SELECT version, size::text AS size, width, height, created_at FROM media_file_versions WHERE sub_account_id = $1 AND account_id = $2 AND file_id = $3 AND version = ANY ($4::int[]) ORDER BY version',
        [place.subAccountId, place.accountId, row.id, row.versions],
      );
      const file = out(context, row);
      const oldUrl = deps.links.previousPublicUrl?.(place, row.owned_file_id);
      return {
        ...file,
        link: deps.links.issue(place, row.owned_file_id),
        usedIn: await usedIn(context, oldUrl ? [file.publicUrl, oldUrl] : [file.publicUrl]),
        versions: versions.map((v) => ({ version: v.version, size: Number(v.size), width: v.width, height: v.height, createdAt: v.created_at.toISOString(), current: v.version === row.file_version })),
      };
    },
  });

  const list = recordTool({
    name: 'media.files.list',
    title: 'List a media folder',
    description: "One folder of the media library (the top level when no folder is given), newest first, with the folders inside it; or the trash, with each file's purge date.",
    input: z.object({ ...PageInput, folderId: jsonParam(Id.nullable()).optional(), trash: jsonParam(z.boolean()).optional() }),
    output: z.object({ files: z.array(MediaFile), cursor: z.string().nullable(), folders: z.array(MediaFolder) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ limit: 50 }, { trash: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const trash = input.trash === true;
      const folderId = trash ? null : (input.folderId ?? null);
      const key = listKey({ list: 'media.files.list', trash, folderId });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      if (folderId !== null) await liveFolder(db, place, folderId);
      const params: unknown[] = [place.subAccountId, place.accountId, trash ? now : folderId];
      const where = trash
        ? `f.sub_account_id = $1 AND f.account_id = $2 AND f.deleted_at IS NOT NULL AND ${notPurged('$3::timestamptz')}`
        : 'f.sub_account_id = $1 AND f.account_id = $2 AND f.deleted_at IS NULL AND f.folder_id IS NOT DISTINCT FROM $3::uuid';
      const found = await queryFiles(db, where, trash ? 'f.deleted_at DESC, f.id DESC' : 'f.created_at DESC, f.id DESC', params, limit, offset);
      const folders = trash
        ? []
        : await rows<FolderRow>(
            db,
            `SELECT id, name, parent_id, version::text AS row_version, deleted_at FROM media_folders
             WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND parent_id IS NOT DISTINCT FROM $3::uuid ORDER BY lower(name), id`,
            [place.subAccountId, place.accountId, folderId],
          );
      return {
        files: found.slice(0, limit).map((row) => out(context, row)),
        cursor: found.length > limit ? writeCursor(offset + limit, key) : null,
        folders: folders.map(folderOut),
      };
    },
  });

  const search = recordTool({
    name: 'media.files.search',
    title: 'Search the media library',
    description: 'Finds live files anywhere in the media library by name (any part, any case), by kind, and within one folder and the folders inside it; newest first.',
    input: z.object({ ...PageInput, query: z.string().max(255).optional(), kind: MediaKind.optional(), folderId: Id.optional() }),
    output: z.object({ files: z.array(MediaFile), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ query: 'logo' }, { kind: 'video', limit: 50 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const query = input.query?.trim() ?? '';
      const key = listKey({ list: 'media.files.search', query, kind: input.kind ?? null, folderId: input.folderId ?? null });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const params: unknown[] = [place.subAccountId, place.accountId];
      const add = (value: unknown) => `$${params.push(value)}`;
      const where = ['f.sub_account_id = $1', 'f.account_id = $2', 'f.deleted_at IS NULL'];
      if (query) where.push(`f.name ILIKE ${add(`%${escapeLike(query)}%`)}`);
      if (input.kind) where.push(`f.kind = ${add(input.kind)}`);
      if (input.folderId) {
        where.push(`f.folder_id IN (WITH RECURSIVE tree AS (
            SELECT id FROM media_folders WHERE sub_account_id = $1 AND account_id = $2 AND id = ${add(input.folderId)} AND deleted_at IS NULL
            UNION ALL
            SELECT c.id FROM media_folders c JOIN tree t ON c.parent_id = t.id WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.deleted_at IS NULL
          ) SELECT id FROM tree)`);
      }
      const found = await queryFiles(db, where.join(' AND '), 'f.created_at DESC, f.id DESC', params, limit, offset);
      return { files: found.slice(0, limit).map((row) => out(context, row)), cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const createFolder = recordTool({
    name: 'media.folders.create',
    title: 'Create a media folder',
    description: 'Adds a folder to the media library, at the top level or inside another folder.',
    input: z.object({ name: Name, parentId: Id.optional() }),
    output: MediaFolder,
    tables: ['media_folders'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'Logos' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.parentId !== undefined) await liveFolder(db, place, input.parentId, true);
      const id = uuidv7();
      await db.query('INSERT INTO media_folders (sub_account_id, account_id, id, name, parent_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
        place.subAccountId,
        place.accountId,
        id,
        input.name,
        input.parentId ?? null,
        nowIso(deps),
      ]);
      const state = { name: input.name, parentId: input.parentId ?? null, deletedAt: null };
      changed(context, FOLDER_KIND, id, null, { value: state, version: 1 });
      return { id, name: input.name, parentId: input.parentId ?? null };
    },
  });

  const deleteFolder = recordTool({
    name: 'media.folders.delete',
    title: 'Delete a media folder',
    description: `Moves a folder to the trash, with the files and folders inside it; the files can be restored from the trash for ${TRASH_DAYS_TEXT}, to the top level.`,
    input: z.object({ id: Id }),
    output: z.object({ id: Id }),
    tables: ['media_folders', 'media_files', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      await liveFolder(db, place, input.id, true);
      for (const line of await trashFolderTree(db, place, input.id, now, purgeAtFrom(deps.now()))) context.activity.change(line);
      return { id: input.id };
    },
  });

  const move = recordTool({
    name: 'media.files.move',
    title: 'Move media files',
    description: 'Moves files into a folder, or to the top level with folderId null, in one change. What uses a file keeps working: its public address stays the same.',
    input: z.object({ ids: Ids, folderId: Id.nullable() }),
    output: z.object({ files: z.array(MediaFile) }),
    tables: ['media_files', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ ids: [EXAMPLE_ID], folderId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const files = await requireFiles(db, place, input.ids, now);
      if (files.some((f) => f.deleted_at !== null)) throw notFound();
      if (input.folderId !== null) await liveFolder(db, place, input.folderId, true);
      const moving = files.filter((f) => f.folder_id !== input.folderId);
      if (!moving.length) return kept(context, { files: files.map((f) => out(context, f)) });
      const after = new Map<string, FileRow>();
      for (const file of moving) after.set(file.id, await changeFile(context, db, place, file, { folderId: input.folderId }, now));
      return { files: files.map((f) => out(context, after.get(f.id) ?? f)) };
    },
  });

  const rename = recordTool({
    name: 'media.files.rename',
    title: 'Rename a media file',
    description: 'Gives a file a new name. What uses it keeps working: its public address stays the same.',
    input: z.object({ id: Id, name: Name }),
    output: MediaFile,
    tables: ['media_files', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'acme-logo.png' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const [file] = await requireFiles(db, place, [input.id], now);
      if (!file || file.deleted_at !== null) throw notFound();
      if (file.name === input.name) return kept(context, out(context, file));
      return out(context, await changeFile(context, db, place, file, { name: input.name }, now));
    },
  });

  const remove = recordTool({
    name: 'media.files.delete',
    title: 'Delete media files',
    description: `Moves files to the trash for ${TRASH_DAYS_TEXT}, from where they can be restored to their folder; after that they are purged. While a file is in the trash, what uses it shows it missing. An internal agent deleting more than ${AGENT_BULK_LIMIT} files in one call waits for a person.`,
    input: z.object({ ids: Ids }),
    output: z.object({ files: z.array(MediaFile) }),
    tables: ['media_files', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => new Set(input.ids).size > AGENT_BULK_LIMIT },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const files = await requireFiles(db, place, input.ids, now);
      const live = files.filter((f) => f.deleted_at === null);
      if (!live.length) return kept(context, { files: files.map((f) => out(context, f)) });
      const purgeAt = purgeAtFrom(deps.now());
      const deleted = new Map<string, FileRow>();
      for (const file of live) deleted.set(file.id, await changeFile(context, db, place, file, { deletedAt: now, purgeAt }, now));
      return { files: files.map((f) => out(context, deleted.get(f.id) ?? f)) };
    },
  });

  const restore = recordTool({
    name: 'media.files.restore',
    title: 'Restore media files',
    description: `Brings files back from the trash (within ${TRASH_DAYS_TEXT} of their delete) into the folder each was in, or the top level when that folder is gone. What uses them shows them again.`,
    input: z.object({ ids: Ids }),
    output: z.object({ files: z.array(MediaFile) }),
    tables: ['media_files', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const files = await requireFiles(db, place, input.ids, now);
      const trashed = files.filter((f) => f.deleted_at !== null);
      if (!trashed.length) return kept(context, { files: files.map((f) => out(context, f)) });
      const restored = new Map<string, FileRow>();
      for (const file of trashed) {
        const folder = file.folder_id === null ? null : await loadFolder(db, place, file.folder_id);
        restored.set(file.id, await changeFile(context, db, place, file, { deletedAt: null, purgeAt: null, folderId: folder ? folder.id : null }, now));
      }
      return { files: files.map((f) => out(context, restored.get(f.id) ?? f)) };
    },
  });

  const empty = recordTool({
    name: 'media.trash.empty',
    title: 'Empty the media trash',
    description: 'Purges every file in the media trash now, for good: none of them can be restored. An internal agent waits for a person.',
    input: z.object({}),
    output: z.object({ purged: z.number().int().nonnegative() }),
    tables: ['media_files', 'record_file_blobs'],
    actionClass: 'irreversible',
    undo: { none: 'Purged files are gone for good.' },
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'permanent' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const purged = await rows<{ id: string; name: string; row_version: string; folder_id: string | null; file_version: number; versions: number[]; deleted_at: Date; purge_at: Date }>(
        db,
        `UPDATE media_files f SET purged_at = $3, version = f.version + 1
         WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.deleted_at IS NOT NULL AND f.purged_at IS NULL
         RETURNING f.id, f.name, (f.version - 1)::text AS row_version, f.folder_id, f.file_version, f.deleted_at, f.purge_at, f.versions`,
        [place.subAccountId, place.accountId, now],
      );
      if (!purged.length) {
        context.activity.event({ type: 'media.trash.emptied', schemaVersion: 1, data: { purged: 0, fileIds: [] } });
        return { purged: 0 };
      }
      await db.query(
        `UPDATE record_file_blobs b SET content = '\\x'::bytea FROM media_file_versions v
         WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.file_id = ANY ($3::uuid[])
           AND b.sub_account_id = v.sub_account_id AND b.account_id = v.account_id AND b.storage_key = v.storage_key`,
        [place.subAccountId, place.accountId, purged.map((p) => p.id)],
      );
      for (const file of purged) {
        const state = { name: file.name, folderId: file.folder_id, fileVersion: file.file_version, versions: file.versions, deletedAt: file.deleted_at.toISOString(), purgeAt: file.purge_at.toISOString() };
        changed(context, FILE_KIND, file.id, { value: state, version: Number(file.row_version) }, { value: { ...state, purgedAt: now }, version: Number(file.row_version) + 1 });
      }
      context.activity.event({ type: 'media.trash.emptied', schemaVersion: 1, data: { purged: purged.length, fileIds: purged.map((p) => p.id) } });
      return { purged: purged.length };
    },
  });

  const content = recordTool({
    name: 'media.files.content',
    title: "Read a media file's bytes",
    description: "The current version's bytes of a media file, for a tool that works on them; it runs only inside those tools. A file in the trash is not found.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, name: z.string(), kind: MediaKind, contentType: z.string(), size: z.number().int().nonnegative(), contentBase64: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    nestedIn: CONTENT_READERS,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await loadFile(dbOf(context), place, input.id, nowIso(deps));
      if (!row || row.deleted_at !== null) throw notFound();
      const bytes = await deps.files.get(place, row.storage_key);
      if (bytes === null) throw notFound();
      return { id: row.id, name: row.name, kind: row.kind, contentType: row.content_type, size: bytes.length, contentBase64: bytes.toString('base64') };
    },
  });

  const publicLink = recordTool({
    name: 'media.files.public-link',
    title: "Read an image's public address",
    description:
      "The stable public address of one image in the media library, for a public page that shows it to its visitors (the business's logo on its review page); it runs when a business chooses its logo and when its page displays it. A file in the trash, or one that is not an image, is not found.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, publicUrl: z.url() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: [...PRINCIPALS, 'visitor'],
    nestedIn: IMAGE_LINK_READERS,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await loadFile(dbOf(context), place, input.id, nowIso(deps));
      if (!row || row.deleted_at !== null || row.kind !== 'image') throw notFound();
      return { id: row.id, publicUrl: out(context, row).publicUrl };
    },
  });

  return [upload, create, get, list, search, createFolder, deleteFolder, move, rename, remove, restore, empty, content, publicLink];
}

const IMAGE_LINK_READERS = ['clients.update', 'review-pages.get'];

const CONTENT_READERS = ['ai.media.edit', 'ai.text.draft', 'ai.turns.draft', 'conversations.send'];
