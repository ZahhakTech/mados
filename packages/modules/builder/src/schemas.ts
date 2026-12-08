// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import { Document, Kind } from '@mados/pages';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';

export { Document, Kind };

export const Instant = BoundedInstant;

export const PageInput = { cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() };

export const Styles = z.object({ tokens: z.record(z.string(), z.string()).default({}) });

export const PageFile = z.object({ path: z.string().trim().min(1).max(200), document: Document });

export const Live = z.object({ version: z.number().int().positive(), url: z.url(), publishedAt: Instant });

export const Project = z.object({
  id: Id,
  name: z.string(),
  kind: Kind,
  styles: z.object({ tokens: z.record(z.string(), z.string()) }),
  pages: z.array(PageFile),
  version: z.number().int().positive(),
  starter: z.string().nullable(),
  live: Live.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});

export const Token = z.object({ name: z.string(), value: z.string().nullable() });

export const Prop = z.object({
  name: z.string(),
  type: z.string(),
  required: z.boolean(),
  token: z.string().nullable(),
  choices: z.array(z.string()).optional(),
  fields: z.array(z.object({ name: z.string(), type: z.enum(['text', 'url', 'image']) })).optional(),
});

export const ComponentInfo = z.object({ type: z.string(), title: z.string(), props: z.array(Prop), children: z.boolean() });

export const Starter = z.object({ id: z.string(), name: z.string(), kind: Kind, document: Document, description: z.string().optional(), subject: z.string().optional() });

export const Version = z.object({
  version: z.number().int().positive(),
  savedAt: Instant,
  savedBy: z.object({ kind: z.string(), id: z.string() }),
  onBehalfOf: z.string().nullable(),
});

export const Warning = z.object({ code: z.string(), message: z.string(), path: z.string().nullable() });

export const RenderRecords = z.object({ contact: Id.optional(), company: Id.optional(), opportunity: Id.optional() });
