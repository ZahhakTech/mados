// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, RECONNECT_TOOLS, ago, castAccount, credentials, entries, handle, unique, writeIn, type NetworkKey } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { PUBLISH_TOOLS, script, withAgent } from '../_support/live-agents.ts';
import { USER, V, send, without } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, call, poll, userId, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';

const PAGE = 'Acme Facebook page';
const INSTAGRAM = 'Acme Instagram';

async function wrote(h: Harness, expect: Expect, key: NetworkKey, account: string, hours: number) {
  return writeIn(h, expect, key, { account, from: handle(key), body: unique('hello'), at: ago(hours) });
}

async function closed(h: Harness, expect: Expect, key: NetworkKey, account: string, words: readonly string[]): Promise<void> {
  const { conversation } = await wrote(h, expect, key, account, 8 * 24);
  const before = fake(h, key).sent.length;
  const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Sorry for the slow answer' });
  mentions(expect, refused(expect, outcome, 'invalid_input', 'a reply after the window', 'channelAccountId'), words, 'the error says the window has closed');
  expect.equal(fake(h, key).sent.length, before, 'nothing is sent');
}

async function noSend(h: Harness, expect: Expect, key: NetworkKey, account: string): Promise<void> {
  const { conversation } = await wrote(h, expect, key, account, 1);
  const before = fake(h, key).sent.length;
  await withRole(h, USER, without('conversations', ['send']), async () => {
    forbidden(expect, await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Hi' }), 'replying without send in Conversations');
  });
  expect.equal(fake(h, key).sent.length, before, 'nothing is sent');
}

const ON_PAGE = [...CHANNEL_TOOLS];

export const uses: BindingFile['uses'] = {
  'conversations.facebook.ac6': [...ON_PAGE, ...PUBLISH_TOOLS, 'live-ai-agents.channels.set', 'live-ai-agents.handoff', 'conversations.get'],
  'conversations.facebook.ac1': ON_PAGE,
  'conversations.facebook.ac2': [...RECONNECT_TOOLS],
  'conversations.facebook.ac3': ON_PAGE,
  'conversations.facebook.ac4': ON_PAGE,
  'conversations.facebook.ac5': ON_PAGE,
  'conversations.instagram.ac1': ON_PAGE,
  'conversations.instagram.ac2': ON_PAGE,
  'conversations.instagram.ac3': ON_PAGE,
  'conversations.instagram.ac4': ['channel-accounts.list'],
  'conversations.instagram.ac5': ON_PAGE,
};

export default {
  'conversations.facebook.ac1': async ({ h, expect }) => {
    const { conversation, message } = await wrote(h, expect, 'facebook', PAGE, 10 / 60);
    const before = fake(h, 'facebook').sent.length;
    const reply = await send(h, expect, { conversationId: conversation.id, body: unique('Happy to help') }, 'replying on Messenger');
    const sent = fake(h, 'facebook').sent.slice(before);
    expect.equal(sent.map((s) => [s.to, s.body]), [[message.from, reply.body]], 'the fake Facebook provider receives the reply');
    expect.ok((await entries(h, expect, conversation.id)).some((m) => m.id === reply.id && m.direction === 'outbound'), 'it shows in the conversation');
  },
  'conversations.facebook.ac2': async ({ h, expect }) => {
    const listed = (await done(expect, rest(h, OWNER), V.ChannelAccountList, {}, 'listing accounts')).channelAccounts;
    for (const account of listed.filter((a) => (a.name === PAGE || a.name === INSTAGRAM) && a.status !== 'disconnected')) {
      await done(expect, rest(h, OWNER), V.ChannelAccountDisconnect, { id: account.id }, `disconnecting ${account.name}`);
    }
    try {
      const out = await done(expect, rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'facebook', name: PAGE, credentials: credentials(h, PAGE), includeLinked: true }, 'connecting the page');
      const names = out.connected.map((a) => [a.name, a.channel, a.status]);
      expect.equal(names.sort(), [[INSTAGRAM, 'instagram', 'healthy'], [PAGE, 'facebook', 'healthy']].sort(), 'the same step connects the page and its Instagram account together');
    } finally {
      await castAccount(h, expect, PAGE);
      await castAccount(h, expect, INSTAGRAM);
    }
  },
  'conversations.facebook.ac3': async ({ h, expect }) => {
    const { conversation } = await wrote(h, expect, 'facebook', PAGE, 3 * 24);
    const before = fake(h, 'facebook').sent.length;
    const reply = await send(h, expect, { conversationId: conversation.id, body: unique('Sorry for the wait') }, 'replying 3 days later');
    expect.equal(fake(h, 'facebook').sent.slice(before).map((s) => s.tag), ['HUMAN_AGENT'], 'the reply goes with the provider\'s tag for a reply a person wrote');
    expect.ok(reply.providerTag !== null, 'the message records the tag');
  },
  'conversations.facebook.ac4': async ({ h, expect }) => {
    await closed(h, expect, 'facebook', PAGE, ['7']);
  },
  'conversations.facebook.ac5': async ({ h, expect }) => {
    await noSend(h, expect, 'facebook', PAGE);
  },
  'conversations.instagram.ac1': async ({ h, expect }) => {
    const story = `story-${handle()}`;
    const { conversation, message } = await writeIn(h, expect, 'instagram', { account: INSTAGRAM, from: handle('ig'), body: unique('love this'), kind: 'story-reply', postId: story });
    expect.equal(message.inReplyTo, { kind: 'story', externalId: story }, 'it shows in the inbox with the story it answers');
    const before = fake(h, 'instagram').sent.length;
    const reply = await send(h, expect, { conversationId: conversation.id, body: unique('Thank you') }, 'answering the story reply');
    expect.equal(fake(h, 'instagram').sent.slice(before).map((s) => s.body), [reply.body], 'the fake Instagram provider receives the answer');
  },
  'conversations.instagram.ac2': async ({ h, expect }) => {
    await noSend(h, expect, 'instagram', INSTAGRAM);
  },
  'conversations.instagram.ac3': async ({ h, expect }) => {
    await closed(h, expect, 'instagram', INSTAGRAM, ['window']);
  },
  'conversations.instagram.ac4': async ({ h, expect }) => {
    const name = 'Acme personal Instagram';
    const outcome = await call(rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'instagram', name, credentials: { code: fake(h, 'instagram').signIn({ name, kind: 'personal' }) } });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'connecting a personal account', 'credentials'), ['professional'], 'the error says only professional accounts can be connected');
    const listed = (await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing accounts')).channelAccounts;
    expect.ok(!listed.some((a) => a.name === name), 'nothing is connected');
  },
  'conversations.instagram.ac5': async ({ h, expect }) => {
    const { conversation } = await wrote(h, expect, 'instagram', INSTAGRAM, 1);
    const before = fake(h, 'instagram').sent.length;
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), V.Send, { conversationId: conversation.id, body: 'Hi from Birch' }), 'not_found', 'the Admin of Birch replies by id');
    expect.equal(fake(h, 'instagram').sent.length, before, 'nothing is sent');
  },
  'conversations.facebook.ac6': async ({ h, expect }) => {
    const page = await castAccount(h, expect, PAGE);
    const sam = userId(h, USER);
    await withAgent(h, expect, { tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { userId: sam } }, async () => {
      const before = fake(h, 'facebook').sent.length;
      script(h, [{ text: 'Thanks for getting in touch!' }]);
      const { conversation } = await wrote(h, expect, 'facebook', PAGE, 48);
      const handed = await poll(async () => {
        const c = await done(expect, rest(h, ADMIN), V.ConversationGet, { id: conversation.id, markRead: false }, 'the conversation');
        return c.assigneeId !== null ? c : null;
      }, 'the conversation handed to a User', 20_000);
      expect.equal(handed.assigneeId, sam, 'the conversation is handed to the User who takes hand-offs');
      expect.equal(fake(h, 'facebook').sent.length, before, 'after 24 hours only a person may reply: the agent sends nothing');
    }, page.id);
  },
} satisfies Bindings;
