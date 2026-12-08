// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Instant, Money } from './shared-stage3.ts';
import { Id, contract, z } from './shared.ts';

export const SnapshotItemKind = z.enum([
  'pipeline', 'workflow', 'calendar', 'form', 'site', 'email-template', 'custom-field', 'custom-object', 'custom-value', 'role', 'live-ai-agent', 'snippet', 'tag', 'setting', 'campaign-template', 'course',
  'dashboard', 'project-template', 'ai-skill', 'document-template', 'ad-template', 'knowledge-base', 'help-article', 'review-widget', 'calendar-group', 'trigger-link',
  'product', 'membership-offer',
  'chat-widget', 'review-settings',
]);
export const BindingKind = z.enum(['phone-number', 'payment-account', 'user', 'channel-account', 'calendar-connection', 'sending-domain']);

export const SnapshotItem = z.object({
  kind: SnapshotItemKind,
  sourceId: Id,
  name: z.string(),
  neededBy: z.array(z.string()),
});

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

export const Choice = z.union([z.object({ kind: SnapshotItemKind, id: Id }), z.object({ kind: SnapshotItemKind, all: z.literal(true) })]);

export const SnapshotCreate = contract({
  name: 'snapshots.create',
  input: z.object({ name: z.string().trim().min(1), fromSubAccountId: Id, items: z.array(Choice) }),
  output: Snapshot,
  errors: {
    forbidden: 'no create in Snapshots',
    not_found: 'a Sub-account outside the caller\'s reach',
    invalid_input: 'fields[].path "items": nothing chosen (the message says to choose at least one item); "items.<n>": a kind that cannot be copied',
  },
});

export const SnapshotUpdate = contract({
  name: 'snapshots.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), items: z.array(Choice).optional() }),
  output: Snapshot,
  errors: { forbidden: 'no edit in Snapshots', invalid_input: 'as snapshots.create' },
});

export const SnapshotGet = contract({
  name: 'snapshots.get',
  input: z.object({ id: Id, files: z.boolean().optional() }),
  output: Snapshot.extend({ files: z.array(z.object({ path: z.string(), contentBase64: z.string() })).nullable() }),
  errors: { not_found: "another Account's Snapshot", forbidden: 'files of a protected copy' },
});

export const SnapshotList = contract({ name: 'snapshots.list', input: z.object({}), output: z.object({ snapshots: z.array(Snapshot) }), errors: {} });

export const SnapshotDelete = contract({
  name: 'snapshots.delete',
  input: z.object({ id: Id, version: z.number().int().optional() }),
  output: Snapshot,
  errors: { forbidden: 'no delete in Snapshots' },
});

export const Clash = z.object({ kind: SnapshotItemKind, name: z.string(), existingId: Id, editedLocally: z.boolean() });

export const ApplyPreview = contract({
  name: 'snapshots.apply.preview',
  input: z.object({ id: Id.optional(), starterId: z.string().optional(), version: z.number().int().optional(), subAccountIds: z.array(Id).min(1) }),
  output: z.object({ results: z.array(z.object({ subAccountId: Id, add: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })), clashes: z.array(Clash), bindings: z.array(z.object({ kind: BindingKind, name: z.string() })) })) }),
  errors: { not_found: 'a Snapshot, version or Sub-account out of reach', invalid_input: 'fields[].path "version": deleted or missing (the message names it); "starterId": no such starter (the message names it)' },
});

export const Copied = z.object({ kind: SnapshotItemKind, sourceId: Id, newId: Id, name: z.string(), enabled: z.boolean() });

export const JobResult = z.object({
  subAccountId: Id,
  status: z.enum(['pending', 'done', 'failed', 'skipped']),
  copied: z.array(Copied),
  kept: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })),
  error: z.string().nullable(),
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

const Replace = z.array(z.object({ subAccountId: Id, kind: SnapshotItemKind, name: z.string() })).optional();

