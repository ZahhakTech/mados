// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { RECONNECT_TOOLS, attention, castAccount, entries, handle, reconnect, unique, writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, R, approvalOf, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';

const READ = ['conversations.list', 'conversations.messages.list'];

async function telegramCount(h: Parameters<typeof castAccount>[0], expect: Parameters<typeof castAccount>[1]): Promise<number> {
  const list = await done(expect, rest(h, OWNER), V.ChannelAccountList, { channel: 'telegram' }, 'listing Telegram bots');
  return list.channelAccounts.filter((a) => a.status !== 'disconnected').length;
}

export const uses: BindingFile['uses'] = {
  'conversations.channel-account.connect.ac1': [...READ],
  'conversations.channel-account.connect.ac4': [...READ, ...RECONNECT_TOOLS, 'conversations.send', 'needs-attention.list'],
  'conversations.channel-account.connect.ac5': [...READ, ...RECONNECT_TOOLS, 'conversations.send'],
  'conversations.channel-account.connect.ac6': ['approvals.get'],
};

export default {
  'conversations.channel-account.connect.ac1': async ({ h, expect }) => {
    const first = await castAccount(h, expect, 'Acme Telegram bot');
    const out = await done(
      expect,
      rest(h, ADMIN),
      V.ChannelAccountConnect,
      { channel: 'telegram', name: 'Acme Telegram bot two', credentials: { token: fake(h, 'telegram').token('Acme Telegram bot two') } },
      'connecting a second bot',
    );
    const second = out.connected[0];
    if (!second) throw new Error('no account connected');
    const listed = (await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'telegram' }, 'listing bots')).channelAccounts;
    for (const id of [first.id, second.id]) {
      expect.equal(listed.find((a) => a.id === id)?.status, 'healthy', 'both bots show as healthy Channel accounts');
    }
    const one = await writeIn(h, expect, 'telegram', { account: 'Acme Telegram bot', from: handle('tg'), body: unique('to the first bot') });
    const two = await writeIn(h, expect, 'telegram', { account: 'Acme Telegram bot two', from: handle('tg'), body: unique('to the second bot') });
    expect.equal([one.message.channelAccountId, two.message.channelAccountId], [first.id, second.id], 'each message is labelled with its bot');
  },
  'conversations.channel-account.connect.ac2': async ({ h, expect }) => {
    const before = await telegramCount(h, expect);
    forbidden(expect, await call(rest(h, USER), V.ChannelAccountConnect, { channel: 'telegram', name: 'Sam bot', credentials: { token: fake(h, 'telegram').token('Sam bot') } }), 'a User connects a bot');
    expect.equal(await telegramCount(h, expect), before, 'nothing is connected');
  },
  'conversations.channel-account.connect.ac3': async ({ h, expect }) => {
    const before = await telegramCount(h, expect);
    const outcome = await call(rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'telegram', name: 'Wrong bot', credentials: { token: fake(h, 'telegram').token('Wrong bot', false) } });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a wrong token', 'credentials'), ['token'], 'the error says the provider rejected the token');
    expect.equal(await telegramCount(h, expect), before, 'nothing is connected');
  },
  'conversations.channel-account.connect.ac4': async ({ h, expect }) => {
    const { conversation } = await writeIn(h, expect, 'facebook', { account: 'Acme Facebook page', from: handle('fb'), body: unique('hello page') });
    const reason = 'The page admin removed the app';
    try {
      await fake(h, 'facebook').revoke('Acme Facebook page', reason);
      const before = fake(h, 'facebook').sent.length;
      const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Thanks for writing' });
      mentions(expect, refused(expect, outcome, 'invalid_input', 'replying on a revoked page', 'channelAccountId'), ['removed the app'], 'the reply is refused with the provider\'s reason');
      expect.equal(fake(h, 'facebook').sent.length, before, 'nothing reaches the provider');
      await attention(h, expect, ['Acme Facebook page', 'reconnect'], 'Needs attention says to reconnect the page');
    } finally {
      await reconnect(h, expect, 'Acme Facebook page');
    }
  },
  'conversations.channel-account.connect.ac5': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, 'Acme Telegram bot');
    const chats = [];
    for (let i = 0; i < 10; i++) chats.push(await writeIn(h, expect, 'telegram', { account: 'Acme Telegram bot', from: handle('tg'), body: unique(`chat ${i + 1}`) }));
    try {
      const gone = await done(expect, rest(h, ADMIN), V.ChannelAccountDisconnect, { id: bot.id }, 'disconnecting the bot');
      expect.equal(gone.status, 'disconnected', 'the bot is disconnected');
      for (const chat of chats) {
        const read = await entries(h, expect, chat.conversation.id);
        expect.ok(read.some((m) => m.id === chat.message.id), 'the conversation stays readable');
      }
      const first = chats[0];
      if (!first) throw new Error('no chat');
      const outcome = await call(rest(h, USER), V.Send, { conversationId: first.conversation.id, body: 'Still there?' });
      mentions(expect, refused(expect, outcome, 'invalid_input', 'replying on a disconnected bot', 'channelAccountId'), ['disconnected'], 'new replies are refused because the account is disconnected');
    } finally {
      await reconnect(h, expect, 'Acme Telegram bot');
    }
  },
  'conversations.channel-account.connect.ac6': async ({ h, expect }) => {
    const page = await castAccount(h, expect, 'Acme Facebook page');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, V.ChannelAccountDisconnect, { id: page.id }), 'the assistant disconnects the page');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'it waits in the Approvals list');
    const listed = (await done(expect, rest(h, ADMIN), V.ChannelAccountList, {}, 'listing accounts')).channelAccounts.find((a) => a.id === page.id);
    expect.equal(listed?.status, 'healthy', 'the page stays connected until someone approves');
  },
  'conversations.channel-account.connect.ac7': async ({ h, expect }) => {
    const acme = await castAccount(h, expect, 'Acme WhatsApp');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ChannelAccountList, { includeDisconnected: true }, 'the Admin of Birch lists accounts');
    expect.ok(!birch.channelAccounts.some((a) => a.id === acme.id || a.name.startsWith('Acme')), 'none of Acme\'s Channel accounts show');
  },
} satisfies Bindings;
