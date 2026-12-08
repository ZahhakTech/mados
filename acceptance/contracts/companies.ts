// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Tag } from './records.ts';
import { CountryCode, EmailAddress, Instant, PhoneNumber } from './shared-stage3.ts';
import { Filter, Id, Sort, contract, jsonParam, listParam, z } from './shared.ts';

export const CompanyAddress = z.object({
  lines: z.array(z.string()),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: CountryCode.nullable(),
});

export const Company = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  domain: z.string().nullable(),
  phone: PhoneNumber.nullable(),
  email: EmailAddress.nullable(),
  city: z.string().nullable(),
  address: CompanyAddress.nullable(),
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  autoCreated: z.boolean(),
  contactCount: z.number().int(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

const Values = {
  domain: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().optional(),
  city: z.string().optional(),
  address: CompanyAddress.partial().optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
};

const DOMAIN_CLASH =
  'fields[].path "domain": another Company of the Sub-account has the domain; the message says so, and names that Company (name and id) only when the caller may see it';

export const CompanyCreate = contract({
  name: 'companies.create',
  input: z.object({ name: z.string().trim().min(1), ...Values, ownerId: Id.optional(), tags: z.array(z.string()).optional() }),
  output: Company,
  errors: {
    forbidden: 'no create in Companies',
    invalid_input: `fields[].path "name": missing or blank; ${DOMAIN_CLASH}; "phone" or "email": not valid; "fields.<key>": unknown (including hidden) or the wrong type`,
  },
});

export const CompanyGet = contract({
  name: 'companies.get',
  input: z.object({ id: Id }),
  output: Company,
  errors: { not_found: 'missing, in another Sub-account, hidden by "assigned to me only", or in the trash' },
});

export const CompanyUpdate = contract({
  name: 'companies.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    ...Values,
    domain: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    city: z.string().nullable().optional(),
  }),
  output: Company,
  errors: {
    forbidden: 'no edit in Companies',
    invalid_input: `fields[].path "version": a conflict, the message quotes the newer values; ${DOMAIN_CLASH}; "fields.<key>": unknown, read-only or the wrong type`,
  },
});

export const CompanyDelete = contract({
  name: 'companies.delete',
  input: z.object({ id: Id }),
  output: Company,
  errors: {
    forbidden: 'no delete in Companies',
    invalid_input: 'fields[].path "id": already in the trash (the message says so)',
    approval_required: 'a Connected assistant deleting many Companies, by the same rule as Contacts (over 100 in 30 days for the same User)',
  },
});

export const CompanyRestore = contract({
  name: 'companies.restore',
  input: z.object({ id: Id }),
  output: Company,
  errors: {
    forbidden: 'no delete in Companies',
    not_found: "not in this Sub-account's trash",
    invalid_input: 'fields[].path "id": a live Company now holds its domain (the message names it when visible)',
  },
});

