// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, findRecords, invalid, notFound, one, placeOf, recordTool, rows, standardValues, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { CONVERSATION, MESSAGE, changeObject, logObject, updateObject, type Row } from '../objects.ts';
import { Instant, TicketStatus } from '../schemas.ts';
import { TICKETS, everyoneSightSql, insertMessage } from '../store.ts';
import { TICKET_COLUMNS, TICKET_KIND, insertTicket, logTicket, ticketOnInbound, ticketRow, type TicketRow } from '../tickets.ts';

const PortalTicket = z.object({
  id: Id,
  subject: z.string(),
  status: TicketStatus,
  createdAt: Instant,
  messages: z.array(z.object({ id: Id, body: z.string(), direction: z.enum(['inbound', 'outbound']), at: Instant })),
});

const MEMBER = ['member'] as const;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Member's own Tickets, not configuration." } as const;

export async function memberContact(context: ToolContext, db: ClientBase, place: Place): Promise<string> {
  const id = context.tenant.principal.id;
  const record = (await findRecords(db, place, [id])).get(id);
  if (!record || record.kind !== 'contact' || record.deletedAt !== null) throw notFound();
  return id;
}

async function portalOut(context: ToolContext, db: ClientBase, place: Place, list: readonly TicketRow[]) {
  if (list.length === 0) return [];
  const params: unknown[] = [place.subAccountId, place.accountId, list.map((t) => t.conversation_id)];
  const everyone = await everyoneSightSql(context, place, params);
  const messages = await rows<{ id: string; body: string; direction: 'inbound' | 'outbound'; at: Date; conversation_id: string }>(
    db,
    `SELECT m.id, m.body, m.direction, m.at, m.conversation_id FROM messages m
      WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = ANY ($3::uuid[]) AND m.kind = 'message' AND m.direction IN ('inbound', 'outbound')
        AND m.deleted_at IS NULL AND ${everyone} ORDER BY m.at, m.id`,
    params,
  );
  return list.map((t) => ({
    id: t.id,
    subject: t.subject,
    status: t.status,
    createdAt: t.created_at.toISOString(),
    messages: messages.filter((m) => m.conversation_id === t.conversation_id && m.at.getTime() >= t.created_at.getTime()).map((m) => ({ id: m.id, body: m.body, direction: m.direction, at: m.at.toISOString() })),
  }));
}

