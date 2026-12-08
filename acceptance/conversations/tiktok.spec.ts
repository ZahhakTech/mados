// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, ago, entries, handle, unique, writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, send } from '../_support/messaging.ts';
import { ADMIN, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';

const TIKTOK = 'Acme TikTok';

async function notConnected(h: Harness, expect: Expect, name: string): Promise<void> {
  const listed = (await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'tiktok' }, 'listing TikTok accounts')).channelAccounts;
  expect.ok(!listed.some((a) => a.name === name), 'nothing is connected');
}

export const uses: BindingFile['uses'] = {
  'conversations.tiktok.ac1': [...CHANNEL_TOOLS],
  'conversations.tiktok.ac2': [...CHANNEL_TOOLS],
  'conversations.tiktok.ac3': ['channel-accounts.list'],
  'conversations.tiktok.ac4': ['channel-accounts.list'],
  'conversations.tiktok.ac5': ['channel-accounts.list'],
};

export default {
  'conversations.tiktok.ac1': async ({ h, expect }) => {
    const person = handle('tt');
    const { conversation } = await writeIn(h, expect, 'tiktok', { account: TIKTOK, from: person, body: unique('do you ship to Nice'), at: ago(1) });
    const before = fake(h, 'tiktok').sent.length;
    const reply = await send(h, expect, { conversationId: conversation.id, body: unique('Yes, we do') }, 'replying on TikTok');
    expect.equal(fake(h, 'tiktok').sent.slice(before).map((s) => [s.to, s.body]), [[person, reply.body]], 'the fake TikTok provider receives the reply');
    expect.ok((await entries(h, expect, conversation.id)).some((m) => m.id === reply.id), 'it shows in the conversation');
  },
  'conversations.tiktok.ac2': async ({ h, expect }) => {
    const { conversation } = await writeIn(h, expect, 'tiktok', { account: TIKTOK, from: handle('tt'), body: unique('hello'), at: ago(10 * 24) });
    const before = fake(h, 'tiktok').sent.length;
    const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Sorry for the wait' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a reply after the window', 'channelAccountId'), ['window'], 'the error says the reply window has closed');
    expect.equal(fake(h, 'tiktok').sent.length, before, 'nothing is sent');
  },
  'conversations.tiktok.ac3': async ({ h, expect }) => {
    const name = 'Acme TikTok UK';
    const code = fake(h, 'tiktok').signIn({ name, kind: 'business', country: 'GB' });
    const message = refused(expect, await call(rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'tiktok', name, credentials: { code } }), 'invalid_input', 'connecting a UK business account', 'credentials');
    expect.ok(/\bUK\b|United Kingdom/i.test(message) && /messaging/i.test(message), `the error says TikTok does not offer business messaging there: ${message}`);
    await notConnected(h, expect, name);
  },
  'conversations.tiktok.ac4': async ({ h, expect }) => {
    const name = 'Acme personal TikTok';
    const code = fake(h, 'tiktok').signIn({ name, kind: 'personal' });
    const message = refused(expect, await call(rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'tiktok', name, credentials: { code } }), 'invalid_input', 'connecting a personal account', 'credentials');
    mentions(expect, message, ['business'], 'the error says only business accounts can be connected');
    await notConnected(h, expect, name);
  },
  'conversations.tiktok.ac5': async ({ h, expect }) => {
    const name = 'Sam TikTok';
    const code = fake(h, 'tiktok').signIn({ name, kind: 'business' });
    forbidden(expect, await call(rest(h, USER), V.ChannelAccountConnect, { channel: 'tiktok', name, credentials: { code } }), 'a User without manage settings connects TikTok');
    await notConnected(h, expect, name);
  },
} satisfies Bindings;
