// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, SENDER_TOOLS, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, entriesOf, fresh } from '../_support/messaging.ts';
import { openPortal } from '../_support/memberships.ts';
import { call, done, mentions, poll, refused, rest } from '../_support/steps.ts';
import { person } from '../conversations/people.ts';
import { H, article, idsOf, queue } from './helpers.ts';

const PORTAL = ['contacts.create', 'portal-tickets.get', 'tickets.get', 'tickets.list', 'conversations.messages.list'];

export const uses: BindingFile['uses'] = {
  'helpdesk.portal.tickets.ac1': PORTAL,
  'helpdesk.portal.tickets.ac2': [...PORTAL, 'memberships.portal.update', 'memberships.portal.publish'],
  'helpdesk.portal.tickets.ac3': PORTAL,
  'helpdesk.portal.tickets.ac4': [...PORTAL, 'help-articles.create', 'help-articles.search'],
  'helpdesk.portal.tickets.ac5': [...PORTAL, ...SENDER_TOOLS, 'conversations.send'],
  'helpdesk.portal.tickets.ac6': PORTAL,
};

async function member(h: Harness, expect: Expect, name = 'Ada Lovelace') {
  const contact = await person(h, expect, name, true);
  return { contact, d: h.member('Acme', contact.id).driver('internal') };
}

async function opens(expect: Expect, m: Awaited<ReturnType<typeof member>>, subject: string, body = 'The jug is cracked.') {
  return done(expect, m.d, H.PortalTicketCreate, { subject, body }, `opening the Ticket '${subject}' in the portal`);
}

async function portalList(expect: Expect, m: Awaited<ReturnType<typeof member>>) {
  return (await done(expect, m.d, H.PortalTicketList, {}, 'listing her portal Tickets')).tickets;
}

export default {
  'helpdesk.portal.tickets.ac1': async ({ h, expect }) => {
    const ada = await member(h, expect);
    const body = fresh('The jug is cracked');
    const opened = await opens(expect, ada, 'Blender arrived broken', body);
    const mine = await portalList(expect, ada);
    expect.equal(mine.map((t) => [t.id, t.status]), [[opened.id, 'open']], 'her portal lists it as open');
    const sam = rest(h, USER);
    const { tickets } = await queue(expect, sam, {}, undefined, "Sam's queue");
    expect.ok(idsOf(tickets).includes(opened.id), 'Sam sees it in the queue');
    const ticket = await done(expect, sam, V.TicketGet, { id: opened.id }, 'Sam opening the Ticket');
    expect.equal(ticket.contactId, ada.contact.id, 'the Ticket is Ada’s');
    const messages = await entriesOf(h, expect, ticket.conversationId);
    expect.equal(messages.map((m) => [m.direction, m.body]), [['inbound', body]], 'with her message in a new conversation');
  },

  'helpdesk.portal.tickets.ac2': async ({ h, expect }) => {
    const ada = await member(h, expect);
    const sam = rest(h, USER);
    const queued = async () => idsOf((await queue(expect, sam, {}, undefined, "Sam's queue")).tickets);
    const rows = async () => Number((await h.pools.migrator.query<{ n: string }>('SELECT count(*)::text AS n FROM activity_log WHERE action = $1', ['portal-tickets.create'])).rows[0]?.n ?? '0');
    await openPortal(h, expect, { tickets: false });
    try {
      const before = { queue: await queued(), entries: await rows() };
      const body = fresh('The jug is cracked');
      const outcome = await call(ada.d, H.PortalTicketCreate, { subject: 'Blender arrived broken', body });
      refused(expect, outcome, 'not_found', 'opening a Ticket on a portal that hides Tickets');
      expect.equal(await queued(), before.queue, 'no Ticket is written');
      expect.equal(await rows(), before.entries, 'and the Activity log has no entry of one');
      refused(expect, await call(ada.d, H.PortalTicketList, {}), 'not_found', 'listing her Tickets there');
    } finally {
      await openPortal(h, expect, { tickets: true });
    }
    expect.equal((await portalList(expect, ada)).length, 0, 'and once Tickets show again, she has none');
  },

  'helpdesk.portal.tickets.ac3': async ({ h, expect }) => {
    const ada = await member(h, expect);
    const outcome = await call(ada.d, H.PortalTicketCreate, { subject: 'Blender arrived broken', body: '   ' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a Ticket with an empty message', 'body'), ['text'], 'the error says the message needs text');
    expect.equal((await portalList(expect, ada)).length, 0, 'nothing is written');
  },

  'helpdesk.portal.tickets.ac4': async ({ h, expect }) => {
    const published = await article(h, expect, 'How to return an item');
    const ada = await member(h, expect);
    const offered = await done(expect, ada.d, H.HelpArticleSearch, { query: 'return' }, "searching the help articles for her subject 'return'");
    expect.ok(JSON.stringify(offered).includes(published.id), 'the article is offered before she sends');
    expect.equal((await portalList(expect, ada)).length, 0, 'nothing is written until she does');
  },

  'helpdesk.portal.tickets.ac5': async ({ h, expect }) => {
    await sender(h, expect);
    const ada = await member(h, expect);
    const opened = await opens(expect, ada, 'Where is my order?', 'It has not come yet.');
    const ticket = await done(expect, rest(h, USER), V.TicketGet, { id: opened.id }, 'Sam opening the Ticket');
    const mark = fake(h, 'email').sent.length;
    const body = fresh('It is on its way');
    await done(expect, rest(h, USER), V.Send, { conversationId: ticket.conversationId, channel: 'email', from: CAST_SENDER, subject: 'Re: Where is my order?', body }, 'Sam replies from the inbox');
    const shown = await done(expect, ada.d, H.PortalTicketGet, { id: opened.id }, 'Ada reading her portal Ticket');
    expect.ok(shown.messages.some((m) => m.direction === 'outbound' && m.body.includes(body)), 'the reply shows on her portal Ticket');
    await poll(async () => fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(ada.contact.email ?? '')) ?? null, 'the reply reaching Ada by email');
  },

  'helpdesk.portal.tickets.ac6': async ({ h, expect }) => {
    const ada = await member(h, expect);
    const bob = await member(h, expect, 'Bob');
    const opened = await opens(expect, ada, 'Blender arrived broken');
    expect.ok(!idsOf(await portalList(expect, bob)).includes(opened.id), "Ada's Ticket is not listed for Bob");
    refused(expect, await call(bob.d, H.PortalTicketGet, { id: opened.id }), 'not_found', "Bob opening Ada's Ticket by its id");
  },
} satisfies Bindings;
