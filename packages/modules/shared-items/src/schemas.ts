// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const Id = z.uuid();
export const Instant = BoundedOffsetInstant;

export const ITEM_KINDS = ['pipeline', 'workflow', 'calendar', 'role', 'custom-value', 'setting', 'email-template', 'snippet', 'form', 'live-ai-agent', 'dashboard', 'project-template', 'ai-skill', 'campaign-template', 'document-template', 'help-article', 'site'] as const;
export const ItemKind = z.enum(ITEM_KINDS);

export const Binding = z.object({
  name: z.string(),
  kind: z.enum(['user', 'phone-number', 'payment-account', 'channel-account', 'calendar-connection', 'sending-domain']),
  value: z.string().nullable(),
});

export const Copy = z.object({
  subAccountId: Id,
  objectId: Id,
  version: z.number().int().min(1),
  state: z.enum(['following', 'overridden']),
  readOnly: z.boolean(),
  enabled: z.boolean(),
  bindings: z.array(Binding),
});

export const Saved = z.object({
  userId: Id.nullable(),
  userName: z.string().nullable(),
  subAccountId: Id,
  subAccountName: z.string().nullable(),
});

export const SharedItem = z.object({
  id: Id,
  kind: ItemKind,
  name: z.string(),
  version: z.number().int().min(1),
  definition: z.unknown(),
  locked: z.boolean(),
  saved: Saved.nullable(),
  copies: z.array(Copy),
});

export const LinkResult = z.object({
  subAccountId: Id,
  ok: z.boolean(),
  copy: Copy.nullable(),
  clash: z.object({ id: Id, name: z.string() }).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});

export const Change = z.object({ path: z.string(), description: z.string() });

export const PushResult = z.object({
  subAccountId: Id,
  status: z.enum(['pending', 'updated', 'skipped', 'failed', 'rolled-back']),
  reason: z.string().nullable(),
});

export const Push = z.object({
  id: Id,
  itemId: Id,
  version: z.number().int(),
  status: z.enum(['running', 'paused', 'finished', 'rolled-back']),
  stageSize: z.number().int().min(1),
  results: z.array(PushResult),
  entryId: Id.nullable(),
  startedAt: Instant,
});

export const PushPreview = z.object({ update: z.array(Id), skipped: z.array(z.object({ subAccountId: Id, reason: z.string() })) });
