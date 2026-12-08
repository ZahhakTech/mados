// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { jsonParam } from '@mados/record-core';
import * as z from 'zod';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const Id = z.uuid();
export const Instant = BoundedOffsetInstant;
export const Money = z.object({ amountMicros: z.number().int(), currency: z.string().length(3) });

export const SNAPSHOT_KINDS = [
  'pipeline', 'workflow', 'calendar', 'form', 'site', 'email-template', 'custom-field', 'custom-object', 'custom-value', 'role', 'live-ai-agent', 'snippet', 'tag', 'setting', 'campaign-template', 'course',
  'dashboard', 'project-template', 'ai-skill', 'document-template', 'invoice-template', 'ad-template', 'knowledge-base', 'help-article', 'review-widget', 'calendar-group', 'trigger-link',
  'product', 'membership-offer',
  'chat-widget', 'review-settings',
] as const;
export const SnapshotItemKind = z.enum(SNAPSHOT_KINDS);
export const BindingKind = z.enum(['phone-number', 'payment-account', 'user', 'channel-account', 'calendar-connection', 'sending-domain']);

export const SnapshotItem = z.object({ kind: SnapshotItemKind, sourceId: Id, name: z.string(), neededBy: z.array(z.string()) });

export const SnapshotVersion = z.object({
  version: z.number().int().min(1),
  createdAt: Instant,
  fromSubAccountId: Id.nullable(),
  items: z.array(SnapshotItem),
  bindings: z.array(z.object({ kind: BindingKind, name: z.string(), neededBy: z.array(z.string()) })),
  counts: z.record(z.string(), z.number().int()),
});

export const Snapshot = z.object({
  id: Id,
  name: z.string(),
  latestVersion: z.number().int().min(1),
  versions: z.array(SnapshotVersion),
  source: z.object({ kind: z.enum(['own', 'shared', 'purchased', 'starter']), name: z.string().nullable() }),
  protected: z.boolean(),
  deletedAt: Instant.nullable(),
});

export const Choice = z.union([z.object({ kind: z.string(), id: Id }), z.object({ kind: z.string(), all: z.literal(true) })]);

export const Clash = z.object({ kind: SnapshotItemKind, name: z.string(), existingId: Id, editedLocally: z.boolean() });

export const Copied = z.object({ kind: SnapshotItemKind, sourceId: Id, newId: Id, name: z.string(), enabled: z.boolean() });

export const JobResult = z.object({
  subAccountId: Id,
  status: z.enum(['pending', 'done', 'failed', 'skipped']),
  copied: z.array(Copied),
  kept: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })),
  error: z.string().nullable(),
  warnings: z.array(z.string()).default([]),
});

export const Job = z.object({
  jobId: Id,
  kind: z.enum(['apply', 'update']),
  snapshotId: Id.nullable(),
  starterId: z.string().nullable(),
  version: z.number().int().nullable(),
  status: z.enum(['running', 'paused', 'finished', 'failed']),
  attempt: z.number().int().min(1),
  results: z.array(JobResult),
  entryId: Id.nullable(),
  at: Instant,
});

export const SkipItem = z.union([z.object({ kind: SnapshotItemKind, sourceId: Id }), z.object({ kind: SnapshotItemKind, all: z.literal(true) })]);
export const Skip = z
  .preprocess((value) => (value === undefined || Array.isArray(value) ? value : [value]), z.array(jsonParam(SkipItem)))
  .optional()
  .describe(
    "Items of the version to leave out: { kind, sourceId } for one (sourceIds from the preview's kinds), or { kind, all: true } for a whole kind. An item that a kept item refers to can only be left out where the Sub-account already has it from this Snapshot; elsewhere the call is refused naming both, so keep it or leave out what needs it too.",
  );

export const SourceKinds = z.array(z.object({ kind: SnapshotItemKind, items: z.array(z.object({ sourceId: Id, name: z.string(), needs: z.array(Id) })) }));

export const Replace = z.array(z.object({ subAccountId: Id, kind: SnapshotItemKind, name: z.string() })).optional();

export const ShareLink = z.object({
  id: Id,
  snapshotId: Id,
  version: z.number().int().nullable(),
  url: z.url(),
  token: z.string(),
  expiresAt: Instant.nullable(),
  protected: z.boolean(),
  price: Money.nullable(),
  status: z.enum(['active', 'revoked', 'expired']),
});

export const Starter = z.object({ id: z.string(), name: z.string(), businessType: z.string(), healthcare: z.boolean() });
