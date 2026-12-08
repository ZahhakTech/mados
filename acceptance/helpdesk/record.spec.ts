// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fieldOn } from '../_support/crm.ts';
import { KIM, TEXTED_TOOLS, USER, V, entriesOf, fresh, notificationsAbout } from '../_support/messaging.ts';
import { BIRCH_ADMIN, R, call, done, forbidden, poll, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { TICKET_TOOLS, idsOf, lacking, queue, ticketFor } from './helpers.ts';

const OPEN = [...TEXTED_TOOLS, ...TICKET_TOOLS, 'tickets.get'];

export const uses: BindingFile['uses'] = {
  'helpdesk.ticket.record.ac1': [...OPEN, 'custom-fields.list', 'custom-fields.create'],
  'helpdesk.ticket.record.ac2': [...OPEN],
  'helpdesk.ticket.record.ac3': [...OPEN],
  'helpdesk.ticket.record.ac4': [...OPEN, 'notifications.list'],
  'helpdesk.ticket.record.ac5': [...OPEN, 'activity-log.undo'],
  'helpdesk.ticket.record.ac6': [...OPEN],
};

export default {
  'helpdesk.ticket.record.ac1': async ({ h, expect }) => {
    const text = fresh('my order arrived broken');
    const { ticket } = await ticketFor(h, expect, 'Ada Lovelace', text);
    expect.equal(ticket.subject, text, 'the Ticket first had her text as its subject');
    const field = await fieldOn(h, expect, 'ticket', 'Order number', { type: 'text' });
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: ticket.id, subject: 'Broken blender' }, "renaming the Ticket 'Broken blender'");
    await done(expect, sam, R.TagsAdd, { recordId: ticket.id, tags: ['refund'] }, "tagging it 'refund'");
    await done(expect, sam, V.TicketUpdate, { id: ticket.id, fields: { [field.key]: 'A-1001' } }, "setting 'Order number' to 'A-1001'");
    const now = await done(expect, sam, V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.equal(
      { subject: now.subject, tags: now.tags, orderNumber: now.fields?.[field.key] },
      { subject: 'Broken blender', tags: ['refund'], orderNumber: 'A-1001' },
      'the Ticket shows all three changes',
    );
    const tagged = await queue(expect, sam, { tags: ['refund'] }, undefined, "the queue filtered by the tag 'refund'");
    expect.ok(idsOf(tagged.tickets).includes(ticket.id), 'the queue filtered by the tag lists it');
    expect.ok(tagged.tickets.every((t) => t.tags?.includes('refund')), 'and only Tickets with the tag');
  },

  'helpdesk.ticket.record.ac2': async ({ h, expect }) => {
    const { ticket } = await ticketFor(h, expect);
    await withRole(h, USER, lacking('tickets', ['edit']), async () => {
      forbidden(expect, await call(rest(h, USER), R.TagsAdd, { recordId: ticket.id, tags: ['refund'] }), 'tagging without edit in Tickets');
    });
    const now = await done(expect, rest(h, USER), V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.equal(now.tags, [], 'it has no tags');
  },

  'helpdesk.ticket.record.ac3': async ({ h, expect }) => {
    const text = fresh('my order arrived broken');
    const { ticket } = await ticketFor(h, expect, 'Ada Lovelace', text);
    refused(expect, await call(rest(h, USER), V.TicketUpdate, { id: ticket.id, subject: '   ' }), 'invalid_input', 'a subject of only spaces', 'subject');
    const now = await done(expect, rest(h, USER), V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.equal(now.subject, text, 'the subject is unchanged');
  },

  'helpdesk.ticket.record.ac4': async ({ h, expect }) => {
    const { conversation, ticket } = await ticketFor(h, expect);
    const before = (await entriesOf(h, expect, conversation.id)).map((m) => m.id);
    await done(expect, rest(h, USER), R.NoteCreate, { recordIds: [ticket.id], body: 'Kim, can you check the courier?', mentionIds: [userId(h, KIM)] }, 'a note on the Ticket mentioning Kim');
    await poll(async () => ((await notificationsAbout(h, expect, KIM, ticket.id)) > 0 ? true : null), 'Kim to get a Notification about the Ticket');
    expect.equal((await entriesOf(h, expect, conversation.id)).map((m) => m.id), before, "Ada's conversation gets no new message");
  },

  'helpdesk.ticket.record.ac5': async ({ h, expect }) => {
    const text = fresh('my order arrived broken');
    const { ticket } = await ticketFor(h, expect, 'Ada Lovelace', text);
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: ticket.id, subject: 'Broken blender' }, "renaming the Ticket 'Broken blender'");
    await undoLast(h, expect, sam, ticket.id, 'undoing the rename');
    expect.equal((await done(expect, sam, V.TicketGet, { id: ticket.id }, 'reading the Ticket')).subject, text, 'the Ticket has its first subject again');
  },

  'helpdesk.ticket.record.ac6': async ({ h, expect }) => {
    const { ticket } = await ticketFor(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), R.TagsAdd, { recordId: ticket.id, tags: ['refund'] }), 'not_found', "the Admin of Birch tags Acme's Ticket");
    expect.equal((await done(expect, rest(h, USER), V.TicketGet, { id: ticket.id }, 'reading the Ticket')).tags, [], 'it has no tags');
  },
} satisfies Bindings;
