// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { KIM, LEE, TEXTED_TOOLS, USER, V, notificationsAbout, viewOnly } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, C, ada, done, notified, forbidden, mentions, poll, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { talker } from './people.ts';
import { SMS_TOOLS, textAgent, textUnanswered, withAgent } from '../_support/live-agents.ts';
import { V as VV, entriesOf } from '../_support/messaging.ts';

export const uses: BindingFile['uses'] = {
  'conversations.assign.ac6': [...SMS_TOOLS, 'live-ai-agents.handoff', 'conversations.get', 'notifications.list'],
  'conversations.assign.ac1': [...TEXTED_TOOLS, 'notifications.list', 'contacts.get'],
  'conversations.assign.ac2': [...TEXTED_TOOLS, 'conversations.get', 'contacts.get'],
  'conversations.assign.ac3': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.assign.ac4': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.assign.ac5': [...TEXTED_TOOLS, 'conversations.get', 'contacts.get', 'activity-log.undo'],
  'conversations.assign.ac7': [...TEXTED_TOOLS, 'conversations.get'],
};


export default {
  'conversations.assign.ac1': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    await done(expect, rest(h, USER), V.Assign, { id: conversation.id, assigneeId: userId(h, KIM) }, 'assigning it to Kim');
    await poll(async () => ((await notificationsAbout(h, expect, KIM, conversation.id)) > 0 ? true : null), 'Kim to get a Notification');
    const kim = await done(expect, rest(h, KIM), V.ConversationList, { filter: { assignee: 'me' } }, "Kim's 'assigned to me' filter");
    expect.ok(kim.conversations.some((c) => c.id === conversation.id), "it shows in Kim's 'assigned to me' filter");
    expect.equal((await done(expect, rest(h, ADMIN), C.ContactGet, { id: contact.id }, 'reading Ada')).ownerId, contact.ownerId, "Ada's owner is unchanged");
  },

  'conversations.assign.ac2': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    await withRole(h, KIM, 'assigned', async () => {
      expect.refused(await rest(h, KIM).call(V.ConversationGet.name, { id: conversation.id }), 'not_found', 'Kim cannot see the conversation yet');
      await done(expect, rest(h, USER), V.Assign, { id: conversation.id, assigneeId: userId(h, KIM) }, 'Sam assigns it to Kim');
      await done(expect, rest(h, KIM), C.ContactGet, { id: contact.id }, 'Kim now sees Ada');
      await done(expect, rest(h, KIM), V.ConversationGet, { id: conversation.id, markRead: false }, 'and the conversation');
    });
  },

  'conversations.assign.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, viewOnly('conversations'), async () => {
      forbidden(expect, await rest(h, USER).call(V.Assign.name, { id: conversation.id, assigneeId: userId(h, KIM) }), 'assigning with view but not edit');
    });
    expect.equal((await done(expect, rest(h, ADMIN), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading it')).assigneeId, null, 'it stays unassigned');
  },

  'conversations.assign.ac4': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const outcome = await rest(h, USER).call(V.Assign.name, { id: conversation.id, assigneeId: userId(h, LEE) });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'assigning to Lee, who does not reach Acme', 'assigneeId'), ['Lee'], 'the error says Lee cannot be assigned in Acme');
    expect.equal((await done(expect, rest(h, ADMIN), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading it')).assigneeId, null, 'nothing changes');
  },

  'conversations.assign.ac5': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const d = rest(h, USER);
    await done(expect, d, V.Assign, { id: conversation.id, assigneeId: userId(h, KIM) }, 'assigning it to Kim');
    expect.ok((await done(expect, rest(h, ADMIN), C.ContactGet, { id: contact.id }, 'reading Ada')).followerIds.includes(userId(h, KIM)), 'Kim follows Ada now');
    await undoLast(h, expect, d, conversation.id, 'undoing the assignment');
    expect.equal((await done(expect, rest(h, ADMIN), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading it')).assigneeId, null, 'it is unassigned again');
    expect.ok(!(await done(expect, rest(h, ADMIN), C.ContactGet, { id: contact.id }, 'reading Ada')).followerIds.includes(userId(h, KIM)), 'and Kim no longer follows Ada');
  },

  'conversations.assign.ac7': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    expect.refused(await rest(h, BIRCH_ADMIN, 'Birch').call(V.Assign.name, { id: conversation.id, assigneeId: userId(h, BIRCH_ADMIN) }), 'not_found', 'the Admin of Birch assigns it to themselves');
    expect.equal((await done(expect, rest(h, ADMIN), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading it')).assigneeId, null, 'nothing changes');
  },
  'conversations.assign.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const kim = userId(h, 'Kim');
    await withAgent(h, expect, { tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { userId: kim } }, async () => {
      const first = 'Hi, I have a question about my cleaning.';
      await textAgent(h, expect, a, first, [{ text: 'Happy to help. What would you like to know?' }], 'Ada starts a chat');
      const { conversationId } = await textAgent(h, expect, a, 'Can I speak to a person?', [{ tool: 'live-ai-agents.handoff', input: { to: 'person' } }, { text: 'Kim will be with you shortly.' }], 'Ada asks to speak to a person');
      const c = await done(expect, rest(h, ADMIN), VV.ConversationGet, { id: conversationId, markRead: false }, 'the conversation');
      expect.equal(c.assigneeId, kim, 'the conversation is assigned to Kim');
      expect.ok((await notified(h, expect, 'Kim', conversationId)) > 0, 'Kim gets a Notification');
      const history = (await entriesOf(h, expect, conversationId, 'Kim')).map((m) => m.body);
      expect.ok(history.some((b) => b.includes(first)) && history.some((b) => b.includes('Happy to help')), `Kim sees the full history: ${JSON.stringify(history).slice(0, 300)}`);
      await textUnanswered(h, expect, a, 'Hello?', 'Ada writes after the hand-off');
    });
  },
} satisfies Bindings;
