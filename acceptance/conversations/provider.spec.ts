// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { SEND_TOOLS, TEXTED_TOOLS, USER, V, channelAccount, fresh, freshPhone, texted, waitFor, waitMessage } from '../_support/messaging.ts';
import { developerApp, hookUrl, install, platformFake, scopedKey } from '../_support/platform.ts';
import { ADMIN, BIRCH_ADMIN, C, call, done, forbidden, mentions, poll, refused, rest } from '../_support/steps.ts';
import { person } from './people.ts';

const APP_TOOLS = ['keys.create', 'channel-providers.register', 'contacts.create', 'conversations.list', 'conversations.messages.list', 'conversations.messages.get'];

export const uses: BindingFile['uses'] = {
  'conversations.channel.provider.ac1': APP_TOOLS,
  'conversations.channel.provider.ac2': [...APP_TOOLS, ...SEND_TOOLS],
  'conversations.channel.provider.ac3': [...APP_TOOLS, ...TEXTED_TOOLS, 'developer-apps.create', 'apps.install'],
  'conversations.channel.provider.ac4': APP_TOOLS,
  'conversations.channel.provider.ac5': [...APP_TOOLS, ...SEND_TOOLS],
  'conversations.channel.provider.ac6': [...APP_TOOLS, ...TEXTED_TOOLS, ...SEND_TOOLS],
};

async function appChannel(h: Harness, expect: Expect) {
  const key = await scopedKey(h, expect, { contacts: ['view'], conversations: ['view', 'edit', 'manage-settings'] });
  const hook = fresh('app-channel').replace(/\W+/g, '-');
  const registered = await done(expect, key.driver, V.ChannelProviderRegister, { name: fresh('Acme pager'), webhookUrl: hookUrl(h, hook) }, 'the App registering its Channel');
  return { key, hook, registered, d: key.driver };
}

async function wrote(h: Harness, expect: Expect, channel: Awaited<ReturnType<typeof appChannel>>, body = fresh('Is my order ready?')) {
  const ada = await person(h, expect);
  await done(
    expect,
    channel.d,
    V.InboundAdd,
    { channelAccountId: channel.registered.channelAccount.id, from: ada.phone ?? '', body, externalId: fresh('app-msg') },
    "the App reporting an inbound message from Ada's phone",
  );
  return { ada, ...(await waitFor(h, expect, ada.id, (m) => m.body === body, "the message in Ada's conversation")) };
}

export default {
  'conversations.channel.provider.ac1': async ({ h, expect }) => {
    const channel = await appChannel(h, expect);
    const { message } = await wrote(h, expect, channel);
    expect.equal([message.direction, message.channel, message.channelAccountId], ['inbound', channel.registered.channel, channel.registered.channelAccount.id], 'it shows under that Channel, like any other');
  },

  'conversations.channel.provider.ac2': async ({ h, expect }) => {
    const channel = await appChannel(h, expect);
    const { conversation } = await wrote(h, expect, channel);
    const body = fresh('It ships today');
    const reply = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body }, 'Sam replies to Ada');
    const hooks = platformFake(h, 'hooks');
    const got = await poll(async () => {
      const all = hooks.received(channel.hook);
      return all.length ? all : null;
    }, "the App's server receiving the reply");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const received = hooks.received(channel.hook);
    expect.equal(received.length, 1, "the App's server receives one webhook");
    const first = got[0];
    if (!first) throw new Error('no webhook');
    expect.ok(first.body.includes(body), 'with the reply');
    expect.ok(hooks.verify(first, channel.registered.signingSecret), 'signed with the Channel’s signing secret');
    await done(expect, channel.d, V.StatusReport, { messageId: reply.id, status: 'delivered' }, 'the App reporting the reply delivered');
    await waitMessage(h, expect, reply.id, (m) => m.status === 'delivered', 'the reply to show delivered');
  },

  'conversations.channel.provider.ac3': async ({ h, expect }) => {
    const account = await channelAccount(h, expect, 'Acme main number');
    const dev = await developerApp(h, expect, 'pager', ['contacts.view', 'conversations.view', 'conversations.edit', 'conversations.manage-settings']);
    const { driver } = await install(h, expect, rest(h, ADMIN), dev.developerApp.id, { scopes: ['contacts.view', 'conversations.view'] });
    const ada = await person(h, expect);
    const body = fresh('Hello from nowhere');
    const outcome = await call(driver, V.InboundAdd, { channelAccountId: account.id, from: ada.phone ?? '', body, externalId: fresh('app-msg') });
    forbidden(expect, outcome, 'the App reporting an inbound message without the Channel provider scope');
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['conversations'], 'the refusal names the missing scope');
    const list = await done(expect, rest(h, USER), V.ConversationList, { filter: { contactId: ada.id } }, "listing Ada's conversations");
    expect.equal(list.conversations.length, 0, 'nothing is written');
  },

  'conversations.channel.provider.ac4': async ({ h, expect }) => {
    const channel = await appChannel(h, expect);
    const before = (await done(expect, rest(h, USER), V.ConversationList, {}, 'listing the inbox')).count;
    const outcome = await call(channel.d, V.InboundAdd, { channelAccountId: channel.registered.channelAccount.id, from: '', body: fresh('No sender'), externalId: fresh('app-msg') });
    refused(expect, outcome, 'invalid_input', 'an inbound message with no sender', 'from');
    expect.equal((await done(expect, rest(h, USER), V.ConversationList, {}, 'listing the inbox')).count, before, 'nothing is written');
  },

  'conversations.channel.provider.ac5': async ({ h, expect }) => {
    const channel = await appChannel(h, expect);
    await channelAccount(h, expect, 'Birch main number');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const zed = await done(expect, birch, C.ContactCreate, { firstName: 'Zed', phone: freshPhone() }, 'a Contact in Birch');
    const theirs = await done(expect, birch, V.Send, { contactId: zed.id, channel: 'sms', body: fresh('Hello from Birch') }, 'a message in Birch');
    const before = await done(expect, birch, V.MessageGet, { id: theirs.id }, 'reading the Birch message');
    refused(expect, await call(channel.d, V.StatusReport, { messageId: theirs.id, status: 'delivered' }), 'not_found', "the App reporting a state for Birch's message");
    const after = await done(expect, birch, V.MessageGet, { id: theirs.id }, 'reading the Birch message again');
    expect.equal(after.statusHistory.some((s) => s.status === 'delivered'), before.statusHistory.some((s) => s.status === 'delivered'), 'nothing changes');
  },

  'conversations.channel.provider.ac6': async ({ h, expect }) => {
    const channel = await appChannel(h, expect);
    const { ada, conversation } = await wrote(h, expect, channel);
    await texted(h, expect, ada, 'STOP');
    const message = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body: fresh('Our spring offer'), purpose: 'marketing' }, 'Sam sends Ada a marketing message on the App’s Channel');
    expect.equal(message.status, 'blocked', 'the consent check blocks it');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect.equal(platformFake(h, 'hooks').received(channel.hook).length, 0, 'before the App receives anything');
  },
} satisfies Bindings;
