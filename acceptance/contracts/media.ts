// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Instant, PageInput, page } from './shared-stage3.ts';
import { Id, contract, jsonParam, z } from './shared.ts';

const MB = 1024 * 1024;

export const MediaKind = z.enum(['image', 'video', 'audio', 'document', 'other']);

export const MEDIA_SIZE_LIMITS = { image: 25 * MB, video: 500 * MB, audio: 100 * MB, document: 25 * MB, other: 25 * MB } as const;
export const MEDIA_LINK_MAX_SECONDS = 15 * 60;
export const TRASH_DAYS = 30;
export const BULK_DELETE_APPROVAL_OVER = 20;

export const Link = z.object({ url: z.url(), expiresAt: Instant });

export const MediaFile = z.object({
  id: Id,
  name: z.string(),
  kind: MediaKind,
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  folderId: Id.nullable(),
  version: z.number().int().positive(),
  uploadedBy: z.string().min(1),
  thumbnail: Link.nullable(),
  publicUrl: z.url(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
  purgeAt: Instant.nullable(),
});

export const MediaFolder = z.object({ id: Id, name: z.string(), parentId: Id.nullable() });

export const Usage = z.object({ kind: z.string(), id: Id, name: z.string() });

export const MediaVersion = z.object({
  version: z.number().int().positive(),
  size: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  createdAt: Instant,
  current: z.boolean(),
});

const NOT_IMAGE = '"id": the file is not an image; only images can be edited here (the message says so)';

export const MediaUpload = contract({
  name: 'media.files.upload',
  input: z.object({
    name: z.string().trim().min(1),
    contentType: z.string().min(1),
    contentBase64: z.string(),
    folderId: Id.optional(),
  }),
  output: MediaFile,
  errors: {
    forbidden: 'no create in Media',
    invalid_input:
      'fields[].path "contentBase64": above MEDIA_SIZE_LIMITS for its kind (the message names the limit, as "25 MB"); or its bytes are not what its name or contentType says, such as a program named "photo.jpg" (the message says its content is not an image)',
    not_found: 'the folder is missing, deleted, or in another Sub-account',
  },
});

export const MediaGet = contract({
  name: 'media.files.get',
  input: z.object({ id: Id }),
  output: MediaFile.extend({ link: Link, usedIn: z.array(Usage), versions: z.array(MediaVersion) }),
  errors: { not_found: 'missing, purged, or in another Sub-account (a file in the trash is still found, with deletedAt)' },
});

export const MediaList = contract({
  name: 'media.files.list',
  input: z.object({
    ...PageInput.shape,
    folderId: jsonParam(Id.nullable()).optional(),
    trash: jsonParam(z.boolean()).optional(),
  }),
  output: page('files', MediaFile).extend({ folders: z.array(MediaFolder) }),
  errors: { not_found: 'the folder is missing, deleted, or in another Sub-account' },
});

export const MediaSearch = contract({
  name: 'media.files.search',
  input: z.object({
    ...PageInput.shape,
    query: z.string().optional(),
    kind: MediaKind.optional(),
    folderId: Id.optional(),
  }),
  output: page('files', MediaFile),
  errors: {},
});

export const FolderCreate = contract({
  name: 'media.folders.create',
  input: z.object({ name: z.string().trim().min(1), parentId: Id.optional() }),
  output: MediaFolder,
  errors: { forbidden: 'no create in Media', not_found: 'the parent folder is missing or deleted' },
});

export const FolderDelete = contract({
  name: 'media.folders.delete',
  input: z.object({ id: Id }),
  output: z.object({ id: Id }),
  errors: { forbidden: 'no delete in Media' },
});

export const MediaMove = contract({
  name: 'media.files.move',
  input: z.object({ ids: z.array(Id).min(1), folderId: Id.nullable() }),
  output: z.object({ files: z.array(MediaFile) }),
  errors: { forbidden: 'no edit in Media', not_found: 'a file, or the folder, is missing or deleted (the message says which: "folder not found")' },
});

export const MediaRename = contract({
  name: 'media.files.rename',
  input: z.object({ id: Id, name: z.string().trim().min(1) }),
  output: MediaFile,
  errors: { forbidden: 'no edit in Media' },
});

export const MediaDelete = contract({
  name: 'media.files.delete',
  input: z.object({ ids: z.array(Id).min(1) }),
  output: z.object({ files: z.array(MediaFile) }),
  errors: {
    forbidden: 'no delete in Media',
    invalid_input: 'fields[].path "ids.<n>": already in the trash (the message says so)',
    approval_required: `an internal agent deleting more than ${BULK_DELETE_APPROVAL_OVER} files in one call`,
  },
});

export const MediaRestore = contract({
  name: 'media.files.restore',
  input: z.object({ ids: z.array(Id).min(1) }),
  output: z.object({ files: z.array(MediaFile) }),
  errors: { forbidden: 'no delete in Media', not_found: 'missing, purged after 30 days, or in another Sub-account' },
});

export const TrashEmpty = contract({
  name: 'media.trash.empty',
  input: z.object({}),
  output: z.object({ purged: z.number().int().nonnegative() }),
  errors: { forbidden: 'no delete in Media', approval_required: 'an internal agent: emptying the trash is permanent' },
});

export const ImageOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('crop'), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), width: z.number().int().positive(), height: z.number().int().positive() }),
  z.object({ op: z.literal('resize'), width: z.number().int().positive(), height: z.number().int().positive() }),
  z.object({ op: z.literal('rotate'), degrees: z.union([z.literal(90), z.literal(180), z.literal(270)]) }),
  z.object({ op: z.literal('flip'), axis: z.enum(['horizontal', 'vertical']) }),
  z.object({ op: z.literal('adjust'), brightness: z.number().optional(), contrast: z.number().optional(), saturation: z.number().optional() }),
  z.object({ op: z.literal('text'), text: z.string().min(1), x: z.number().int(), y: z.number().int(), size: z.number().int().positive().optional(), color: z.string().optional() }),
]);

export const ImageEdit = contract({
  name: 'media.images.edit',
  input: z.object({
    id: Id,
    operations: z.array(ImageOperation).min(1),
    saveAs: z.enum(['new-file', 'version']),
    name: z.string().trim().min(1).optional(),
  }),
  output: MediaFile,
  errors: {
    forbidden: 'no create in Media (new-file) or no edit in Media (version)',
    invalid_input: `${NOT_IMAGE}; "name": missing with saveAs "new-file"; "operations.<n>": outside the image`,
    not_found: 'missing, in the trash, or in another Sub-account',
  },
});

export const VersionRestore = contract({
  name: 'media.files.versions.restore',
  input: z.object({ id: Id, version: z.number().int().positive() }),
  output: MediaFile,
  errors: { forbidden: 'no edit in Media', invalid_input: 'fields[].path "version": no such version' },
});

export const MediaCreate = contract({
  name: 'media.files.create',
  input: z.object({ name: z.string().trim().min(1), format: z.enum(['document', 'csv', 'diagram']), content: z.string(), folderId: Id.optional() }),
  output: MediaFile,
  errors: {
    forbidden: 'no create in Media',
    approval_required: 'an internal agent saving a CSV of many Records (a bulk export)',
    not_found: 'the folder is missing, deleted, or in another Sub-account',
  },
});
