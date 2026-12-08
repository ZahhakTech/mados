// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, KB_TOOLS, LOG_TOOLS, SMS_TOOLS, knowledgeBase, logEntries, smsAgent, textAgent } from '../_support/live-agents.ts';
import { TEXTED_TOOLS, USER, V, without } from '../_support/messaging.ts';
import { memo } from '../_support/platform.ts';
import { call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';
import * as H from '../contracts/helpdesk.ts';
import { person, talker } from './people.ts';

const ANSWERED = [...SMS_TOOLS, ...KB_TOOLS, 'conversations.messages.ai-info'] as const;

export const uses: BindingFile['uses'] = {
  'conversations.ai-reply.info.ac1': ANSWERED,
  'conversations.ai-reply.info.ac2': [...ANSWERED, ...LOG_TOOLS, 'live-ai-agents.reviews.flag'],
  'conversations.ai-reply.info.ac3': [...TEXTED_TOOLS, 'conversations.send'],
  'conversations.ai-reply.info.ac4': [...TEXTED_TOOLS, 'conversations.send'],
  'conversations.ai-reply.info.ac5': [...ANSWERED, 'tickets.create', 'portal-tickets.list'],
};

const QUESTION = 'When do you close?';
const ANSWER = 'We close at 18:00 every weekday.';

async function hoursAgent(h: Harness, expect: Expect) {
  const faq = await knowledgeBase(h, expect, 'Opening hours', [{ kind: 'qa', question: QUESTION, answer: ANSWER }]);
  const agent = await smsAgent(h, expect, { tools: ['conversations.send', 'knowledge-bases.search'], knowledgeBaseIds: [faq.id] });
  return { faq, agent };
}

function asks(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, faqId: string, what: string) {
  return textAgent(h, expect, contact, QUESTION, [{ tool: 'knowledge-bases.search', input: { ids: [faqId], query: 'closing time' } }, { text: ANSWER }], what);
}

function answered(h: Harness, expect: Expect) {
  return memo(h, 'ai-info answered', async () => {
    const { faq, agent } = await hoursAgent(h, expect);
    const ada = await person(h, expect);
    const { reply } = await asks(h, expect, ada, faq.id, 'Ada asks when Acme closes');
    return { faq, agent, ada, reply };
  });
}

export default {
  'conversations.ai-reply.info.ac1': async ({ h, expect }) => {
    const { faq, agent, reply } = await answered(h, expect);
    const info = await done(expect, rest(h, USER), V.AiInfo, { messageId: reply.id }, "Sam opening the reply's details");
    expect.equal([info.agent.id, info.agent.name], [agent.id, agent.name], 'they see the agent');
    expect.equal(info.agent.version, agent.liveVersion ?? 1, 'and its version');
    expect.ok(info.sources.some((s) => s.id === faq.id || s.title.includes('Opening hours') || s.title.includes(QUESTION)), `and the knowledge-base article it used: ${JSON.stringify(info.sources)}`);
    expect.ok(info.cost.amountMicros > 0, `and the cost: ${JSON.stringify(info.cost)}`);
  },
  'conversations.ai-reply.info.ac2': async ({ h, expect }) => {
    const { agent, reply } = await answered(h, expect);
    const note = 'Wrong: on Fridays we close at 16:00.';
    await done(expect, rest(h, USER), A.ReviewFlag, { messageId: reply.id, note }, 'Sam flagging the reply as wrong with a note');
    const list = await logEntries(h, expect, agent.id);
    const flagged = list.reviews.filter((r) => r.messageId === reply.id);
    expect.equal(flagged.map((r) => r.note), [note], "it appears in the agent's review list with the note");
  },
  'conversations.ai-reply.info.ac5': async ({ h, expect }) => {
    const { faq, agent } = await hoursAgent(h, expect);
    const ada = await person(h, expect);
    const first = await asks(h, expect, ada, faq.id, 'Ada asks when Acme closes');
    const opened = await done(expect, rest(h, USER), V.TicketCreate, { conversationId: first.conversationId }, "Sam opening a Ticket from Ada's conversation");
    const { reply } = await asks(h, expect, ada, faq.id, 'Ada asks again on her Ticket');
    const portal = (await done(expect, h.member('Acme', ada.id).driver('internal'), H.PortalTicketList, {}, 'Ada reading her Tickets in the Client portal')).tickets;
    const mine = portal.find((t) => t.id === opened.id);
    expect.ok(mine?.messages.some((m) => m.id === reply.id && m.body === reply.body), `the reply shows on her Ticket: ${JSON.stringify(mine ?? null).slice(0, 400)}`);
    const shown = JSON.stringify(mine ?? {});
    for (const hidden of [agent.id, agent.name, faq.id, 'Opening hours', 'knowledge', 'version', 'cost', 'amountMicros', 'writtenByAi', 'sources']) {
      expect.ok(!shown.includes(hidden), `the reply shows without any of the AI details: '${hidden}' is in ${shown.slice(0, 400)}`);
    }
  },
  'conversations.ai-reply.info.ac3': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const agent = h.liveAgent('Acme', { tools: ['conversations.send'], talkingTo: contact.id }).driver('internal');
    const answer = await done(expect, agent, V.Send, { conversationId: conversation.id, channel: 'sms', body: 'We open at 9.' }, 'a Live AI agent answering Ada');
    await withRole(h, USER, without('conversations', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), V.AiInfo, { messageId: answer.id }), "opening the reply's details by id without view in Conversations");
    });
  },
  'conversations.ai-reply.info.ac4': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const sams = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body: 'Hi Ada, Sam here.' }, 'Sam writes to Ada');
    expect.equal(sams.writtenByAi, false, 'the message was written by a person');
    mentions(expect, refused(expect, await call(rest(h, USER), V.AiInfo, { messageId: sams.id }), 'invalid_input', "opening the AI details of Sam's message", 'messageId'), ['AI'], 'the error says the message was not written by AI');
  },
} satisfies Bindings;