export const SnapshotApply = contract({
  name: 'snapshots.apply',
  input: z.object({ id: Id.optional(), starterId: z.string().optional(), version: z.number().int().optional(), subAccountIds: z.array(Id).min(1), replace: Replace, retryOf: Id.optional() }),
  output: Job,
  errors: {
    forbidden: 'no edit in Snapshots',
    ...ApplyPreview.errors,
    approval_required: 'an internal agent applying a Snapshot that holds a Role: it changes permissions',
  },
});

export const HistoryGet = contract({
  name: 'snapshots.history.get',
  input: z.object({ jobId: Id.optional(), subAccountId: Id.optional(), snapshotId: Id.optional() }),
  output: z.object({ jobs: z.array(Job) }),
  errors: { not_found: 'out of reach' },
});

export const UpdatePreview = contract({
  name: 'snapshots.update-applied.preview',
  input: z.object({ id: Id, version: z.number().int(), subAccountIds: z.array(Id).optional() }),
  output: z.object({ results: z.array(z.object({ subAccountId: Id, from: z.number().int(), changed: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })), editedLocally: z.array(z.object({ kind: SnapshotItemKind, name: z.string() })) })) }),
  errors: { invalid_input: 'fields[].path "subAccountIds": already on that version (the message says there is nothing to update)' },
});

export const UpdateApplied = contract({
  name: 'snapshots.update-applied',
  input: z.object({ id: Id, version: z.number().int(), subAccountIds: z.array(Id).optional(), replace: Replace, stageSize: z.number().int().min(1).optional() }),
  output: Job,
  errors: { forbidden: 'no edit in Snapshots', invalid_input: 'as snapshots.update-applied.preview' },
});

export const JobPause = contract({
  name: 'snapshots.jobs.pause',
  input: z.object({ jobId: Id, resume: z.boolean().optional() }),
  output: Job,
  errors: { forbidden: 'no edit in Snapshots', not_found: 'out of reach', invalid_input: 'fields[].path "jobId": the job is finished or failed' },
});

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

export const ShareLinkCreate = contract({
  name: 'snapshots.share-links.create',
  input: z.object({ id: Id, version: z.number().int().optional(), expiresAt: Instant.optional(), protected: z.boolean().optional(), price: Money.optional() }),
  output: ShareLink,
  errors: {
    forbidden: 'no export in Snapshots, a price without manage-settings, or a protected copy',
    invalid_input: 'fields[].path "price": no working Payment account (the message names it), or below zero; "expiresAt": in the past',
  },
});

export const ShareLinkRevoke = contract({ name: 'snapshots.share-links.revoke', input: z.object({ id: Id }), output: ShareLink, errors: { forbidden: 'no export in Snapshots' } });

export const SnapshotImport = contract({
  name: 'snapshots.import',
  input: z.object({ token: z.string().min(1) }),
  output: Snapshot,
  errors: { invalid_input: 'fields[].path "token": expired or revoked (the message says which), or priced (snapshots.purchase buys it)', not_found: 'no such link' },
});

export const SnapshotPurchase = contract({
  name: 'snapshots.purchase',
  input: z.object({ token: z.string().min(1), card: z.string() }),
  output: z.object({ status: z.enum(['paid', 'pending']), paymentId: z.string().nullable(), snapshot: Snapshot.nullable() }),
  errors: {
    invalid_input: 'fields[].path "card": declined (the message gives the reason); "token": not priced, expired or revoked',
    approval_required: "an internal agent above its Grant's spending cap",
  },
});

export const Starter = z.object({ id: z.string(), name: z.string(), businessType: z.string(), healthcare: z.boolean() });
export const StarterList = contract({ name: 'snapshots.starters.list', input: z.object({}), output: z.object({ starters: z.array(Starter) }), errors: {} });

export const SnapshotCopy = contract({
  name: 'snapshots.copy',
  input: z.object({ starterId: z.string(), name: z.string().optional() }),
  output: Snapshot,
  errors: { forbidden: 'no create in Snapshots', invalid_input: 'fields[].path "starterId": no such starter (the message names it)' },
});
