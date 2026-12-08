// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, notFound, one, placeOf, recordTool, kept, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { OperationError, applyOperations } from '../edit.ts';
import { EDITABLE_TEXT, ImageError, decode, editable, encode } from '../codecs.ts';
import { ImageOperation, MediaFile, Name } from '../schemas.ts';
import { MODULE, OWNER_KIND, changeFile, fileOut, loadFile, nowIso, type Deps, type FileRow } from '../store.ts';
import { addFile } from './library.ts';

const MAX_PIXELS = 40_000_000;

async function addVersion(
  context: ToolContext,
  deps: Deps,
  db: ClientBase,
  place: Place,
  row: FileRow,
  version: { contentType: string; size: number; width: number | null; height: number | null; storageKey: string },
): Promise<FileRow> {
  const now = nowIso(deps);
  const next = await one<{ n: number }>(db, 'SELECT coalesce(max(version), 0) + 1 AS n FROM media_file_versions WHERE sub_account_id = $1 AND account_id = $2 AND file_id = $3', [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  const n = next?.n ?? row.file_version + 1;
  await db.query(
    `INSERT INTO media_file_versions (sub_account_id, account_id, file_id, version, content_type, size, width, height, storage_key, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [place.subAccountId, place.accountId, row.id, n, version.contentType, version.size, version.width, version.height, version.storageKey, now],
  );
  return changeFile(context, db, place, row, { fileVersion: n, versions: [...row.versions, n] }, now);
}

export function imageTools(deps: Deps): AnyTool[] {
  const edit = recordTool({
    name: 'media.images.edit',
    title: 'Edit an image',
    description:
      `Crops, resizes, rotates (clockwise), flips, adjusts (brightness, contrast and saturation, each -100 to 100) or adds text to an image, in the order given, and saves the result as a new file (saveAs "new-file", with its name, in the same folder) or as a new version of the same file (saveAs "version"), which keeps its address, so every page and email that uses it shows the new image. Earlier versions stay listed and can be restored. Only images can be edited here; the editor opens ${EDITABLE_TEXT} images and saves each in its own type.`,
    input: z.object({ id: Id, operations: z.array(ImageOperation).min(1).max(50), saveAs: z.enum(['new-file', 'version']), name: Name.optional() }),
    output: MediaFile,
    tables: ['media_files', 'media_file_versions', 'owned_files', 'record_file_blobs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    needs: [{ action: 'create', for: 'saving the edit as a new file', when: (input) => input.saveAs === 'new-file' }],
    examples: [
      { id: EXAMPLE_ID, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'version' },
      { id: EXAMPLE_ID, operations: [{ op: 'crop', x: 0, y: 0, width: 1, height: 1 }], saveAs: 'new-file', name: 'logo-square.png' },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadFile(db, place, input.id, nowIso(deps), { lock: true });
      if (!row || row.deleted_at !== null) throw notFound();
      if (row.kind !== 'image') throw invalid('id', `${row.name} is not an image: only images can be edited here.`);
      if (!editable(row.content_type)) throw invalid('id', `${row.name} is ${row.content_type}, which the editor cannot open yet: it opens ${EDITABLE_TEXT} images.`);
      const bytes = await deps.files.get(place, row.storage_key);
      if (!bytes) throw new Error(`the bytes of media file ${row.id} are missing`);
      let content: Buffer;
      let width: number;
      let height: number;
      try {
        const result = await applyOperations(await decode(row.content_type, bytes, MAX_PIXELS), input.operations, MAX_PIXELS);
        content = await encode(row.content_type, result);
        ({ width, height } = result);
      } catch (error) {
        if (error instanceof OperationError) throw invalid(`operations.${error.index}`, error.message);
        if (error instanceof ImageError) throw invalid('id', error.message);
        throw error;
      }
      if (input.saveAs === 'new-file') {
        const added = await addFile(context, deps, { name: input.name ?? row.name, kind: 'image', contentType: row.content_type, content, folderId: row.folder_id });
        return fileOut(deps, place, added);
      }
      const storageKey = `${place.subAccountId}/${OWNER_KIND}/${row.id}/${uuidv7()}`;
      await deps.files.put(db, place, storageKey, content);
      return fileOut(deps, place, await addVersion(context, deps, db, place, row, { contentType: row.content_type, size: content.length, width, height, storageKey }));
    },
  });

  const restoreVersion = recordTool({
    name: 'media.files.versions.restore',
    title: 'Restore a version',
    description: "Makes an earlier version of a file current again, as a new version, so the versions in between stay listed. Everything that uses the file's address shows it.",
    input: z.object({ id: Id, version: z.number().int().positive() }),
    output: MediaFile,
    tables: ['media_files', 'media_file_versions', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadFile(db, place, input.id, nowIso(deps), { lock: true });
      if (!row || row.deleted_at !== null) throw notFound();
      const wanted = await one<{ content_type: string; size: string; width: number | null; height: number | null; storage_key: string }>(
        db,
        'SELECT content_type, size::text AS size, width, height, storage_key FROM media_file_versions WHERE sub_account_id = $1 AND account_id = $2 AND file_id = $3 AND version = $4 AND $4 = ANY ($5::int[])',
        [place.subAccountId, place.accountId, row.id, input.version, row.versions],
      );
      if (!wanted) throw invalid('version', `${row.name} has no version ${input.version}.`);
      if (input.version === row.file_version) return kept(context, fileOut(deps, place, row));
      const restored = await addVersion(context, deps, db, place, row, {
        contentType: wanted.content_type,
        size: Number(wanted.size),
        width: wanted.width,
        height: wanted.height,
        storageKey: wanted.storage_key,
      });
      return fileOut(deps, place, restored);
    },
  });

  return [edit, restoreVersion];
}
