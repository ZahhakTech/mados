// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { productSpan } from '../../tests/src/acceptance/timing.ts';
import { RECONNECT_TOOLS, attention, castAccount, entries, reconnect, unique } from '../_support/channels.ts';
import type { Visitor } from '../_support/fakes-channels.ts';
import { fake } from '../_support/fakes.ts';
import { VISITOR_TOOLS, visitorCall, widgetKey } from '../_support/visitor-chat.ts';
import { PUBLISH_TOOLS, aiMessages, script, withAgent } from '../_support/live-agents.ts';
import * as CH from '../contracts/channels.ts';
import { USER, V, send, without, type Conversation } from '../_support/messaging.ts';
import { OWNER, ada, call, done, forbidden, mentions, poll, refused, rest, withRole, ident } from '../_support/steps.ts';

const WIDGET = 'Acme chat widget';
const READ = ['conversations.list', 'conversations.messages.list', 'channel-accounts.list', 'channel-accounts.connect', ...VISITOR_TOOLS];

async function chat(h: Harness, expect: Expect, body: string, device?: string): Promise<{ visitor: Visitor; conversation: Conversation; ms: number }> {
  const account = await castAccount(h, expect, WIDGET);
  const visitor = await fake(h, 'chat').open(WIDGET, device);
  const { value: conversation, ms } = await productSpan(h, async () => {
    await fake(h, 'chat').write(visitor, body);
    return poll(async () => {
      const list = await done(expect, rest(h, USER), V.ConversationList, { filter: { channelAccountId: account.id }, limit: 100 }, 'the inbox');
      return list.conversations.find((c) => c.lastMessage?.body === body) ?? null;
    }, `the chat '${body}' in the inbox`);
  });
  return { visitor, conversation, ms };
}

async function widgetShows(h: Harness, visitor: Visitor, body: string): Promise<number> {
  return (await productSpan(h, () => poll(async () => ((await fake(h, 'chat').shown(visitor)).messages.some((m) => m.from === 'staff' && m.body === body) ? true : null), `'${body}' in the widget`, 30_000))).ms;
}

export const uses: BindingFile['uses'] = {
  'conversations.live-chat.ac1': [...READ],
  'conversations.live-chat.ac2': [...READ],
  'conversations.live-chat.ac3': [...READ, 'contacts.create', 'conversations.get'],
  'conversations.live-chat.ac4': [...READ],
  'conversations.live-chat.ac5': [...READ, ...RECONNECT_TOOLS, 'needs-attention.list'],
  'conversations.live-chat.ac7': [...READ],
  'conversations.live-chat.ac6': [...READ, ...PUBLISH_TOOLS, 'live-ai-agents.channels.set', 'live-chat.visitor.open', 'live-chat.visitor.write', 'live-chat.visitor.details', 'live-chat.visitor.read', 'live-chat.widgets.configure'],
};


