// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CAST_CHANNEL_TOOLS, castAccount, unique } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { LEE, USER, V, send, without } from '../_support/messaging.ts';
import { ADMIN, ada, bob, call, done, forbidden, mentions, refused, rest, withRole, ident } from '../_support/steps.ts';
import { visitorChat } from '../_support/visitor-chat.ts';
import { IG, SIX_TOOLS, TG, TT, WA, WRITE_TOOLS, mark, networkIn, sentTo, writeOnEvery } from './helpers.ts';

const SECOND = 'Acme WhatsApp 2';

export const uses: BindingFile['uses'] = {
  'channels.inbox.ac1': [...SIX_TOOLS],
  'channels.inbox.ac2': [...SIX_TOOLS, 'conversations.send'],
  'channels.inbox.ac3': [...WRITE_TOOLS, 'contacts.create'],
  'channels.inbox.ac4': [...WRITE_TOOLS, 'conversations.send', 'contacts.create'],
  'channels.inbox.ac5': [...WRITE_TOOLS],
  'channels.inbox.ac6': [...CAST_CHANNEL_TOOLS, 'conversations.send', 'contacts.create'],
  'channels.inbox.ac7': [...WRITE_TOOLS, 'conversations.get'],
};

export default {
  'channels.inbox.ac1': async ({ h, expect }) => {
    const wrote = await writeOnEvery(h, expect);
    const inbox = await done(expect, rest(h, USER), V.ConversationList, { limit: 100 }, 'listing the inbox');
    for (const w of wrote) {
      const c = inbox.conversations.find((x) => x.id === w.conversation.id);
      expect.ok(c !== undefined, `the ${w.channel} conversation shows in Acme's one inbox`);
      if (!c) continue;
      expect.equal([c.channel, c.channelAccountId], [w.channel, w.account.id], `the ${w.channel} conversation is labelled with its Channel and Channel account`);
      expect.ok(c.unreadCount > 0, `the ${w.channel} conversation is marked unread`);
    }
    expect.equal(new Set(wrote.map((w) => w.conversation.id)).size, 6, 'six conversations, one per Channel');
  },

  'channels.inbox.ac2': async ({ h, expect }) => {
    const wrote = await writeOnEvery(h, expect);
    for (const w of wrote) {
      const body = unique(`Thanks for writing on ${w.channel}`);
      const before = w.key === 'chat' ? 0 : mark(h, w.key);
      const message = await send(h, expect, { conversationId: w.conversation.id, body }, `replying on ${w.channel} without choosing a Channel`);
      expect.equal([message.channel, message.channelAccountId], [w.channel, w.account.id], `the ${w.channel} reply goes on the Channel account the person wrote to`);
      if (w.key === 'chat') {
        const visitor = (w as typeof w & { visitor: { id: string; device: string } }).visitor;
        const shown = await visitorChat(h).shown(visitor);
        expect.equal(shown.messages.filter((m) => m.from === 'staff' && m.body === body).length, 1, 'the chat widget shows its reply once');
      } else {
        const taken = sentTo(h, w.key, before, w.from).filter((s) => s.body === body);
        expect.equal(taken.map((s) => s.account), [w.account.name], `the fake ${w.key} provider receives the reply once, from ${w.account.name}`);
      }
    }
  },

  'channels.inbox.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const w = await networkIn(h, expect, 'whatsapp', WA, { from: ident(h, '+12025550143'), name: 'Ada Lovelace', body: unique('Is my order ready?') });
    expect.equal(w.conversation.contactId, a.id, 'the conversation belongs to Ada');
    const matches = await done(expect, rest(h, USER), V.ConversationList, { filter: { contactId: a.id }, limit: 100 }, "listing Ada's conversations");
    expect.ok(matches.conversations.some((c) => c.id === w.conversation.id), "it is among Ada's conversations; no new Contact is made");
  },

  'channels.inbox.ac4': async ({ h, expect }) => {
    await castAccount(h, expect, WA);
    const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'whatsapp' }, 'listing WhatsApp numbers');
    let second = list.channelAccounts.find((a) => a.name === SECOND);
    if (!second) {
      const out = await done(
        expect,
        rest(h, ADMIN),
        V.ChannelAccountConnect,
        { channel: 'whatsapp', name: SECOND, credentials: { code: fake(h, 'whatsapp').signIn({ name: SECOND, address: '+12025550104' }) } },
        "connecting 'Acme WhatsApp 2'",
      );
      second = out.connected.find((a) => a.name === SECOND);
    }
    if (!second) throw new Error("'Acme WhatsApp 2' did not connect");
    await ada(h, expect);
    const w = await networkIn(h, expect, 'whatsapp', SECOND, { from: ident(h, '+12025550143'), name: 'Ada Lovelace', body: unique('Writing to your other number') });
    const before = mark(h, 'whatsapp');
    const body = unique('Answering from the number you wrote to');
    await send(h, expect, { conversationId: w.conversation.id, body }, 'a User replies to Ada');
    expect.equal(sentTo(h, 'whatsapp', before, ident(h, '+12025550143')).filter((s) => s.body === body).map((s) => s.account), [SECOND], "the reply goes from 'Acme WhatsApp 2', not from Acme WhatsApp");
  },

  'channels.inbox.ac5': async ({ h, expect }) => {
    await networkIn(h, expect, 'tiktok', TT);
    await withRole(h, USER, without('conversations', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), V.ConversationList, {}), 'listing the inbox without view in Conversations');
    });
  },

  'channels.inbox.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const account = await castAccount(h, expect, IG);
    const before = mark(h, 'instagram');
    const outcome = await call(rest(h, USER), V.Send, { contactId: b.id, channel: 'instagram', channelAccountId: account.id, to: 'bob_on_instagram', body: unique('Hello Bob') });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'sending Bob a first Instagram message', 'channelAccountId'), ['after the person writes to you', 'Instagram app'], 'the error says a reply goes only after the person writes, and to reply from the Instagram app');
    expect.equal(mark(h, 'instagram'), before, 'nothing is sent');
  },

  'channels.inbox.ac7': async ({ h, expect }) => {
    const w = await networkIn(h, expect, 'telegram', TG);
    const birch = await done(expect, rest(h, LEE, 'Birch'), V.ConversationList, { limit: 100 }, "Lee lists Birch's inbox");
    expect.ok(!birch.conversations.some((c) => c.id === w.conversation.id), "Birch's inbox does not show it");
    expect.refused(await call(rest(h, LEE, 'Birch'), V.ConversationGet, { id: w.conversation.id }), 'not_found', 'Lee opens the Acme conversation by its id');
  },
} satisfies Bindings;

