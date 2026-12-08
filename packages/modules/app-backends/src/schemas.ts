// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';

export { Id };

export const Instant = BoundedInstant;
export const PageInput = { cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() };

export const ACCESS_RULES = ['anyone', 'app-users', 'own-row', 'staff'] as const;
export type AccessRule = (typeof ACCESS_RULES)[number];

export const FIELD_TYPES = ['text', 'number', 'boolean', 'date', 'datetime', 'json'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const NAME = /^[a-z][a-z0-9_-]{0,62}$/;

export const RESERVED_FIELDS = ['id', 'ownerid', 'owner_id', 'createdat', 'created_at', 'table'];

export const FieldSpec = z.object({ name: z.string(), type: z.string() });
export const BackendTable = z.object({ name: z.string(), fields: z.array(FieldSpec), access: z.enum(ACCESS_RULES), rows: z.number().int() });

export const FunctionCopy = z.object({ version: z.number().int(), hosts: z.array(z.string()), deployedAt: Instant, source: z.string() });
export const BackendFunction = z.object({ name: z.string(), preview: FunctionCopy.nullable(), live: FunctionCopy.nullable() });

export const Backend = z.object({
  projectId: Id,
  appId: Id.nullable(),
  portalId: Id.nullable(),
  linkToContacts: z.boolean(),
  tables: z.array(BackendTable),
  functions: z.array(BackendFunction),
});

export const Row = z.object({ id: Id, table: z.string(), values: z.record(z.string(), z.unknown()), ownerId: Id.nullable(), createdAt: Instant });

export const AppUser = z.object({ id: Id, email: z.string(), confirmed: z.boolean(), contactId: Id.nullable(), createdAt: Instant });

export const Money = z.object({ amountMicros: z.number().int(), currency: z.literal('USD') });
