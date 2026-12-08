// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { KIM, TEXTED_TOOLS, USER, V, asWritten, entriesOf, fresh, notificationsAbout, texted, without } from '../_support/messaging.ts';
import { BIRCH_ADMIN, ada, call, done, entries, forbidden, lastEntry, poll, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import * as H from '../contracts/helpdesk.ts';
import { TICKET_TOOLS, talker, ticket } from './people.ts';
import { SMS_TOOLS, textAgent, textUnanswered, withAgent } from '../_support/live-agents.ts';

const VIEW_TICKETS = without('tickets', ['create', 'edit', 'delete', 'export', 'send']);


const OPEN = [...TEXTED_TOOLS, ...TICKET_TOOLS];

export const uses: BindingFile['uses'] = {
  'conversations.ticket.open.ac7': [...SMS_TOOLS, 'live-ai-agents.handoff', 'tickets.list'],
  'conversations.ticket.open.ac1': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.ticket.open.ac2': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.ticket.open.ac3': [...TEXTED_TOOLS],
  'conversations.ticket.open.ac4': [...TEXTED_TOOLS, 'conversations.send'],
  'conversations.ticket.open.ac5': [...OPEN, 'conversations.send', 'conversations.comments.add', 'portal-tickets.list'],
  'conversations.ticket.open.ac6': [...TEXTED_TOOLS, 'conversations.get', 'activity-log.undo'],
  'conversations.ticket.open.ac8': [...TEXTED_TOOLS],
  'conversations.ticket.update.ac1': [...OPEN, 'tickets.get', 'notifications.list'],
  'conversations.ticket.update.ac2': [...OPEN, 'tickets.get'],
  'conversations.ticket.update.ac3': [...OPEN, 'tickets.get'],
  'conversations.ticket.update.ac4': [...OPEN, 'tickets.get'],
  'conversations.ticket.update.ac5': [...OPEN, 'tickets.get'],
  'conversations.ticket.update.ac6': [...OPEN, 'tickets.get', 'activity-log.undo'],
  'conversations.ticket.update.ac7': [...OPEN],
};

export default {
  'conversations.ticket.open.ac1': async ({ h, expect }) => {
    const { contact, conversation, ticket: opened } = await ticket(h, expect);
    expect.equal(
      { status: opened.status, priority: opened.priority, assigneeId: opened.assigneeId, contactId: opened.contactId, conversationId: opened.conversationId },
      { status: 'open', priority: 'normal', assigneeId: null, contactId: contact.id, conversationId: conversation.id },
      'an open Ticket of normal priority with no assignee, linked to Ada',
    );
    expect.equal((await done(expect, rest(h, USER), V.TicketGet, { id: opened.id }, 'reading the Ticket')).id, opened.id, 'the Ticket exists');
    const seen = await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'opening the conversation');
    expect.equal(seen.openTicketId, opened.id, 'the conversation shows it');
  },
  'conversations.ticket.open.ac2': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, without('tickets', ['create']), async () => {
      forbidden(expect, await call(rest(h, USER), V.TicketCreate, { conversationId: conversation.id }), 'opening a Ticket without create in Tickets');
    });
    expect.equal((await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading the conversation')).openTicketId, null, 'nothing is written');
  },
  'conversations.ticket.open.ac3': async ({ h, expect }) => {
    const { conversation, ticket: opened } = await ticket(h, expect);
    expect.equal((await done(expect, rest(h, USER), V.TicketCreate, { conversationId: conversation.id }, 'opening a second Ticket')).id, opened.id, 'it answers the open Ticket');
  },
  'conversations.ticket.open.ac4': async ({ h, expect }) => {
    const { contact, conversation, ticket: opened } = await ticket(h, expect);
    const again = await texted(h, expect, contact, fresh('still broken'));
    const reply = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body: fresh('Sorry Ada, a new one is on its way') }, 'the User replies');
    expect.equal([again.message.conversationId, reply.conversationId], [conversation.id, conversation.id], 'both stay in the same conversation');
    const now = await poll(async () => {
      const t = await done(expect, rest(h, USER), V.TicketGet, { id: opened.id }, 'reading the Ticket');
      return t.messageIds.includes(again.message.id) && t.messageIds.includes(reply.id) ? t : null;
    }, 'both messages on the Ticket');
    expect.equal(now.conversationId, conversation.id, 'the Ticket keeps its conversation');
  },
  'conversations.ticket.open.ac5': async ({ h, expect }) => {
    const { contact, conversation, ticket: opened } = await ticket(h, expect);
    const reply = fresh('We are sending a new one');
    await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body: reply }, 'Sam replies on the Ticket');
    const note = fresh('Check the courier first');
    await done(expect, rest(h, USER), V.CommentAdd, { conversationId: conversation.id, body: note }, 'Sam adds an internal comment');
    const portal = (await done(expect, h.member('Acme', contact.id).driver('internal'), H.PortalTicketList, {}, 'Ada opening the Client portal')).tickets;
    const mine = portal.find((t) => t.id === opened.id);
    expect.ok(mine, 'she sees her Ticket');
    expect.ok(mine?.messages.some((m) => m.direction === 'outbound' && asWritten(m.body, { first: true }) === reply), 'and the reply');
    expect.ok(!JSON.stringify(portal).includes(note), 'and not the internal comment');
  },
  'conversations.ticket.open.ac6': async ({ h, expect }) => {
    const { conversation, ticket: opened } = await ticket(h, expect);
    const before = (await entriesOf(h, expect, conversation.id)).map((m) => m.id);
    await undoLast(h, expect, rest(h, USER), opened.id, 'undoing the new Ticket');
    refused(expect, await call(rest(h, USER), V.TicketGet, { id: opened.id }), 'not_found', 'the Ticket is in the trash');
    expect.equal((await entriesOf(h, expect, conversation.id)).map((m) => m.id), before, 'the conversation is unchanged');
    expect.equal((await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading the conversation')).openTicketId, null, 'and holds no open Ticket');
  },
  'conversations.ticket.open.ac8': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), V.TicketCreate, { conversationId: conversation.id }), 'not_found', "the Admin of Birch opens a Ticket on Ada's conversation");
    expect.equal((await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading the conversation')).openTicketId, null, 'nothing is written');
  },

  'conversations.ticket.update.ac1': async ({ h, expect }) => {
    const { ticket: opened } = await ticket(h, expect);
    const sam = rest(h, USER);
    const logged = (await entries(h, opened.id)).length;
    await done(expect, sam, V.TicketUpdate, { id: opened.id, priority: 'high' }, 'setting priority high');
    await done(expect, sam, V.TicketUpdate, { id: opened.id, assigneeId: userId(h, KIM) }, 'assigning it to Kim');
    await done(expect, sam, V.TicketUpdate, { id: opened.id, status: 'waiting' }, 'marking it waiting on the Contact');
    const now = await done(expect, sam, V.TicketGet, { id: opened.id }, 'reading the Ticket');
    expect.equal({ priority: now.priority, assigneeId: now.assigneeId, status: now.status }, { priority: 'high', assigneeId: userId(h, KIM), status: 'waiting' }, 'the Ticket shows all three changes');
    await poll(async () => ((await notificationsAbout(h, expect, KIM, opened.id)) > 0 ? true : null), 'Kim to get a Notification');
    expect.equal((await entries(h, opened.id)).length - logged, 3, 'one Activity log entry per change');
  },
  'conversations.ticket.update.ac2': async ({ h, expect }) => {
    const { ticket: opened } = await ticket(h, expect);
    await withRole(h, USER, VIEW_TICKETS, async () => {
      forbidden(expect, await call(rest(h, USER), V.TicketUpdate, { id: opened.id, status: 'solved' }), 'solving without edit in Tickets');
    });
    expect.equal((await done(expect, rest(h, USER), V.TicketGet, { id: opened.id }, 'reading the Ticket')).status, 'open', 'it stays open');
  },
  'conversations.ticket.update.ac3': async ({ h, expect }) => {
    const { ticket: opened } = await ticket(h, expect);
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: opened.id, status: 'closed' }, 'closing the Ticket');
    await done(expect, sam, V.TicketUpdate, { id: opened.id, status: 'waiting' }, 'a closed Ticket set to waiting');
    refused(expect, await call(sam, V.TicketUpdate, { id: opened.id, assigneeId: userId(h, BIRCH_ADMIN) }), 'invalid_input', 'assigning it to Birch Admin', 'assigneeId');
    const now = await done(expect, sam, V.TicketGet, { id: opened.id }, 'reading the Ticket');
    expect.equal({ status: now.status, assigneeId: now.assigneeId }, { status: 'waiting', assigneeId: null }, 'it waits, still unassigned');
  },
  'conversations.ticket.update.ac4': async ({ h, expect }) => {
    const { contact, ticket: opened } = await ticket(h, expect);
    await done(expect, rest(h, USER), V.TicketUpdate, { id: opened.id, status: 'solved' }, 'solving the Ticket');
    const again = await texted(h, expect, contact, fresh('it broke again'));
    const now = await poll(async () => {
      const t = await done(expect, rest(h, USER), V.TicketGet, { id: opened.id }, 'reading the Ticket');
      return t.status === 'open' ? t : null;
    }, 'the Ticket to reopen');
    expect.ok(now.messageIds.includes(again.message.id), 'with her message');
  },
  'conversations.ticket.update.ac5': async ({ h, expect }) => {
    const { contact, conversation, ticket: opened } = await ticket(h, expect);
    await done(expect, rest(h, USER), V.TicketUpdate, { id: opened.id, status: 'solved' }, 'solving the Ticket');
    if (!h.engine) throw new Error('the harness has no clock to move');
    await h.engine.advance(8 * 86_400_000);
    const again = await texted(h, expect, contact, fresh('one more question'));
    expect.equal(again.conversation.id, conversation.id, 'her message joins the conversation');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const now = await done(expect, rest(h, USER), V.TicketGet, { id: opened.id }, 'reading the Ticket');
    expect.equal(now.status, 'solved', 'and the Ticket stays solved');
  },
  'conversations.ticket.update.ac6': async ({ h, expect }) => {
    const { ticket: opened } = await ticket(h, expect);
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: opened.id, status: 'solved' }, 'solving the Ticket');
    await undoLast(h, expect, sam, opened.id, 'undoing the solve');
    expect.equal((await done(expect, sam, V.TicketGet, { id: opened.id }, 'reading the Ticket')).status, 'open', 'the Ticket is open again');
  },
  'conversations.ticket.update.ac7': async ({ h, expect }) => {
    const { ticket: opened } = await ticket(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const solved = await done(expect, assistant, V.TicketUpdate, { id: opened.id, status: 'solved' }, 'the assistant marks the Ticket solved');
    expect.equal(solved.status, 'solved', 'the Ticket is solved');
    const last = await lastEntry(h, opened.id);
    expect.equal({ kind: last.principalKind, onBehalfOf: last.onBehalfOf }, { kind: 'connected-assistant', onBehalfOf: userId(h, USER) }, 'the Activity log names the assistant and the User who gave the Grant');
  },
  'conversations.ticket.open.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const kim = userId(h, KIM);
    await withAgent(h, expect, { tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { ticket: { assigneeId: kim } }, instructions: { prompt: 'Hand refund requests to a Ticket.' } }, async () => {
      const { conversationId } = await textAgent(h, expect, a, 'I would like a refund for my last cleaning.', [{ tool: 'live-ai-agents.handoff', input: { to: 'ticket', reason: 'a refund request' } }, { text: 'I have passed this to our team as a ticket.' }], 'Ada asks for a refund');
      const opened = await poll(
        async () => (await done(expect, rest(h, 'Acme Admin'), H.TicketList, { filter: { contactId: a.id, status: ['open', 'waiting'] } }, 'listing Tickets')).tickets.find((t) => t.conversationId === conversationId) ?? null,
        'a Ticket opened from the conversation',
        20_000,
      );
      expect.equal(opened.assigneeId, kim, 'assigned as its author chose');
      await textUnanswered(h, expect, a, 'Any news?', 'Ada writes after the hand-off');
    });
  },
} satisfies Bindings;
