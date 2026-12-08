// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { TEXTED_TOOLS, USER, V, smsTo } from '../_support/messaging.ts';
import { ADMIN, call, done, forbidden, poll, refused, rest, withRole } from '../_support/steps.ts';
import { CENTRE_TOOLS, H, TICKET_TOOLS, article, centreOf, lastPart, noneIn, ticketFor, visitor } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'helpdesk.answer.articles.ac1': ['help-articles.create', ...CENTRE_TOOLS, ...TEXTED_TOOLS, ...TICKET_TOOLS, 'tickets.get'],
  'helpdesk.answer.articles.ac2': ['help-articles.create'],
  'helpdesk.answer.articles.ac3': ['help-articles.create', 'help-articles.delete', 'help-articles.get'],
  'helpdesk.answer.articles.ac4': ['help-articles.create', 'help-articles.update'],
  'helpdesk.answer.articles.ac5': ['help-articles.create', ...TEXTED_TOOLS, ...TICKET_TOOLS],
};

export default {
  'helpdesk.answer.articles.ac5': async ({ h, expect }) => {
    const published = await article(h, expect, 'How to return an item');
    const { contact, conversation } = await ticketFor(h, expect, 'Ada Lovelace', 'How do I return my order?');
    const agent = h.liveAgent('Acme', { tools: ['help-articles.search', 'conversations.send'], talkingTo: contact.id }).driver('internal');
    const found = await done(expect, agent, H.HelpArticleSearch, { query: 'return' }, "the agent searching Acme's help articles");
    const link = found.articles.find((a) => a.id === published.id)?.url ?? '';
    expect.ok(link, `the agent finds the article with its link, got ${JSON.stringify(found.articles)}`);
    const mark = h.fakes.sms.sent.length;
    await done(expect, agent, V.Send, { conversationId: conversation.id, channel: 'sms', body: `You can return it within 30 days: ${link}` }, 'the agent answering from the article');
    await poll(async () => (smsTo(h, mark, contact.phone ?? '').some((m) => m.body.includes(link)) ? true : null), 'Ada to get the answer with the link');
  },
  'helpdesk.answer.articles.ac1': async ({ h, expect }) => {
    const published = await article(h, expect, 'How to return an item');
    const { contact, conversation, ticket } = await ticketFor(h, expect);
    const sam = rest(h, USER);
    const found = await done(expect, sam, H.HelpArticleSearch, { query: 'return' }, "searching articles for 'return'");
    const hit = found.articles.find((a) => a.id === published.id);
    expect.ok(hit?.url, `the article is offered with its link, got ${JSON.stringify(found.articles)}`);
    const link = hit?.url ?? '';
    const mark = h.fakes.sms.sent.length;
    const reply = await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', body: `Here is how: ${link}` }, 'sending the link to Ada');
    expect.equal(reply.conversationId, conversation.id, "the reply is in the Ticket's conversation");
    await poll(async () => (smsTo(h, mark, contact.phone ?? '').some((m) => m.body.includes(link)) ? true : null), 'Ada to get a text with the link');
    await poll(async () => {
      const t = await done(expect, sam, V.TicketGet, { id: ticket.id }, 'reading the Ticket');
      return t.messageIds.includes(reply.id) ? t : null;
    }, 'the reply to show on the Ticket');
    const centre = await centreOf(h, expect);
    expect.ok(link.startsWith(centre.url), `the link is on the help centre's address ${centre.url}, got ${link}`);
    const page = await done(expect, visitor(h), H.HelpCentreArticleGet, { centre: centre.slug, article: lastPart(link) }, 'opening the link with no session');
    expect.equal(page.title, published.title, 'the link opens the article');
  },

  'helpdesk.answer.articles.ac2': async ({ h, expect }) => {
    await article(h, expect, 'How to return an item');
    await withRole(h, USER, noneIn('help-centre'), async () => {
      forbidden(expect, await call(rest(h, USER), H.HelpArticleSearch, { query: 'return' }), 'searching articles without view in the help centre');
    });
  },

  'helpdesk.answer.articles.ac3': async ({ h, expect }) => {
    const published = await article(h, expect, 'How to return an item');
    await done(expect, rest(h, ADMIN), H.HelpArticleDelete, { id: published.id }, 'deleting the article');
    refused(expect, await call(rest(h, USER), H.HelpArticleGet, { id: published.id }), 'not_found', 'asking for its link by its id');
  },

  'helpdesk.answer.articles.ac4': async ({ h, expect }) => {
    const draft = await article(h, expect, 'Refund rules', { draft: true });
    const unpublished = await article(h, expect, 'Refund times');
    await done(expect, rest(h, ADMIN), H.HelpArticleUpdate, { id: unpublished.id, status: 'draft' }, "unpublishing 'Refund times'");
    const found = await done(expect, rest(h, USER), H.HelpArticleSearch, { query: 'refund' }, "searching articles for 'refund'");
    const ids = found.articles.map((a) => a.id);
    expect.ok(!ids.includes(draft.id) && !ids.includes(unpublished.id), `neither is offered, got ${JSON.stringify(found.articles.map((a) => a.title))}`);
  },
} satisfies Bindings;
