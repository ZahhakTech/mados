// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { CO, northwind, opportunity, pipeline } from '../_support/crm.ts';
import { TEXTED_TOOLS, USER, V, entriesOf, fresh } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, R, call, done, forbidden, refused, rest, withRole } from '../_support/steps.ts';
import { talker } from '../conversations/people.ts';
import { TICKET_TOOLS, idsOf, lacking, queue, ticketFor, undoNewest } from './helpers.ts';

type Kind = 'company' | 'opportunity';

async function builtIn(h: Harness, expect: Expect, kind: Kind) {
  const { labels } = await done(expect, rest(h, ADMIN), R.LinkLabelList, {}, 'listing link labels');
  const label = labels.find((l) => l.automatic && ((l.fromKind === 'ticket' && l.toKind === kind) || (l.fromKind === kind && l.toKind === 'ticket')));
  expect.ok(label, `a built-in label joins Tickets and the kind ${kind}, got ${JSON.stringify(labels.map((l) => [l.fromKind, l.toKind, l.automatic]))}`);
  if (!label) throw new Error('no built-in label');
  return { label, ticketFirst: label.fromKind === 'ticket' };
}

async function link(h: Harness, expect: Expect, d: Driver, ticketId: string, other: { id: string; kind: Kind }, what: string) {
  const { label, ticketFirst } = await builtIn(h, expect, other.kind);
  const ends = ticketFirst ? { fromId: ticketId, toId: other.id } : { fromId: other.id, toId: ticketId };
  return { label, ends, outcome: await call(d, R.LinkAdd, { ...ends, labelId: label.id }), what };
}

async function lists(expect: Expect, d: Driver, recordId: string, ticketId: string): Promise<boolean> {
  const { links } = await done(expect, d, R.LinkList, { recordId }, "reading the Record's links");
  return links.some((l) => l.other.id === ticketId && l.other.kind === 'ticket');
}

const LINK = ['records.link-labels.list', 'records.links.add', 'records.links.list'];

export const uses: BindingFile['uses'] = {
  'helpdesk.ticket.link.ac1': [...TEXTED_TOOLS, ...TICKET_TOOLS, 'companies.create', 'companies.list', 'companies.delete', 'records.links.list'],
  'helpdesk.ticket.link.ac2': [...TEXTED_TOOLS, ...TICKET_TOOLS, ...LINK, 'pipelines.create', 'opportunities.create', 'tickets.get'],
  'helpdesk.ticket.link.ac3': [...TEXTED_TOOLS, ...TICKET_TOOLS, ...LINK, 'companies.create', 'companies.list', 'companies.delete', 'tickets.get'],
  'helpdesk.ticket.link.ac4': [...TEXTED_TOOLS, ...TICKET_TOOLS, 'companies.create', 'companies.list', 'companies.delete', 'conversations.get'],
  'helpdesk.ticket.link.ac5': [...TEXTED_TOOLS, ...TICKET_TOOLS, ...LINK, 'companies.create', 'companies.list', 'companies.delete', 'tickets.get', 'activity-log.undo'],
  'helpdesk.ticket.link.ac6': [...TEXTED_TOOLS, ...TICKET_TOOLS, 'companies.create', 'companies.list', 'companies.delete'],
};

