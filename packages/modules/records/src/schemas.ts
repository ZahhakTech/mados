// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, Id, PrincipalRef, Purpose, RecordKind } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant } from '@mados/shared/local-time';

export const RecordFile = z.object({
  id: Id,
  recordId: Id,
  name: z.string(),
  contentType: z.string(),
  size: z.number().int(),
  folderId: Id.nullable(),
  fieldId: Id.nullable(),
  deletedAt: BoundedInstant.nullable(),
});
export const FileFolder = z.object({ id: Id, recordId: Id, name: z.string(), parentId: Id.nullable() });

export const Note = z.object({
  id: Id,
  recordIds: z.array(Id),
  body: z.string(),
  attachments: z.array(z.object({ fileId: Id, name: z.string() })),
  mentionIds: z.array(Id),
  unnotified: z.array(z.object({ userId: Id, reason: z.string() })),
  version: z.number().int(),
  createdBy: PrincipalRef,
  deletedAt: BoundedInstant.nullable(),
});
export const Attachment = z.object({ name: z.string().min(1), contentType: z.string().min(1), contentBase64: z.string() });
export const TIMELINE_TYPES = ['message', 'call', 'note', 'task', 'appointment', 'payment', 'document', 'field-change', 'review', 'review-request', 'link-click', 'page-view', 'opportunity', 'tag', 'form'] as const;

export const LinkLabel = z.object({
  id: Id,
  name: z.string(),
  otherName: z.string(),
  fromKind: RecordKind,
  toKind: RecordKind,
  fromMany: z.boolean(),
  toMany: z.boolean(),
  automatic: z.boolean(),
});
export const Link = z.object({ id: Id, fromId: Id, toId: Id, labelId: Id, primaryFor: z.array(Id).describe('The ends this link is the primary link of, each for its own side: none, one or both.') });
export const ConversationLink = z.object({ id: Id, conversationId: Id, messageIds: z.array(Id).nullable(), recordId: Id });

export const Selection = z.union([z.object({ ids: z.array(Id) }), z.object({ filter: Filter }), z.object({ smartListId: Id })]);
export const BulkAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tags.add'), tags: z.array(z.string()).min(1) }),
  z.object({ type: z.literal('tags.remove'), tags: z.array(z.string()).min(1) }),
  z.object({ type: z.literal('update'), field: z.string(), value: z.unknown() }),
  z.object({ type: z.literal('delete') }),
  z.object({ type: z.literal('enrol'), workflowId: Id }),
  z.object({
    type: z.literal('send'),
    channel: z.enum(['sms', 'email']),
    body: z.string(),
    subject: z.string().optional(),
    channelAccountId: Id.optional(),
    from: z.string().optional(),
    fromName: z.string().trim().min(1).max(200).optional(),
    replyTo: z.string().max(320).optional(),
    emailTemplateId: Id.optional(),
    emailTemplateVersion: z.number().int().positive().optional(),
    previewText: z.string().max(500).optional(),
    variables: z
      .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/, 'A merge value is named like rss.title: letters, digits and underscores, parts joined by dots.').max(100), z.string().max(200_000))
      .refine((values) => Object.keys(values).length <= 50, 'At most 50 merge values.')
      .optional(),
    purpose: Purpose.optional(),
  }),
  z.object({
    type: z.literal('review-request'),
    channel: z.enum(['sms', 'email', 'whatsapp']).optional(),
    message: z.string().trim().min(1).max(1_600).optional(),
    override: z.boolean().optional(),
  }),
]);
export const BulkJob = z.object({
  id: Id,
  kind: RecordKind,
  action: z.object({ type: z.string() }).loose(),
  status: z.enum(['scheduled', 'queued', 'running', 'waiting', 'finished', 'cancelled']),
  total: z.number().int(),
  done: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  notStarted: z.number().int(),
  progress: z.number(),
  createdBy: PrincipalRef,
  startAt: BoundedInstant.nullable().optional(),
  batch: z.object({ size: z.number().int(), everyMinutes: z.number().int() }).nullable().optional(),
  createdAt: BoundedInstant.optional(),
  finishedAt: BoundedInstant.nullable().optional(),
  waitingFor: z.object({ kind: z.enum(['schedule', 'batch', 'wallet', 'cap', 'approval', 'paused']), detail: z.string() }).nullable().optional(),
  replied: z.number().int().optional(),
  source: z.object({ module: z.string(), id: Id }).nullable().optional(),
});
export const BulkResult = z.object({ recordId: Id, outcome: z.enum(['done', 'skipped', 'failed', 'not-started', 'conflict']), reason: z.string().nullable() });

export const ActivityEntry = z.object({
  id: Id,
  at: BoundedInstant,
  action: z.string(),
  actionClass: z.enum(['reversible', 'compensatable', 'irreversible']),
  principal: PrincipalRef,
  onBehalfOf: z.string().nullable(),
  undoOf: Id.nullable(),
  subAccountId: Id.nullable().optional(),
  lines: z.array(z.object({ recordKind: z.string(), recordId: Id, before: z.unknown(), after: z.unknown() })),
});
