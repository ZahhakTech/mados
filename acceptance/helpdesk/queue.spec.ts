// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { KIM, TEXTED_TOOLS, USER, V } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, R, call, done, forbidden, mentions, poll, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { TICKET_TOOLS, H, idsOf, lacking, noneIn, queue, ticketFor } from './helpers.ts';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const ALWAYS_OPEN = { timeZone: 'UTC', weekly: DAYS.map((day) => ({ day, windows: [{ opens: '00:00', closes: '24:00' }] })), exceptions: [] };

const OPEN = [...TEXTED_TOOLS, ...TICKET_TOOLS];

export const uses: BindingFile['uses'] = {
  'helpdesk.ticket.queue.ac1': [...OPEN, 'tickets.update'],
  'helpdesk.ticket.queue.ac2': [...OPEN],
  'helpdesk.ticket.queue.ac4': [...OPEN, 'tickets.update'],
  'helpdesk.ticket.queue.ac5': [...OPEN, 'sla-policies.set', 'tickets.update', 'tickets.get', 'conversations.send'],
  'helpdesk.ticket.queue.ac6': [...OPEN, 'records.owner.set'],
  'helpdesk.ticket.queue.ac7': [...OPEN, 'activity-log.undo'],
  'helpdesk.ticket.queue.ac8': [...OPEN],
  'helpdesk.ticket.queue.ac9': [...OPEN],
};

