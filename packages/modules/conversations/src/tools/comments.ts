// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, actingUser, dbOf, findRecords, forbidden, invalid, iso, isoOf, isAdmin, notFound, placeOf, recordTool, requireStaff, kept, userSeesRecord } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import * as z from 'zod';
import { COMMENT, CONVERSATION, changeObject, logObject, updateObject, type Row, str } from '../objects.ts';
import { Comment } from '../schemas.ts';
import { MODULE, authorOf, insertMessage, liveConversationOf, messageRow, seesContact, visibleConversation } from '../store.ts';
import { databaseNow } from '@mados/db';

function commentOut(row: Row): z.input<typeof Comment> {
  return {
    id: row.id,
    conversationId: str(row['conversation_id']),
    body: str(row['body']),
    authorId: str(row['author_id']),
    internal: true,
    mentionIds: (row['mention_ids'] as string[]) ?? [],
    unreachedMentionIds: (row['unreached_mention_ids'] as string[]) ?? [],
    createdAt: isoOf(row['created_at'] as Date, 'created_at'),
    editedAt: iso((row['edited_at'] as Date | null) ?? null),
    deletedAt: iso((row['deleted_at'] as Date | null) ?? null),
  };
}

async function addComment(context: ToolContext, conversationId: string, body: string, mentionIds: readonly string[]): Promise<z.input<typeof Comment>> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  if (body.trim() === '') throw invalid('body', 'The comment is empty: write something.');
  const user = actingUser(context.tenant);
  const author = user !== null ? { kind: 'user', id: user } : context.tenant.principal.kind === 'workflow' ? authorOf(context) : null;
  if (author === null) throw forbidden('Comments are written by a User, an agent acting for one, or a workflow.');
  const conversation = await visibleConversation(context, db, place, conversationId);
  const contactId = str(conversation['contact_id']);
  const contact = (await findRecords(db, place, [contactId])).get(contactId);
  const mentions = [...new Set(mentionIds)];
  const unreached: string[] = [];
  for (const [i, userId] of mentions.entries()) {
    await requireStaff(db, place, userId, `mentionIds.${i}`);
    if (!contact || !(await userSeesRecord(db, place, userId, contact))) unreached.push(userId);
  }
  const row = await insertMessage(db, place, {
    conversationId: conversation.id,
    contactId,
    kind: 'comment',
    direction: 'internal',
    channel: str(conversation['channel']),
    channelAccountId: null,
    from: null,
    to: [],
    body,
    status: 'received',
    author,
    mentionIds: mentions,
    unreachedMentionIds: unreached,
  }, context.now());
  if (!row) throw new Error('a new comment came back empty');
  logObject(context, COMMENT, null, row);
  const reached = mentions.filter((id) => !unreached.includes(id) && id !== user);
  context.activity.event({ type: 'conversations.comment.added', schemaVersion: 1, recordKind: CONVERSATION.kind, recordId: conversation.id, data: { commentId: row.id, conversationId: conversation.id, mentionIds: mentions, notify: reached } });
  return commentOut(row);
}

export function commentTools(): AnyTool[] {
  const add = recordTool({
    name: 'conversations.comments.add',
    title: 'Comment on a conversation',
    description:
      "Adds an internal comment to a conversation. It is never sent to the Contact and does not count as a reply. Mentioned Users get a Notification, unless they cannot see the conversation: those come back in unreachedMentionIds. A workflow's comment is written as the workflow.",
    input: z.object({ conversationId: Id, body: z.string().max(10_000), mentionIds: z.array(Id).max(50).default([]) }),
    output: Comment,
    tables: ['messages'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ conversationId: EXAMPLE_ID, body: 'Can you call her back?' }],
    handler: (input, context) => addComment(context, input.conversationId, input.body, input.mentionIds),
  });

  const addForContact = recordTool({
    name: 'conversations.comments.contact.add',
    title: "Comment on a Contact's conversation",
    description:
      "Adds an internal comment to a Contact's newest conversation (never one of their comments on a post), as a workflow's step does for its enrolled Contact, written as the workflow. It is never sent to the Contact. A Contact with no conversation yet gets no comment: comment is null.",
    input: z.object({ contactId: Id, body: z.string().max(10_000), mentionIds: z.array(Id).max(50).default([]) }),
    output: z.object({ comment: Comment.nullable() }),
    tables: ['messages'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ contactId: EXAMPLE_ID, body: 'She asked about whitening: call her back.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.body.trim() === '') throw invalid('body', 'The comment is empty: write something.');
      if (!(await seesContact(context, db, place, input.contactId))) throw notFound();
      const newest = await liveConversationOf(db, place, input.contactId);
      if (!newest) return kept(context, { comment: null });
      return { comment: await addComment(context, newest.id, input.body, input.mentionIds) };
    },
  });

  async function own(context: Parameters<typeof add.handler>[1], id: string): Promise<Row> {
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const row = await messageRow(db, place, id, true);
    if (!row || row['kind'] !== 'comment' || row['deleted_at'] !== null) throw notFound();
    if (!(await seesContact(context, db, place, str(row['contact_id'])))) throw notFound();
    await visibleConversation(context, db, place, str(row['conversation_id']));
    return row;
  }

  const update = recordTool({
    name: 'conversations.comments.update',
    title: 'Edit a comment',
    description: 'Changes the text of your own comment. It shows as edited, and the Activity log keeps the earlier text.',
    input: z.object({ id: Id, body: z.string().max(10_000) }),
    output: Comment,
    tables: ['messages'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, body: 'Called her: all sorted.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await own(context, input.id);
      if (row['author_id'] !== actingUser(context.tenant)) throw forbidden('Only the comment\'s author may edit it.');
      if (input.body.trim() === '') throw invalid('body', 'The comment is empty: write something, or delete the comment.');
      if (row['body'] === input.body) return kept(context, commentOut(row));
      const after = await changeObject(context, db, place, COMMENT, row, { body: input.body, edited_at: new Date(context.now()).toISOString() });
      return commentOut(after);
    },
  });

  const remove = recordTool({
    name: 'conversations.comments.delete',
    title: 'Delete a comment',
    description: 'Deletes a comment. Its author may delete it, and so may an Admin. Undo brings it back in its place.',
    input: z.object({ id: Id }),
    output: Comment,
    tables: ['messages'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await own(context, input.id);
      if (row['author_id'] !== actingUser(context.tenant) && !(await isAdmin(context, place, MODULE))) throw forbidden('Only the comment\'s author, or an Admin, may delete it.');
      const after = await updateObject(db, place, COMMENT, row.id, { deleted_at: (await databaseNow(db)).toISOString() });
      logObject(context, COMMENT, row, after);
      return commentOut(after);
    },
  });

  return [add, addForContact, update, remove];
}
