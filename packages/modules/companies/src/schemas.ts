// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, IMPORT_COUNTS, Id, ImportOutcome, ImportStatus, Tag } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';

export const CompanyAddress = z.object({
  lines: z.array(z.string()),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: z.string().regex(/^[A-Z]{2}$/).nullable(),
});

export const Company = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string().optional(),
  domain: z.string().nullable().optional(),
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/).nullable().optional(),
  email: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  address: CompanyAddress.nullable().optional(),
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  autoCreated: z.boolean(),
  contactCount: z.number().int(),
  createdAt: BoundedInstant,
  deletedAt: BoundedInstant.nullable(),
});

export const Values = {
  domain: z.string().max(2048).optional().describe('A domain or a website: "https://www.Northwind.example/" is stored as "northwind.example".'),
  phone: z.string().max(40).optional().describe('Stored in E.164.'),
  email: z.string().max(320).optional(),
  city: z.string().max(200).optional(),
  address: z
    .object({
      lines: z.array(z.string().max(300)).max(5).optional(),
      region: z.string().max(200).nullable().optional(),
      postalCode: z.string().max(40).nullable().optional(),
      country: z.string().nullable().optional().describe('Two-letter country code, such as FR.'),
    })
    .optional(),
  fields: z.record(z.string(), z.unknown()).optional().describe('Custom field values by key.'),
};

export const CompanyPair = z.object({
  id: Id,
  companyIds: z.tuple([Id, Id]),
  reasons: z.array(z.object({ field: z.enum(['phone', 'email-domain', 'name']), value: z.string() })),
  score: z.number(),
});

export const Settings = z.object({ autoLink: z.boolean(), linkLabelId: Id.nullable() });

export const ImportJob = z.object({
  id: Id,
  status: ImportStatus,
  ...IMPORT_COUNTS,
  rejectedFileId: Id.nullable(),
  undone: z.boolean(),
  results: z
    .array(z.object({ row: z.number().int(), outcome: ImportOutcome, companyId: Id.nullable(), reason: z.string().nullable() }))
    .optional(),
});

export const ExportJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() });

export const Selection = z.union([z.object({ ids: z.array(Id).max(100_000) }), z.object({ filter: Filter })]);
