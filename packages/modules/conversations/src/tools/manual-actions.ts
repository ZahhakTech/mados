// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, dbOf, EXAMPLE_ID, Id, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { MANUAL_ACTION, changeObject, loadObject, logObject, type Row, str } from '../objects.ts';
import { Instant } from '../schemas.ts';
import { MODULE, seesContact, visibleSql } from '../store.ts';

const ManualAction = z.object({
  id: Id,
  contactId: Id,
  kind: z.enum(['call', 'sms']),
  message: z.string().nullable(),
  assigneeId: Id.nullable(),
  workflowId: Id.nullable(),
  status: z.enum(['pending', 'done', 'skipped']),
  doneBy: Id.nullable(),
  doneAt: Instant.nullable(),
  createdAt: Instant,
});

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);

function actionOut(row: Row): z.input<typeof ManualAction> {
  return {
    id: row.id,
    contactId: str(row['contact_id']),
    kind: row['kind'] as 'call' | 'sms',
    message: (row['message'] as string | null) ?? null,
    assigneeId: (row['assignee_id'] as string | null) ?? null,
    workflowId: (row['workflow_id'] as string | null) ?? null,
    status: row['status'] as 'pending' | 'done' | 'skipped',
    doneBy: (row['done_by'] as string | null) ?? null,
    doneAt: iso(row['done_at']),
    createdAt: iso(row['created_at']) ?? new Date(0).toISOString(),
  };
}

async function liveAction(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<Row> {
  const row = await loadObject(db, place, MANUAL_ACTION, id, true);
  if (!row || row['deleted_at'] !== null || !(await seesContact(context, db, place, str(row['contact_id'])))) throw notFound();
  return row;
}

export function manualActionTools(deps: Deps): AnyTool[] {
  const create = recordTool({
    name: 'conversations.manual-actions.create',
    title: 'Queue a manual call or text',
    description:
      "Use this to queue a call to place or a text to send by hand to a Contact (a workflow's manual action step does), for a User (assigneeId; none: anyone may take it). A text's words are kept as given: a workflow fills its own, and any merge field left fills once when the text is sent.",
    input: z.object({
      contactId: Id,
      kind: z.enum(['call', 'sms']),
      message: z.string().max(10_000).optional(),
      assigneeId: Id.optional(),
      workflowId: Id.optional(),
      enrollmentId: Id.optional(),
    }),
    output: ManualAction,
    tables: ['conversation_manual_actions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ contactId: EXAMPLE_ID, kind: 'call' }, { contactId: EXAMPLE_ID, kind: 'sms', message: 'Hi {{contact.first_name|there}}, just checking in.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await seesContact(context, db, place, input.contactId))) throw notFound();
      if (input.kind === 'call' && input.message !== undefined) throw invalid('message', 'A call has no words to send; leave message out.');
      const row = await one<Row>(
        db,
        `INSERT INTO conversation_manual_actions (sub_account_id, account_id, id, contact_id, kind, message, assignee_id, workflow_id, enrollment_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [place.subAccountId, place.accountId, uuidv7(), input.contactId, input.kind, input.message ?? null, input.assigneeId ?? null, input.workflowId ?? null, input.enrollmentId ?? null, new Date(deps.now())],
      );
      if (!row) throw new Error('a new manual action came back empty');
      logObject(context, MANUAL_ACTION, null, row);
      return actionOut(row);
    },
  });

  const list = recordTool({
    name: 'conversations.manual-actions.list',
    title: 'List manual calls and texts',
    description:
      "Use this to see the calls and texts waiting to be done by hand (pending by default, oldest first), optionally of one kind, workflow or User (assigneeId, or 'me'), for the Contacts the caller sees.",
    input: z.object({
      status: z.enum(['pending', 'done', 'skipped']).optional(),
      kind: z.enum(['call', 'sms']).optional(),
      workflowId: Id.optional(),
      assigneeId: z.union([Id, z.literal('me')]).optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ actions: z.array(ManualAction), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { kind: 'call', assigneeId: 'me' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
      if (!Number.isInteger(offset) || offset < 0) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      const params: unknown[] = [place.subAccountId, place.accountId, input.status ?? 'pending'];
      const where = ['a.sub_account_id = $1', 'a.account_id = $2', 'a.status = $3', 'a.deleted_at IS NULL', visibleSql('a.contact_id', context.visibility, params)];
      if (input.kind !== undefined) where.push(`a.kind = $${params.push(input.kind)}`);
      if (input.workflowId !== undefined) where.push(`a.workflow_id = $${params.push(input.workflowId)}`);
      if (input.assigneeId !== undefined) {
        const who = input.assigneeId === 'me' ? actingUser(context.tenant) : input.assigneeId;
        where.push(who === null ? 'FALSE' : `a.assignee_id = $${params.push(who)}`);
      }
      const found = await rows<Row>(db, `SELECT a.* FROM conversation_manual_actions a WHERE ${where.join(' AND ')} ORDER BY a.created_at, a.id LIMIT ${limit + 1} OFFSET ${offset}`, params);
      return { actions: found.slice(0, limit).map(actionOut), cursor: found.length > limit ? String(offset + limit) : null };
    },
  });

  const settle = (status: 'done' | 'skipped') =>
    recordTool({
      name: status === 'done' ? 'conversations.manual-actions.complete' : 'conversations.manual-actions.skip',
      title: status === 'done' ? 'Mark a manual call or text done' : 'Skip a manual call or text',
      description:
        status === 'done'
          ? 'Use this once the call was placed or the text sent by hand: it leaves the queue as done, by the caller. Undo puts it back.'
          : 'Use this to take a call or text out of the queue without doing it. Undo puts it back.',
      input: z.object({ id: Id }),
      output: ManualAction,
      tables: ['conversation_manual_actions'],
      actionClass: 'reversible',
      permission: { module: MODULE, action: 'edit' },
      examples: [{ id: EXAMPLE_ID }],
      handler: async (input, context) => {
        const db = dbOf(context);
        const place = placeOf(context.tenant);
        const row = await liveAction(context, db, place, input.id);
        if (row['status'] === status) return kept(context, actionOut(row));
        if (row['status'] !== 'pending') throw invalid('id', `This ${str(row['kind']) === 'call' ? 'call' : 'text'} was already ${str(row['status'])}.`);
        return actionOut(await changeObject(context, db, place, MANUAL_ACTION, row, { status, done_by: actingUser(context.tenant), done_at: new Date(deps.now()).toISOString() }));
      },
    });

  return [create, list, settle('done'), settle('skipped')];
}