export const CompanyList = contract({
  name: 'companies.list',
  input: z.object({
    filter: jsonParam(Filter).optional(),
    sort: listParam(jsonParam(Sort)).optional(),
    columns: listParam(z.string()).optional(),
    smartListId: Id.optional(),
    trash: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  output: z.object({
    companies: z.array(Company),
    count: z.number().int(),
    cursor: z.string().nullable(),
  }),
  errors: {
    invalid_input:
      'fields[].path under "filter", "sort" or "columns": an unknown field (the message names it), including one the Role hides, or an unknown linked kind or label; "cursor": not from this list',
  },
});

export const CompanyPair = z.object({
  id: Id,
  companyIds: z.tuple([Id, Id]),
  reasons: z.array(z.object({ field: z.enum(['phone', 'email-domain', 'name']), value: z.string() })),
  score: z.number(),
});

export const DuplicatesList = contract({
  name: 'companies.duplicates.list',
  input: z.object({}),
  output: z.object({ pairs: z.array(CompanyPair) }),
  errors: {},
});

export const DuplicatesDismiss = contract({
  name: 'companies.duplicates.dismiss',
  input: z.object({ id: Id }),
  output: CompanyPair,
  errors: { not_found: 'no such pair (the message says the pair is not found)' },
});

export const MergePreview = contract({
  name: 'companies.merge.preview',
  input: z.object({
    keepId: Id,
    mergeId: Id,
    pick: z.record(z.string(), z.enum(['keep', 'merge'])).default({}),
  }),
  output: z.object({
    id: Id,
    keepId: Id,
    mergeId: Id,
    values: z.record(z.string(), z.unknown()),
    moves: z.object({
      links: z.number().int(),
      notes: z.number().int(),
      files: z.number().int(),
      tags: z.number().int(),
      tasks: z.number().int(),
      opportunities: z.number().int(),
      conversations: z.number().int(),
    }),
    blockers: z.array(z.string()),
  }),
  errors: {
    forbidden: 'no delete in Companies',
    invalid_input: 'fields[].path "mergeId": the same Company as keepId',
    not_found: 'either Company is missing, in another Sub-account, or hidden',
  },
});

export const MergeApply = contract({
  name: 'companies.merge.apply',
  input: z.object({ previewId: Id }),
  output: Company,
  errors: {
    forbidden: 'no delete in Companies (a merge removes one), whoever made the preview',
    invalid_input: 'fields[].path "previewId": a conflict, either Company changed since the preview (the message says so)',
    not_found: 'the preview, or a Company it names, is missing, in another Sub-account, or hidden',
  },
});

export const Settings = z.object({
  autoLink: z.boolean(),
  linkLabelId: Id.nullable(),
});

export const SettingsUpdate = contract({
  name: 'companies.settings.update',
  input: z.object({ autoLink: z.boolean().optional(), linkLabelId: Id.nullable().optional() }),
  output: Settings,
  errors: {
    forbidden: 'no manage settings in Companies',
    invalid_input: 'fields[].path "linkLabelId": no such label, or one that does not join Contacts and Companies (the message gives the id)',
  },
});

export const ImportJob = z.object({
  id: Id,
  status: z.enum(['queued', 'running', 'finished']),
  rows: z.number().int(),
  added: z.number().int(),
  updated: z.number().int(),
  rejected: z.number().int(),
  rejectedFileId: Id.nullable(),
  results: z
    .array(z.object({ row: z.number().int(), outcome: z.enum(['added', 'updated', 'rejected']), companyId: Id.nullable(), reason: z.string().nullable() }))
    .optional(),
});

export const ImportStart = contract({
  name: 'companies.import.start',
  input: z.object({
    fileName: z.string(),
    contentBase64: z.string(),
    mapping: z.record(z.string(), z.string().nullable()),
    updateExisting: z.boolean().default(false),
  }),
  output: ImportJob,
  errors: {
    forbidden: 'no create in Companies, or no edit with updateExisting',
    invalid_input: 'fields[].path "contentBase64": not a CSV, or no rows (the message says so); "mapping.<column>": an unknown field, including a hidden one',
  },
});

export const ImportGet = contract({ name: 'companies.import.get', input: z.object({ id: Id, results: z.boolean().optional() }), output: ImportJob, errors: {} });

export const ExportJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() });

export const ExportStart = contract({
  name: 'companies.export.start',
  input: z.object({ selection: z.union([z.object({ ids: z.array(Id) }), z.object({ filter: Filter })]), columns: z.array(z.string()).min(1) }),
  output: ExportJob,
  errors: {
    forbidden: 'no export in Companies',
    approval_required: 'a Connected assistant: every bulk export; approval.id names the request',
    invalid_input: 'fields[].path "columns.<n>": an unknown field, including one the Role hides',
  },
});

export const ExportGet = contract({
  name: 'companies.export.get',
  input: z.object({ id: Id }),
  output: ExportJob,
  errors: { not_found: "missing, or another User's export" },
});

export const COMPANIES_CONTRACTS = [
  CompanyCreate, CompanyGet, CompanyUpdate, CompanyDelete, CompanyRestore, CompanyList, DuplicatesList, DuplicatesDismiss, MergePreview, MergeApply,
  SettingsUpdate, ImportStart, ImportGet, ExportStart, ExportGet,
];