export default {
  'helpdesk.ticket.queue.ac1': async ({ h, expect }) => {
    const ada = await ticketFor(h, expect, 'Ada Lovelace');
    const bob = await ticketFor(h, expect, 'Bob');
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: ada.ticket.id, assigneeId: userId(h, USER) }, "assigning Ada's Ticket to Sam");
    await done(expect, sam, V.TicketUpdate, { id: bob.ticket.id, assigneeId: userId(h, KIM) }, "assigning Bob's Ticket to Kim");
    const mine = await queue(expect, sam, { status: ['open'], assignee: 'me' }, undefined, "Sam's open Tickets");
    expect.ok(idsOf(mine.tickets).includes(ada.ticket.id), "Ada's Ticket is listed");
    expect.ok(!idsOf(mine.tickets).includes(bob.ticket.id), "Bob's is not");
    expect.ok(
      mine.tickets.every((t) => t.status === 'open' && t.assigneeId === userId(h, USER)),
      `every Ticket listed is open and Sam's, got ${JSON.stringify(mine.tickets.map((t) => [t.status, t.assigneeId]))}`,
    );
  },

  'helpdesk.ticket.queue.ac2': async ({ h, expect }) => {
    await ticketFor(h, expect);
    await withRole(h, USER, noneIn('tickets'), async () => {
      forbidden(expect, await call(rest(h, USER), H.TicketList, {}), 'opening the queue without view in Tickets');
    });
  },

  'helpdesk.ticket.queue.ac3': async ({ h, expect }) => {
    const outcome = await rest(h, USER).call(H.TicketList.name, { filter: { status: ['pending'] } });
    const message = refused(expect, outcome, 'invalid_input', "filtering by the status 'pending'", 'filter.status');
    mentions(expect, message, ['open', 'waiting', 'solved', 'closed'], 'the error lists the statuses allowed');
  },

  'helpdesk.ticket.queue.ac4': async ({ h, expect }) => {
    const ada = await ticketFor(h, expect, 'Ada Lovelace');
    const bob = await ticketFor(h, expect, 'Bob');
    await done(expect, rest(h, USER), V.TicketUpdate, { id: ada.ticket.id, status: 'solved' }, "solving Ada's Ticket");
    const plain = idsOf((await queue(expect, rest(h, USER), {}, undefined, 'the queue with no filter')).tickets);
    expect.ok(plain.includes(bob.ticket.id), "with no filter, Bob's open Ticket is listed");
    expect.ok(!plain.includes(ada.ticket.id), "and Ada's solved one is not");
    const solved = idsOf((await queue(expect, rest(h, USER), { status: ['solved'] }, undefined, 'solved Tickets')).tickets);
    expect.ok(solved.includes(ada.ticket.id), "asking for solved Tickets lists Ada's");
    expect.ok(!solved.includes(bob.ticket.id), "and not Bob's");
  },

  'helpdesk.ticket.queue.ac5': async ({ h, expect }) => {
    await done(
      expect,
      rest(h, ADMIN),
      V.SlaSet,
      { hours: ALWAYS_OPEN, tickets: [{ priority: 'high', responseMinutes: 60, resolutionMinutes: null }] },
      'a first response within 1 business hour for high priority',
    );
    const ada = await ticketFor(h, expect, 'Ada Lovelace');
    const bob = await ticketFor(h, expect, 'Bob');
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: ada.ticket.id, priority: 'high' }, "making Ada's Ticket high priority");
    await done(expect, sam, V.TicketUpdate, { id: bob.ticket.id, priority: 'high', assigneeId: userId(h, KIM) }, "making Bob's Ticket high priority, for Kim");
    await done(expect, rest(h, KIM), V.Send, { conversationId: bob.conversation.id, channel: 'sms', body: 'On it, Bob.' }, 'Kim answers Bob');
    await poll(async () => {
      const t = await done(expect, sam, V.TicketGet, { id: bob.ticket.id }, "reading Bob's Ticket");
      return t.sla.response.state === 'met' ? t : null;
    }, "Bob's response target to be met");
    const running = await queue(expect, sam, { sla: ['running'] }, 'next-due', 'Tickets with a running SLA target, next due first');
    const ids = idsOf(running.tickets);
    expect.ok(ids.includes(ada.ticket.id), "Ada's Ticket is listed");
    expect.ok(!ids.includes(bob.ticket.id), "Bob's is not");
    const dues = running.tickets.map((t) => [t.sla.response, t.sla.resolution].filter((s) => s.state === 'running' && s.dueAt !== null).map((s) => Date.parse(s.dueAt ?? '')).sort((a, b) => a - b)[0] ?? Infinity);
    expect.ok(dues.every((due, i) => i === 0 || (dues[i - 1] ?? -Infinity) <= due), `next due first, got ${JSON.stringify(dues)}`);
  },

  'helpdesk.ticket.queue.ac6': async ({ h, expect }) => {
    const ada = await ticketFor(h, expect, 'Ada Lovelace');
    const bob = await ticketFor(h, expect, 'Bob');
    const owner = rest(h, OWNER);
    await done(expect, owner, R.OwnerSet, { recordId: ada.contact.id, ownerId: userId(h, USER) }, 'Sam owns Ada');
    await done(expect, owner, R.OwnerSet, { recordId: bob.contact.id, ownerId: userId(h, KIM) }, 'Kim owns Bob');
    await withRole(h, USER, lacking('tickets', [], { onlyAssigned: true }), async () => {
      const seen = await queue(expect, rest(h, USER), {}, undefined, 'the queue as Sam, assigned to me only');
      expect.ok(idsOf(seen.tickets).includes(ada.ticket.id), "Ada's Ticket is listed");
      expect.ok(!idsOf(seen.tickets).includes(bob.ticket.id), "Bob's is not");
      const ofBob = await queue(expect, rest(h, USER), { contactId: bob.contact.id }, undefined, "Bob's Tickets as Sam");
      expect.equal(ofBob.count, 0, "the count leaves Bob's out");
    });
  },

  'helpdesk.ticket.queue.ac7': async ({ h, expect }) => {
    const ada = await ticketFor(h, expect);
    await undoLast(h, expect, rest(h, USER), ada.ticket.id, "moving Ada's new Ticket to the trash");
    const hers = await queue(expect, rest(h, USER), { contactId: ada.contact.id, status: ['open', 'waiting', 'solved', 'closed'] }, undefined, "Ada's Tickets");
    expect.equal({ ids: idsOf(hers.tickets), count: hers.count }, { ids: [], count: 0 }, 'nothing is listed, and the count is 0');
  },

  'helpdesk.ticket.queue.ac8': async ({ h, expect }) => {
    const ada = await ticketFor(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const all = await queue(expect, birch, { status: ['open', 'waiting', 'solved', 'closed'] }, undefined, "Birch's queue");
    expect.ok(!idsOf(all.tickets).includes(ada.ticket.id), "Birch's queue holds nothing of Acme's");
    expect.ok(all.tickets.every((t) => t.contactId !== ada.contact.id), 'and no Ticket of Ada');
    const byAda = await queue(expect, birch, { contactId: ada.contact.id }, undefined, "Birch's queue filtered by Ada's id");
    expect.equal(byAda.count, 0, "filtering Birch's queue by Ada's id lists nothing");
  },

  'helpdesk.ticket.queue.ac9': async ({ h, expect }) => {
    const ada = await ticketFor(h, expect);
    const filter = { status: ['open' as const], assignee: 'nobody' as const };
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const seen = await queue(expect, assistant, filter, undefined, 'open unassigned Tickets through MCP');
    const theirs = seen.tickets.find((t) => t.id === ada.ticket.id);
    expect.ok(theirs, "Ada's Ticket is listed for the assistant");
    expect.ok(seen.tickets.every((t) => t.assigneeId === null && t.status === 'open'), 'every Ticket listed is open and unassigned');
    const sams = await queue(expect, rest(h, USER), filter, undefined, 'the same filter as Sam');
    expect.equal(idsOf(seen.tickets).sort(), idsOf(sams.tickets).sort(), 'the assistant sees what the User who gave the Grant sees');
    const asSam = sams.tickets.find((t) => t.id === ada.ticket.id);
    expect.equal(
      theirs && { status: theirs.status, priority: theirs.priority, assigneeId: theirs.assigneeId, contactId: theirs.contactId },
      asSam && { status: asSam.status, priority: asSam.priority, assigneeId: asSam.assigneeId, contactId: asSam.contactId },
      "and Ada's Ticket the same way",
    );
  },
} satisfies Bindings;
