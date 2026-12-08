// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CustomField, FieldType, Tag } from './records.ts';
import { Instant } from './shared-stage3.ts';
import { Filter, Id, RecordKind, Sort, contract, jsonParam, listParam, z } from './shared.ts';

export const ObjectField = CustomField.extend({
  unique: z.boolean(),
});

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
  deletedAt: Instant.nullable(),
});

export const FieldSpec = z.object({
  name: z.string().trim().min(1),
  type: FieldType,
  unique: z.boolean().default(false),
  required: z.boolean().default(false),
  options: z.array(z.string()).optional(),
  folder: z.string().optional(),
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

export const ObjectCreate = contract({
  name: 'custom-objects.create',
  input: z.object({
    templateId: z.string().optional(),
    singular: z.string().trim().min(1).optional(),
    plural: z.string().trim().min(1).optional(),
    key: z.string().optional(),
    icon: z.string().optional(),
    nameField: z.object({ name: z.string().trim().min(1), unique: z.boolean().default(false) }).optional(),
    fields: z.array(FieldSpec).optional(),
    links: z.array(z.object({ toKind: RecordKind, name: z.string().trim().min(1), otherName: z.string().optional() })).optional(),
    preview: z.boolean().default(false),
  }),
  output: z.object({ object: CustomObject.nullable(), preview: Preview }),
  errors: {
    forbidden: 'no manage settings in custom objects',
    invalid_input:
      'fields[].path "plural" or "singular": a built-in kind\'s name or an existing object\'s (the message names the clash); "nameField": missing (the message names the naming field); "templateId": no such template',
  },
});

export const ObjectUpdate = contract({
  name: 'custom-objects.update',
  input: z.object({
    id: Id,
    singular: z.string().trim().min(1).optional(),
    plural: z.string().trim().min(1).optional(),
    icon: z.string().nullable().optional(),
    key: z.string().optional(),
    addFields: z.array(FieldSpec).optional(),
    unique: z.record(z.string(), z.boolean()).optional(),
  }),
  output: CustomObject,
  errors: {
    forbidden: 'no manage settings in custom objects',
    invalid_input: 'fields[].path "key": the key is fixed once set (the message says so); "plural": a clash; "unique.<key>": Records already share a value',
  },
});

export const ObjectGet = contract({
  name: 'custom-objects.get',
  input: z.object({ id: Id.optional(), key: z.string().optional() }),
  output: CustomObject,
  errors: { not_found: 'missing, deleted, or in another Sub-account' },
});

export const ObjectList = contract({
  name: 'custom-objects.list',
  input: z.object({ trash: z.boolean().optional() }),
  output: z.object({ objects: z.array(CustomObject) }),
  errors: {},
});

export const BUILT_IN_KINDS = ['contact', 'company', 'opportunity', 'task', 'project', 'ticket'] as const;

export const ObjectDelete = contract({
  name: 'custom-objects.delete',
  input: z.object({ id: z.union([Id, z.enum(BUILT_IN_KINDS)]), preview: z.boolean().default(false) }),
  output: z.object({
    object: CustomObject,
    records: z.number().int(),
    usedBy: z.array(z.object({ kind: z.string(), id: Id, name: z.string() })),
    deleted: z.boolean(),
  }),
  errors: {
    forbidden: 'no manage settings in custom objects',
    invalid_input: 'fields[].path "id": a built-in kind (the message says built-in kinds cannot be deleted)',
    approval_required: 'a Connected assistant deleting an object with more than 20 Records; approval.id names the request',
  },
});

export const ObjectRestore = contract({
  name: 'custom-objects.restore',
  input: z.object({ id: Id }),
  output: CustomObject,
  errors: { forbidden: 'no manage settings in custom objects', not_found: "not in this Sub-account's trash" },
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

export const TemplateList = contract({ name: 'custom-objects.templates.list', input: z.object({}), output: z.object({ templates: z.array(Template) }), errors: {} });

export const ObjectRecord = z.object({
  id: Id,
  objectId: Id,
  kind: RecordKind,
  version: z.number().int(),
  name: z.string(),
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

const UNIQUE =
  '"fields.<key>": a unique field\'s value another live Record holds (the message says the value is taken, and names that Record only when the caller may see it)';

export const RecordCreate = contract({
  name: 'custom-objects.records.create',
  input: z.object({
    objectId: Id,
    fields: z.record(z.string(), z.unknown()),
    ownerId: Id.optional(),
    tags: z.array(z.string()).optional(),
  }),
  output: ObjectRecord,
  errors: {
    forbidden: "no create in the object's rights module",
    not_found: 'the object is missing, deleted, or in another Sub-account',
    invalid_input: `fields[].path "fields.<naming key>": missing (the message names the naming field); ${UNIQUE}; "fields.<key>": unknown (including hidden) or the wrong type`,
  },
});

export const RecordGet = contract({
  name: 'custom-objects.records.get',
  input: z.object({ id: Id }),
  output: ObjectRecord,
  errors: { not_found: 'missing, in another Sub-account, hidden by "assigned to me only", or in the trash' },
});

export const RecordUpdate = contract({
  name: 'custom-objects.records.update',
  input: z.object({ id: Id, version: z.number().int().optional(), fields: z.record(z.string(), z.unknown()) }),
  output: ObjectRecord,
  errors: {
    forbidden: "no edit in the object's rights module",
    invalid_input: `fields[].path "version": a conflict, the message quotes the newer values; ${UNIQUE}`,
  },
});

export const RecordDelete = contract({
  name: 'custom-objects.records.delete',
  input: z.object({ id: Id }),
  output: ObjectRecord,
  errors: {
    forbidden: "no delete in the object's rights module",
    invalid_input: 'fields[].path "id": already in the trash (the message says so)',
    approval_required: 'a Connected assistant deleting many Records, by the same rule as Contacts',
  },
});

export const RecordRestore = contract({
  name: 'custom-objects.records.restore',
  input: z.object({ id: Id }),
  output: ObjectRecord,
  errors: { forbidden: "no delete in the object's rights module", not_found: "not in this Sub-account's trash" },
});

export const RecordList = contract({
  name: 'custom-objects.records.list',
  input: z.object({
    objectId: Id,
    filter: jsonParam(Filter).optional(),
    sort: listParam(jsonParam(Sort)).optional(),
    columns: listParam(z.string()).optional(),
    smartListId: Id.optional(),
    trash: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  output: z.object({ records: z.array(ObjectRecord), count: z.number().int(), cursor: z.string().nullable() }),
  errors: {
    not_found: 'the object is missing, deleted, or in another Sub-account; with trash: true, an object in the trash lists its Records that went to the trash with it',
    invalid_input:
      'fields[].path under "filter", "sort" or "columns": an unknown field (including a hidden one), or an unknown linked kind or link label (the message names it); "cursor": not from this list',
  },
});

export const LinkMapping = z.object({
  labelId: Id,
  matchBy: z.string(),
});

export const ImportJob = z.object({
  id: Id,
  status: z.enum(['queued', 'running', 'finished']),
  rows: z.number().int(),
  added: z.number().int(),
  updated: z.number().int(),
  rejected: z.number().int(),
  linked: z.number().int(),
  unlinked: z.number().int(),
  rejectedFileId: Id.nullable(),
  results: z
    .array(
      z.object({
        row: z.number().int(),
        outcome: z.enum(['added', 'updated', 'rejected']),
        recordId: Id.nullable(),
        reason: z.string().nullable(),
        unlinked: z.array(z.object({ column: z.string(), reason: z.string() })),
      }),
    )
    .optional(),
});

export const ImportStart = contract({
  name: 'custom-objects.import.start',
  input: z.object({
    objectId: Id,
    fileName: z.string(),
    contentBase64: z.string(),
    mapping: z.record(z.string(), z.union([z.string(), z.object({ link: LinkMapping }), z.null()])),
    updateExisting: z.boolean().default(false),
  }),
  output: ImportJob,
  errors: {
    forbidden: "no create in the object's rights module",
    invalid_input: 'fields[].path "contentBase64": not a CSV, or no rows; "mapping.<column>": an unknown field or label',
  },
});

export const ImportGet = contract({
  name: 'custom-objects.import.get',
  input: z.object({ id: Id, results: z.boolean().optional() }),
  output: ImportJob,
  errors: {},
});

export const CUSTOM_OBJECTS_CONTRACTS = [
  ObjectCreate, ObjectUpdate, ObjectGet, ObjectList, ObjectDelete, ObjectRestore, TemplateList, RecordCreate, RecordGet, RecordUpdate, RecordDelete,
  RecordRestore, RecordList, ImportStart, ImportGet,
];