export function portalTools(deps: Deps): AnyTool[] {
  const create = recordTool({
    name: 'portal-tickets.create',
    title: 'Open a Ticket in the Client Portal',
    description:
      "A Member opens a Ticket from the Client Portal with a subject and a message. It opens in a new conversation on their email, so staff answer it from the inbox; replies show on the portal Ticket and reach the Member by email.",
    input: z.object({ subject: z.string().trim().min(1).max(200), body: z.string().max(20_000) }),
    output: PortalTicket,
    tables: ['records', 'record_state', 'tickets', 'conversations', 'messages'],
    actionClass: 'reversible',
    permission: { module: TICKETS, action: 'create' },
    principals: MEMBER,
    portalPart: 'tickets',
    copy: COPY,
    examples: [{ subject: 'Blender arrived broken', body: 'The jug is cracked.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const body = input.body.trim();
      if (body === '') throw invalid('body', 'The message needs text; say what the Ticket is about.');
      const contactId = await memberContact(context, db, place);
      const found = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId)?.['email'];
      const email = typeof found === 'string' ? found : '';
      const at = new Date(deps.now());
      const made = await one<Row>(
        db,
        `INSERT INTO conversations (sub_account_id, account_id, id, contact_id, channel, channel_account_id, contact_verified, also_matched_contact_ids)
         VALUES ($1, $2, $3, $4, 'email', NULL, true, '{}'::uuid[]) RETURNING *`,
        [place.subAccountId, place.accountId, uuidv7(), contactId],
      );
      if (!made) throw new Error('a new conversation came back empty');
      const ticket = await insertTicket(db, place, { conversationId: made.id, contactId, subject: input.subject, priority: 'normal', assigneeId: null, openedAt: at });
      const message = await insertMessage(db, place, {
        conversationId: made.id,
        contactId,
        kind: 'message',
        direction: 'inbound',
        channel: 'email',
        channelAccountId: null,
        from: email.toLowerCase(),
        to: [],
        subject: input.subject,
        body,
        status: 'received',
        at: at.toISOString(),
        author: { kind: 'member', id: contactId },
        ticketId: ticket.id,
      }, context.now());
      if (!message) throw new Error('a new message came back empty');
      const conversation = await updateObject(db, place, CONVERSATION, made.id, {
        last_message_id: message.id,
        last_activity_at: at.toISOString(),
        unread_count: 1,
        awaiting_reply_since: at.toISOString(),
      });
      logObject(context, CONVERSATION, null, conversation);
      logObject(context, MESSAGE, null, message);
      logTicket(context, null, ticket);
      context.activity.event({ type: 'tickets.opened', schemaVersion: 1, recordKind: TICKET_KIND, recordId: ticket.id, data: { ticketId: ticket.id, conversationId: made.id, contactId, priority: ticket.priority, from: 'portal', notify: [] } });
      const [out] = await portalOut(context, db, place, [ticket]);
      if (!out) throw new Error('a new portal Ticket read back empty');
      return out;
    },
  });

  const list = recordTool({
    name: 'portal-tickets.list',
    title: "List a Member's Tickets",
    description: "The Member's own Tickets in the Client Portal, newest first, each with its messages; never another Contact's, and nothing internal.",
    input: z.object({}),
    output: z.object({ tickets: z.array(PortalTicket) }),
    tables: [],
    actionClass: 'read',
    permission: { module: TICKETS, action: 'view' },
    principals: MEMBER,
    portalPart: 'tickets',
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberContact(context, db, place);
      const found = await rows<TicketRow>(
        db,
        `SELECT ${TICKET_COLUMNS} FROM tickets t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
          WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.contact_id = $3 AND r.deleted_at IS NULL ORDER BY t.created_at DESC, t.id DESC LIMIT 200`,
        [place.subAccountId, place.accountId, contactId],
      );
      return { tickets: await portalOut(context, db, place, found) };
    },
  });

  const get = recordTool({
    name: 'portal-tickets.get',
    title: "Read a Member's Ticket",
    description: "One of the Member's own Tickets in the Client Portal, with its messages. Another Contact's Ticket is not found.",
    input: z.object({ id: Id }),
    output: PortalTicket,
    tables: [],
    actionClass: 'read',
    permission: { module: TICKETS, action: 'view' },
    principals: MEMBER,
    portalPart: 'tickets',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberContact(context, db, place);
      const row = await ticketRow(db, place, input.id);
      if (!row || row.deleted_at !== null || row.contact_id !== contactId) throw notFound();
      const [out] = await portalOut(context, db, place, [row]);
      if (!out) throw notFound();
      return out;
    },
  });

  const reply = recordTool({
    name: 'portal-tickets.reply',
    title: "Reply to a Member's Ticket",
    description:
      "A Member replies to one of their own Tickets from the Client Portal: the reply joins the Ticket's conversation as their message, so staff see it in the inbox, and a Ticket waiting on them (or solved in the last 7 days) opens again. Another Contact's Ticket is not found.",
    input: z.object({ id: Id, body: z.string().max(20_000) }),
    output: PortalTicket,
    tables: ['tickets', 'conversations', 'messages', 'records', 'record_state'],
    actionClass: 'irreversible',
    undo: { none: 'What a Member wrote stays written.' },
    permission: { module: TICKETS, action: 'create' },
    principals: MEMBER,
    portalPart: 'tickets',
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, body: 'It is still broken.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const body = input.body.trim();
      if (body === '') throw invalid('body', 'The reply needs text.');
      const contactId = await memberContact(context, db, place);
      const row = await ticketRow(db, place, input.id);
      if (!row || row.deleted_at !== null || row.contact_id !== contactId) throw notFound();
      const conversation = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        row.conversation_id,
      ]);
      if (!conversation) throw notFound();
      const found = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId)?.['email'];
      const email = typeof found === 'string' ? found : '';
      const at = new Date(deps.now());
      const ticket = await ticketOnInbound(context, db, place, conversation.id, at);
      const params: unknown[] = [place.subAccountId, place.accountId, conversation.id];
      const everyone = await everyoneSightSql(context, place, params);
      const subject = (await one<{ subject: string | null }>(
        db,
        `SELECT m.subject FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.channel = 'email' AND m.subject IS NOT NULL AND ${everyone} ORDER BY m.at DESC, m.id DESC LIMIT 1`,
        params,
      ))?.subject ?? row.subject;
      const message = await insertMessage(db, place, {
        conversationId: conversation.id,
        contactId,
        kind: 'message',
        direction: 'inbound',
        channel: 'email',
        channelAccountId: null,
        from: email.toLowerCase(),
        to: [],
        subject: subject.startsWith('Re: ') ? subject : `Re: ${subject}`,
        body,
        status: 'received',
        at: at.toISOString(),
        author: { kind: 'member', id: contactId },
        ticketId: ticket && (ticket.status === 'open' || ticket.status === 'waiting') ? ticket.id : null,
      }, context.now());
      if (!message) throw new Error('a new message came back empty');
      await changeObject(context, db, place, CONVERSATION, conversation, {
        last_message_id: message.id,
        last_activity_at: at.toISOString(),
        unread_count: Number(conversation['unread_count']) + 1,
        awaiting_reply_since: conversation['awaiting_reply_since'] ?? at.toISOString(),
        status: conversation['status'] === 'spam' ? 'spam' : 'open',
        snoozed_until: null,
      });
      logObject(context, MESSAGE, null, message);
      if (conversation['status'] !== 'spam') {
        const assignee = typeof conversation['assignee_id'] === 'string' ? [conversation['assignee_id']] : [];
        context.activity.event({
          type: 'conversations.message.received',
          schemaVersion: 1,
          recordKind: 'contact',
          recordId: contactId,
          data: {
            messageId: message.id,
            conversationId: conversation.id,
            contactId,
            channel: 'email',
            channelAccountId: null,
            ...(message['at'] ? { at: new Date(message['at'] as Date).toISOString() } : {}),
            body: body.slice(0, 4000),
            ...(assignee.length ? { notify: { userIds: assignee, kind: 'message.new', title: 'New message', body: body.slice(0, 140), recordId: conversation.id } } : {}),
          },
        });
      }
      const [out] = await portalOut(context, db, place, [ticket ?? row]);
      if (!out) throw new Error('a portal Ticket read back empty');
      return out;
    },
  });

  return [create, list, get, reply];
}
