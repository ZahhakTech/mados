// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CustomField, FieldType, IMPORT_COUNTS, Id, ImportOutcome, ImportStatus, RecordKind, Tag } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';

export const ObjectField = CustomField.extend({ unique: z.boolean() });

export const CustomObject = z.object({
  id: Id,
  kind: RecordKind,
  key: z.string(),
  singular: z.string(),
  plural: z.string(),
  icon: z.string().nullable(),
  nameFieldKey: z.string(),
  rightsModule: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  fields: z.array(ObjectField),
  folders: z.array(z.object({ id: Id, name: z.string() })),
  linkLabelIds: z.array(Id),
  deletedAt: BoundedInstant.nullable(),
});

export const FieldSpec = z.object({
  name: z.string().trim().min(1).max(100),
  type: FieldType,
  unique: z.boolean().default(false),
  required: z.boolean().default(false),
  options: z.array(z.string()).optional(),
  folder: z.string().trim().min(1).max(100).optional(),
});

export const Preview = z.object({
  singular: z.string(),
  plural: z.string(),
  key: z.string(),
  fields: z.array(z.object({ name: z.string(), type: FieldType, folder: z.string().nullable() })),
  folders: z.array(z.string()),
  links: z.array(z.object({ toKind: RecordKind, name: z.string() })),
  clashes: z.array(z.string()),
});

export const Template = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  singular: z.string(),
  plural: z.string(),
  fields: z.array(z.object({ name: z.string(), type: FieldType, folder: z.string().nullable() })),
  folders: z.array(z.string()),
  links: z.array(z.object({ toKind: RecordKind, name: z.string() })),
});

export const ObjectRecord = z.object({
  id: Id,
  objectId: Id,
  kind: RecordKind,
  version: z.number().int(),
  name: z.string().optional(),
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: BoundedInstant,
  deletedAt: BoundedInstant.nullable(),
});

export const LinkMapping = z.object({ labelId: Id, matchBy: z.string().min(1) });

export const ImportJob = z.object({
  id: Id,
  status: ImportStatus,
  ...IMPORT_COUNTS,
  linked: z.number().int(),
  unlinked: z.number().int(),
  rejectedFileId: Id.nullable(),
  undone: z.boolean(),
  results: z
    .array(
      z.object({
        row: z.number().int(),
        outcome: ImportOutcome,
        recordId: Id.nullable(),
        reason: z.string().nullable(),
        unlinked: z.array(z.object({ column: z.string(), reason: z.string() })),
      }),
    )
    .optional(),
});