export default {
  'conversations.live-chat.ac1': async ({ h, expect }) => {
    const { visitor, conversation, ms } = await chat(h, expect, unique('do you deliver to Lyon'));
    expect.ok(ms <= 1000, `the new conversation shows in the inbox within 1 second (took ${ms} ms)`);
    const reply = unique('Yes, every Tuesday');
    await send(h, expect, { conversationId: conversation.id, body: reply }, 'the User replies');
    const took = await widgetShows(h, visitor, reply);
    expect.ok(took <= 1000, `the reply appears in the widget within 1 second (took ${took} ms)`);
  },
  'conversations.live-chat.ac2': async ({ h, expect }) => {
    const { visitor, conversation } = await chat(h, expect, unique('anyone there'));
    const typing = await done(expect, rest(h, USER), V.TypingSet, { conversationId: conversation.id, typing: true }, 'the User starts typing');
    const stopped = Date.now();
    expect.ok(typing.until !== null && Date.parse(typing.until) - stopped <= 5_500, 'the indicator lasts at most 5 seconds past the last keystroke');
    expect.ok((await fake(h, 'chat').shown(visitor)).typing, 'the widget shows that someone is typing');
    await poll(async () => ((await fake(h, 'chat').shown(visitor)).typing ? null : true), 'the indicator to go', 8_000);
    const after = Date.now() - stopped;
    expect.ok(after >= 4_000 && after <= 6_500, `the widget stops showing it 5 seconds after the typing stops (took ${after} ms)`);
  },
  'conversations.live-chat.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const before = await chat(h, expect, unique('earlier question from Ada'), 'ada-laptop');
    await fake(h, 'chat').form(before.visitor, { email: ident(h, 'ada@example.com') });
    const earlier = unique('earlier answer for Ada');
    await send(h, expect, { conversationId: before.conversation.id, body: earlier }, 'staff answer Ada\'s earlier chat');
    const now = await chat(h, expect, unique('a new visitor asks'), 'cafe-tablet');
    await fake(h, 'chat').form(now.visitor, { email: ident(h, 'ada@example.com') });
    const linked = await poll(async () => {
      const outcome = await call(rest(h, USER), V.ConversationGet, { id: now.conversation.id, markRead: false });
      const data = expect.done<Record<string, unknown>>(outcome, 'staff open the chat');
      return data['contactId'] === a.id ? data : null;
    }, 'the chat to link to Ada');
    expect.equal(linked['contactVerified'], false, 'staff see the chat linked to Ada and marked unverified');
    const shown = await fake(h, 'chat').shown(now.visitor);
    expect.ok(!shown.messages.some((m) => m.body === earlier || m.body === before.conversation.lastMessage?.body), 'the widget shows none of Ada\'s earlier messages');
  },
  'conversations.live-chat.ac4': async ({ h, expect }) => {
    const { visitor, conversation } = await chat(h, expect, unique('is anyone answering'));
    const reply = unique('Hello from a viewer');
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: reply }), 'replying without send in Conversations');
    });
    expect.ok(!(await fake(h, 'chat').shown(visitor)).messages.some((m) => m.from === 'staff'), 'nothing reaches the widget');
  },
  'conversations.live-chat.ac5': async ({ h, expect }) => {
    const { conversation } = await chat(h, expect, unique('hello before the widget goes'));
    const widget = await castAccount(h, expect, WIDGET);
    try {
      await done(expect, rest(h, OWNER), V.ChannelAccountDisconnect, { id: widget.id }, 'disconnecting the widget');
      const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Sorry for the wait' });
      mentions(expect, refused(expect, outcome, 'invalid_input', 'replying on a disconnected widget', 'channelAccountId'), ['disconnected'], 'the error says the Channel account is disconnected');
      expect.ok(!(await entries(h, expect, conversation.id)).some((m) => m.body === 'Sorry for the wait'), 'nothing is sent');
      await attention(h, expect, [WIDGET, 'reconnect'], 'Needs attention offers to reconnect it');
    } finally {
      await reconnect(h, expect, WIDGET);
    }
  },
  'conversations.live-chat.ac7': async ({ h, expect }) => {
    const device = `phone-${Date.now()}`;
    const { visitor, conversation } = await chat(h, expect, unique('I will wait for an answer'), device);
    await fake(h, 'chat').leave(visitor);
    const reply = unique('Here is your answer');
    await send(h, expect, { conversationId: conversation.id, body: reply }, 'the User replies after the visitor left');
    const back = await fake(h, 'chat').open(WIDGET, device);
    expect.ok((await fake(h, 'chat').shown(back)).messages.some((m) => m.from === 'staff' && m.body === reply), 'the widget shows the reply');
  },
  'conversations.live-chat.ac6': async ({ h, expect }) => {
    const widget = await castAccount(h, expect, 'Acme chat widget');
    const notice = 'You are chatting with our AI assistant; ask for a person any time.';
    const configure = async (aiNotice: string | null, what: string) => {
      const set = await rest(h, OWNER).call('live-chat.widgets.configure', { channelAccountId: widget.id, aiNotice });
      expect.ok(set.ok, `${what}: ${set.ok ? '' : `${set.error.code}: ${set.error.message}`}`);
    };
    await withAgent(h, expect, {}, async (agent) => {
      const chat = fake(h, 'chat');
      const key = await widgetKey(h, 'Acme chat widget');
      const asks = async (who: string, email: string) => {
        const visitor = await chat.open('Acme chat widget');
        await chat.form(visitor, { email });
        script(h, [{ text: 'We are open from 8 to 6, Monday to Saturday.' }]);
        await chat.write(visitor, 'What are your opening hours?');
        const shown = await poll(async () => {
          const read = await visitorCall(h, CH.VisitorRead, { widgetKey: key, visitorToken: visitor.id });
          if (!read.ok) return null;
          const parsed = CH.VisitorRead.output.safeParse(read.data);
          if (!parsed.success) throw new Error(`live-chat.visitor.read answered outside its contract: ${parsed.error.message.slice(0, 400)}`);
          const fromAi = parsed.data.messages.filter((m) => m.from === 'ai');
          return fromAi.some((m) => m.body.includes('8 to 6')) ? fromAi.map((m) => m.body) : null;
        }, `${who}: the agent's reply in the widget`);
        return shown;
      };
      await configure(notice, 'the business writes its AI notice');
      const a = await ada(h, expect);
      const shown = await asks('with a notice', a.email ?? '');
      expect.ok(shown[0] === notice && shown.findIndex((b) => b.includes('8 to 6')) > 0, `the notice comes first in the chat, then the reply: ${JSON.stringify(shown).slice(0, 400)}`);
      const replies = await poll(async () => {
        const got = (await aiMessages(h, expect, a.id)).filter((m) => m.body.includes('8 to 6'));
        return got.length ? got : null;
      }, 'the reply in the conversation');
      expect.equal(replies[0]?.author, { kind: 'live-ai-agent', id: agent.id }, 'the conversation shows which agent answered');
      await configure(null, 'the notice taken off');
      const bare = await asks('with no notice', `bo.${Date.now().toString(36)}@example.com`);
      expect.ok(bare.length > 0 && bare[0]?.includes('8 to 6') === true && !bare.includes(notice), `a widget with no notice shows the reply alone: ${JSON.stringify(bare).slice(0, 400)}`);
    }, widget.id);
  },
} satisfies Bindings;
