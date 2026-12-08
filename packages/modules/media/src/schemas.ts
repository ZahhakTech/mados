// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import * as z from 'zod';
import { MEDIA_KINDS } from './detect.ts';
import { BoundedInstant } from '@mados/shared/local-time';

export const Instant = BoundedInstant;
export const MediaKind = z.enum(MEDIA_KINDS);
export const Name = z.string().trim().min(1).max(255);

export const PageInput = { cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() };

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

export const ImageOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('crop'), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), width: z.number().int().positive(), height: z.number().int().positive() }),
  z.object({ op: z.literal('resize'), width: z.number().int().positive(), height: z.number().int().positive() }),
  z.object({ op: z.literal('rotate'), degrees: z.union([z.literal(90), z.literal(180), z.literal(270)]) }),
  z.object({ op: z.literal('flip'), axis: z.enum(['horizontal', 'vertical']) }),
  z.object({ op: z.literal('adjust'), brightness: z.number().optional(), contrast: z.number().optional(), saturation: z.number().optional() }),
  z.object({ op: z.literal('text'), text: z.string().min(1).max(500), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), size: z.number().int().positive().max(512).optional(), color: z.string().optional() }),
]);

export const Ids = z.array(Id).min(1).max(1000);
