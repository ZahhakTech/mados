// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_CHANNEL_TOOLS, RECONNECT_TOOLS, castAccount, reconnect, unique } from '../_support/channels.ts';
import { USER, V, send } from '../_support/messaging.ts';
import { OWNER, done, mentions, poll, refused, rest } from '../_support/steps.ts';
import { VISITOR_TOOLS, keyOf, visitorCall, visitorChat } from '../_support/visitor-chat.ts';
import { quiet } from '../workflows/helpers-triggers.ts';
import { CH, WIDGET, chatIn } from './helpers.ts';

const TOOLS = [...VISITOR_TOOLS, ...CAST_CHANNEL_TOOLS, 'conversations.list', 'conversations.messages.list'];

async function inInbox(h: Harness, expect: Expect, body: string): Promise<boolean> {
  const account = await castAccount(h, expect, WIDGET);
  const list = await done(expect, rest(h, USER), V.ConversationList, { filter: { channelAccountId: account.id }, limit: 100 }, "listing the widget's chats");
  return list.conversations.some((c) => c.lastMessage?.body === body);
}

export const uses: BindingFile['uses'] = {
  'channels.live-chat.visitor.ac1': [...TOOLS],
  'channels.live-chat.visitor.ac2': [...TOOLS],
  'channels.live-chat.visitor.ac3': [...TOOLS, ...RECONNECT_TOOLS],
  'channels.live-chat.visitor.ac4': [...TOOLS, 'conversations.comments.add', 'conversations.send'],
  'channels.live-chat.visitor.ac5': [...TOOLS],
  'channels.live-chat.visitor.ac6': [...TOOLS],
};

export default {
  'channels.live-chat.visitor.ac1': async ({ h, expect }) => {
    const body = unique('do you open on Sunday');
    const wrote = await chatIn(h, expect, body);
    expect.equal(wrote.conversation.channel, 'live-chat', 'it reaches Acme\'s inbox as a new conversation on Acme chat widget');
    const shown = await visitorChat(h).shown(wrote.visitor);
    expect.ok(shown.messages.some((m) => m.from === 'visitor' && m.body === body), 'the widget shows their message');
  },

  'channels.live-chat.visitor.ac2': async ({ h, expect }) => {
    const other = await chatIn(h, expect, unique('my order number is 4471'));
    const outcome = await visitorCall(h, CH.VisitorRead, { widgetKey: keyOf(h, other.visitor), visitorToken: randomBytes(24).toString('base64url') });
    const text = JSON.stringify(outcome);
    expect.ok(!text.includes(other.body), "nothing of the other visitor's chat is shown");
    if (outcome.ok) expect.equal((outcome.data as { messages: unknown[] }).messages.length, 0, 'a made-up token shows an empty chat at most');
  },

  'channels.live-chat.visitor.ac3': async ({ h, expect }) => {
    const before = await chatIn(h, expect, unique('hello before the widget goes'));
    const key = keyOf(h, before.visitor);
    const widget = await castAccount(h, expect, WIDGET);
    try {
      await done(expect, rest(h, OWNER), V.ChannelAccountDisconnect, { id: widget.id }, 'disconnecting the widget');
      const body = unique('anyone still there');
      const outcome = await visitorCall(h, CH.VisitorWrite, { widgetKey: key, visitorToken: before.visitor.id, body });
      mentions(expect, refused(expect, outcome, 'invalid_input', 'writing to a disconnected widget', 'widgetKey'), ['not available'], 'the error says the chat is not available');
      await quiet(1_000);
      const list = await done(expect, rest(h, USER), V.ConversationList, { limit: 100 }, 'listing the inbox');
      expect.ok(!list.conversations.some((c) => c.lastMessage?.body === body), 'nothing reaches the inbox');
    } finally {
      await reconnect(h, expect, WIDGET);
    }
  },

  'channels.live-chat.visitor.ac4': async ({ h, expect }) => {
    const wrote = await chatIn(h, expect, unique('can I pay by card'));
    const note = unique('internal: check whether card payments are on');
    await done(expect, rest(h, USER), V.CommentAdd, { conversationId: wrote.conversation.id, body: note }, 'Sam adds an internal comment');
    const reply = unique('Yes, we take cards');
    await send(h, expect, { conversationId: wrote.conversation.id, body: reply }, 'Sam replies');
    const shown = await poll(async () => {
      const now = await visitorChat(h).shown(wrote.visitor);
      return now.messages.some((m) => m.body === reply) ? now : null;
    }, "Sam's reply in the widget", 10_000);
    expect.ok(shown.messages.some((m) => m.from === 'staff' && m.body === reply), "the widget shows Sam's reply");
    expect.ok(!JSON.stringify(shown).includes(note), 'the widget never shows the comment');
  },

  'channels.live-chat.visitor.ac5': async ({ h, expect }) => {
    const flooding = await chatIn(h, expect, unique('first of many'));
    const key = keyOf(h, flooding.visitor);
    const quietOne = await visitorChat(h).open(WIDGET);
    const calm = unique('just one question about opening hours');
    const burst = Array.from({ length: 100 }, (_, i) => visitorCall(h, CH.VisitorWrite, { widgetKey: key, visitorToken: flooding.visitor.id, body: `burst ${i}` }));
    const [outcomes, theirs] = await Promise.all([Promise.all(burst), visitorCall(h, CH.VisitorWrite, { widgetKey: keyOf(h, quietOne), visitorToken: quietOne.id, body: calm })]);
    const slowed = outcomes.filter((o) => !o.ok && o.error.code === 'quota_exceeded');
    expect.ok(slowed.length > 0, `some of the burst is refused (${slowed.length} of 100)`);
    const first = slowed[0];
    expect.ok(first !== undefined && !first.ok && typeof first.error.retryAfterSeconds === 'number', 'the refusal gives a time to try again');
    expect.ok(theirs.ok, `the other visitor's message is taken (${theirs.ok ? 'ok' : theirs.error.code})`);
    await poll(async () => ((await inInbox(h, expect, calm)) ? true : null), "the other visitor's message in the inbox", 10_000);
  },

  'channels.live-chat.visitor.ac6': async ({ h, expect }) => {
    const wrote = await chatIn(h, expect, unique('a short hello first'));
    const body = `${unique('long')} ${'x'.repeat(5_001)}`;
    const outcome = await visitorCall(h, CH.VisitorWrite, { widgetKey: keyOf(h, wrote.visitor), visitorToken: wrote.visitor.id, body });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'writing more than 5,000 characters', 'body'), ['5'], 'the error names the limit');
    await quiet(1_000);
    expect.ok(!(await inInbox(h, expect, body)), 'nothing reaches the inbox');
  },
} satisfies Bindings;

