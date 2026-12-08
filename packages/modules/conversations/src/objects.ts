// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import { sameValue } from '@mados/shared';
import { actingUser, changed, dbOf, json, one, rows, rowSnapshot, tableRelation, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { databaseNow } from '@mados/db';

type ColumnType = 'value' | 'json' | 'time' | 'uuids' | 'texts';

interface Column {
  column: string;
  type?: ColumnType;
  readOnly?: boolean;
}

export interface ObjectSpec {
  kind: string;
  table: string;
  columns: Readonly<Record<string, Column>>;
}

const col = (column: string, type: ColumnType = 'value', readOnly = false): Column => ({ column, type, readOnly });

export const CONVERSATION: ObjectSpec = {
  kind: 'conversation',
  table: 'conversations',
  columns: {
    contactId: col('contact_id'),
    recordId: col('contact_id', 'value', true),
    status: col('status'),
    statusBeforeSpam: col('status_before_spam'),
    snoozedUntil: col('snoozed_until', 'time'),
    starred: col('starred'),
    unreadCount: col('unread_count'),
    assigneeId: col('assignee_id'),
    suggestedReply: col('suggested_reply'),
    postId: col('post_id', 'value', true),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const MESSAGE: ObjectSpec = {
  kind: 'message',
  table: 'messages',
  columns: {
    conversationId: col('conversation_id', 'value', true),
    contactId: col('contact_id', 'value', true),
    recordId: col('contact_id', 'value', true),
    channel: col('channel', 'value', true),
    direction: col('direction', 'value', true),
    status: col('status'),
    statusDetail: col('status_detail'),
    statusHistory: col('status_history', 'json'),
    socialComment: col('social_comment', 'json'),
    call: col('call', 'json'),
    ticketId: col('ticket_id'),
    reactions: col('reactions', 'json'),
    edits: col('edits', 'json'),
    editedAt: col('edited_at', 'time'),
    unsentAt: col('unsent_at', 'time'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const COMMENT: ObjectSpec = {
  kind: 'comment',
  table: 'messages',
  columns: {
    conversationId: col('conversation_id', 'value', true),
    recordId: col('contact_id', 'value', true),
    authorId: col('author_id', 'value', true),
    body: col('body'),
    mentionIds: col('mention_ids', 'uuids'),
    unreachedMentionIds: col('unreached_mention_ids', 'uuids'),
    editedAt: col('edited_at', 'time'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const ATTACHMENT: ObjectSpec = {
  kind: 'attachment',
  table: 'message_attachments',
  columns: {
    conversationId: col('conversation_id', 'value', true),
    fileName: col('file_name', 'value', true),
    contentType: col('content_type', 'value', true),
    sizeBytes: col('size_bytes', 'value', true),
    blocked: col('blocked'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const DRAFT: ObjectSpec = {
  kind: 'draft',
  table: 'conversation_drafts',
  columns: {
    conversationId: col('conversation_id', 'value', true),
    userId: col('user_id', 'value', true),
    body: col('body'),
    savedAt: col('saved_at', 'time'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export async function draftsSeen(context: ToolContext, place: Place, ids: readonly string[]): Promise<Set<string>> {
  const user = actingUser(context.tenant);
  if (user === null || ids.length === 0) return new Set();
  const mine = await rows<{ id: string }>(
    dbOf(context),
    'SELECT id FROM conversation_drafts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND user_id = $4',
    [place.subAccountId, place.accountId, [...ids], user],
  );
  return new Set(mine.map((r) => r.id));
}

export const TYPING: ObjectSpec = {
  kind: 'typing',
  table: 'conversation_typing',
  columns: { conversationId: col('conversation_id', 'value', true), until: col('until', 'time') },
};

export const VIEW: ObjectSpec = {
  kind: 'conversation-view',
  table: 'conversation_views',
  columns: {
    ownerId: col('owner_id', 'value', true),
    name: col('name'),
    filter: col('filter', 'json'),
    sharedWith: col('shared_with', 'json'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const SNIPPET: ObjectSpec = {
  kind: 'snippet',
  table: 'conversation_snippets',
  columns: { name: col('name'), body: col('body'), subject: col('subject'), folder: col('folder'), deletedAt: col('deleted_at', 'time') },
};

export const MANUAL_ACTION: ObjectSpec = {
  kind: 'manual-action',
  table: 'conversation_manual_actions',
  columns: {
    contactId: col('contact_id', 'value', true),
    kind: col('kind', 'value', true),
    message: col('message'),
    assigneeId: col('assignee_id'),
    workflowId: col('workflow_id', 'value', true),
    enrollmentId: col('enrollment_id', 'value', true),
    status: col('status'),
    doneBy: col('done_by'),
    doneAt: col('done_at', 'time'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const TEAM_CHAT: ObjectSpec = {
  kind: 'team-chat',
  table: 'team_chats',
  columns: { memberIds: col('member_ids'), name: col('name'), createdBy: col('created_by', 'value', true), lastMessageAt: col('last_message_at', 'time'), deletedAt: col('deleted_at', 'time') },
};

export const TEAM_CHAT_MESSAGE: ObjectSpec = {
  kind: 'team-chat-message',
  table: 'team_chat_messages',
  columns: { chatId: col('chat_id', 'value', true), authorId: col('author_id', 'value', true), body: col('body'), fileIds: col('file_ids', 'value', true), at: col('at', 'time', true), deletedAt: col('deleted_at', 'time') },
};

export const SLA_POLICY: ObjectSpec = {
  kind: 'sla-policy',
  table: 'sla_policies',
  columns: {
    conversationResponseMinutes: col('conversation_response_minutes'),
    tickets: col('tickets', 'json'),
    hours: col('hours', 'json'),
    warnMinutes: col('warn_minutes'),
    conversationDueSoonMinutes: col('conversation_due_soon_minutes'),
    conversationChannelMinutes: col('conversation_channel_minutes', 'json'),
    countAutomation: col('count_automation'),
    countAi: col('count_ai'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const CHANNEL_ACCOUNT: ObjectSpec = {
  kind: 'channel-account',
  table: 'channel_accounts',
  columns: {
    channel: col('channel', 'value', true),
    abilities: col('abilities', 'texts'),
    name: col('name'),
    address: col('address'),
    status: col('status'),
    statusReason: col('status_reason'),
    quality: col('quality', 'json'),
    standing: col('standing', 'json'),
    widget: col('widget', 'json'),
    disconnectedAt: col('disconnected_at', 'time'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const CHANNEL_PROVIDER: ObjectSpec = {
  kind: 'channel-provider',
  table: 'channel_providers',
  columns: {
    name: col('name'),
    webhookUrl: col('webhook_url'),
    abilities: col('abilities', 'texts'),
    channelAccountId: col('channel_account_id', 'value', true),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const TEMPLATE: ObjectSpec = {
  kind: 'whatsapp-template',
  table: 'whatsapp_templates',
  columns: {
    channelAccountId: col('channel_account_id', 'value', true),
    name: col('name', 'value', true),
    status: col('status'),
    rejectionReason: col('rejection_reason'),
    categoryChanged: col('category_changed'),
    header: col('header', 'json'),
    body: col('body'),
    variables: col('variables', 'json'),
    buttons: col('buttons', 'json'),
    cards: col('cards', 'json'),
    deletedAt: col('deleted_at', 'time'),
  },
};

export const OBJECT_SPECS: readonly ObjectSpec[] = [CONVERSATION, MESSAGE, COMMENT, ATTACHMENT, DRAFT, TYPING, VIEW, SNIPPET, MANUAL_ACTION, TEAM_CHAT, TEAM_CHAT_MESSAGE, SLA_POLICY, CHANNEL_ACCOUNT, CHANNEL_PROVIDER, TEMPLATE];

export type Row = Record<string, unknown> & { id: string; version: string | number };

export function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}


function toJson(value: unknown, type: ColumnType): unknown {
  if (value === null || value === undefined) return null;
  if (type === 'time') return value instanceof Date ? value.toISOString() : new Date(str(value)).toISOString();
  return value;
}

export function snapshotOf(spec: ObjectSpec, row: Row): JsonObject {
  const out: Record<string, unknown> = {};
  for (const [key, c] of Object.entries(spec.columns)) out[key] = toJson(row[c.column], c.type ?? 'value');
  return rowSnapshot(tableRelation(spec.table), json(out));
}

export async function loadObject(db: ClientBase, place: Place, spec: ObjectSpec, id: string, lock = false): Promise<Row | null> {
  const row = await one<Row>(db, `SELECT * FROM ${spec.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ?? null;
}

export async function updateObject(db: ClientBase, place: Place, spec: ObjectSpec, id: string, set: Record<string, unknown>): Promise<Row> {
  const entries = Object.entries(set);
  const types = new Map(Object.values(spec.columns).map((c) => [c.column, c.type ?? 'value']));
  const assignments = entries.map(([column], i) => {
    const type = types.get(column) ?? 'value';
    const cast = type === 'json' ? '::jsonb' : type === 'time' ? '::timestamptz' : type === 'uuids' ? '::uuid[]' : type === 'texts' ? '::text[]' : '';
    return `${column} = $${i + 4}${cast}`;
  });
  const values = entries.map(([column, value]) => ((types.get(column) ?? 'value') === 'json' && value !== null ? JSON.stringify(value) : value));
  const row = await one<Row>(
    db,
    `UPDATE ${spec.table} SET ${[...assignments, 'version = version + 1'].join(', ')} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, id, ...values],
  );
  if (!row) throw new Error(`${spec.kind} ${id} is gone`);
  return row;
}

export function logObject(context: ToolContext, spec: ObjectSpec, before: Row | null, after: Row): void {
  changed(
    context,
    spec.kind,
    after.id,
    before === null ? null : { value: snapshotOf(spec, before), version: Number(before.version) },
    { value: snapshotOf(spec, after), version: Number(after.version) },
  );
}

export async function changeObject(context: ToolContext, db: ClientBase, place: Place, spec: ObjectSpec, before: Row, set: Record<string, unknown>): Promise<Row> {
  const after = await updateObject(db, place, spec, before.id, set);
  logObject(context, spec, before, after);
  return after;
}

export function objectUndoTarget(spec: ObjectSpec): RecordUndoTarget {
  return {
    async lockVersion(db, place, id) {
      const row = await loadObject(db, place, spec, id, true);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state, was) {
      if (state === null || typeof state !== 'object') {
        const deleted = spec.columns['deletedAt'];
        if (!deleted || deleted.readOnly) throw new Error(`a ${spec.kind} line that made the object cannot be undone`);
        const row = await updateObject(db, place, spec, id, { [deleted.column]: (await databaseNow(db)).toISOString() });
        return { version: Number(row.version) };
      }
      const snapshot = state as Record<string, unknown>;
      const opposite = was && typeof was === 'object' ? was as Record<string, unknown> : undefined;
      const set: Record<string, unknown> = {};
      for (const [key, c] of Object.entries(spec.columns)) {
        if (c.readOnly || !(key in snapshot)) continue;
        if (opposite && key in opposite && sameValue(snapshot[key], opposite[key])) continue;
        set[c.column] = snapshot[key] ?? null;
      }
      const row = await updateObject(db, place, spec, id, set);
      return { version: Number(row.version) };
    },
    async describe(db, place, id) {
      const row = await loadObject(db, place, spec, id);
      if (!row) return 'it is gone';
      const name = row['name'] ?? row['body'] ?? row['status'];
      return typeof name === 'string' ? `it is now "${name.slice(0, 80)}"` : 'it was changed';
    },
  };
}