export default {
  'helpdesk.ticket.link.ac1': async ({ h, expect }) => {
    const nw = await northwind(h, expect);
    const { conversation } = await talker(h, expect, 'Ada Lovelace', fresh('my order arrived broken'));
    const sam = rest(h, USER);
    const opened = await done(expect, sam, V.TicketCreate, { conversationId: conversation.id, links: [{ kind: 'company', id: nw.id }] }, 'opening a Ticket linked to Northwind');
    expect.ok(opened.links.some((l) => l.kind === 'company' && l.id === nw.id), 'the Ticket names Northwind');
    expect.ok(await lists(expect, sam, nw.id, opened.id), "Northwind's page lists the Ticket");
    const byNw = await queue(expect, sam, { recordId: nw.id }, undefined, 'the queue filtered by Northwind');
    expect.equal(byNw.tickets.map((t) => [t.id, t.status]), [[opened.id, 'open']], 'the queue filtered by Northwind shows it as open');
  },

  'helpdesk.ticket.link.ac2': async ({ h, expect }) => {
    const { contact, ticket } = await ticketFor(h, expect);
    const p = await pipeline(h, expect, 'Sales');
    const deal = await opportunity(h, expect, p, 'New', { name: fresh('Blender order'), contactId: contact.id });
    const sam = rest(h, USER);
    const linked = await link(h, expect, sam, ticket.id, { id: deal.id, kind: 'opportunity' }, "linking the Ticket to 'Blender order'");
    expect.done(linked.outcome, linked.what);
    const now = await done(expect, sam, V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.ok(now.links.some((l) => l.kind === 'opportunity' && l.id === deal.id), 'the Ticket names the Opportunity');
    expect.ok(await lists(expect, sam, deal.id, ticket.id), "the Opportunity's page lists the Ticket");
    const byDeal = await queue(expect, sam, { recordId: deal.id }, undefined, 'the queue filtered by the Opportunity');
    expect.equal(idsOf(byDeal.tickets), [ticket.id], 'the queue filtered by it shows only that Ticket');
  },

  'helpdesk.ticket.link.ac3': async ({ h, expect }) => {
    const { ticket } = await ticketFor(h, expect);
    const nw = await northwind(h, expect);
    await withRole(h, USER, lacking('tickets', ['edit']), async () => {
      const tried = await link(h, expect, rest(h, USER), ticket.id, { id: nw.id, kind: 'company' }, 'linking without edit in Tickets');
      forbidden(expect, tried.outcome, tried.what);
    });
    expect.ok(!(await lists(expect, rest(h, OWNER), nw.id, ticket.id)), 'Northwind lists no Ticket');
    const now = await done(expect, rest(h, USER), V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.equal(now.links, [], 'nothing is linked');
  },

  'helpdesk.ticket.link.ac4': async ({ h, expect }) => {
    const nw = await northwind(h, expect);
    await done(expect, rest(h, OWNER), CO.CompanyDelete, { id: nw.id }, 'moving Northwind to the trash');
    const { conversation } = await talker(h, expect, 'Ada Lovelace', fresh('my order arrived broken'));
    refused(
      expect,
      await call(rest(h, USER), V.TicketCreate, { conversationId: conversation.id, links: [{ kind: 'company', id: nw.id }] }),
      'invalid_input',
      'opening a Ticket linked to a Company in the trash',
      'links',
    );
    const after = await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading the conversation');
    expect.equal(after.openTicketId, null, 'no Ticket opens');
  },

  'helpdesk.ticket.link.ac5': async ({ h, expect }) => {
    const { conversation, ticket } = await ticketFor(h, expect);
    const nw = await northwind(h, expect);
    const sam = rest(h, USER);
    const before = await done(expect, sam, V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    const entriesBefore = (await entriesOf(h, expect, conversation.id)).map((m) => m.id);
    const linked = await link(h, expect, sam, ticket.id, { id: nw.id, kind: 'company' }, 'linking the Ticket to Northwind');
    const made = expect.done<{ id: string }>(linked.outcome, linked.what);
    expect.ok(await lists(expect, sam, nw.id, ticket.id), 'Northwind lists the Ticket once linked');
    await undoNewest(h, expect, sam, [made.id, ticket.id, nw.id], 'undoing the link');
    expect.ok(!(await lists(expect, sam, nw.id, ticket.id)), 'Northwind no longer lists the Ticket');
    const after = await done(expect, sam, V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.equal(
      { links: after.links, status: after.status, priority: after.priority, assigneeId: after.assigneeId, conversationId: after.conversationId, messageIds: after.messageIds },
      { links: before.links, status: before.status, priority: before.priority, assigneeId: before.assigneeId, conversationId: before.conversationId, messageIds: before.messageIds },
      'the Ticket is otherwise unchanged',
    );
    expect.equal((await entriesOf(h, expect, conversation.id)).map((m) => m.id), entriesBefore, 'and so is its conversation');
  },

  'helpdesk.ticket.link.ac6': async ({ h, expect }) => {
    const nw = await northwind(h, expect);
    await ticketFor(h, expect, 'Ada Lovelace', fresh('my order arrived broken'), { links: [{ kind: 'company', id: nw.id }] });
    const birch = await queue(expect, rest(h, BIRCH_ADMIN, 'Birch'), { recordId: nw.id, status: ['open', 'waiting', 'solved', 'closed'] }, undefined, "Birch's queue filtered by Acme's Northwind");
    expect.equal(idsOf(birch.tickets), [], 'nothing is listed');
  },
} satisfies Bindings;
