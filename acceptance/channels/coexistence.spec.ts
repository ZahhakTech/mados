// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ago, reconnect, unique, RECONNECT_TOOLS } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, entriesOf, notificationsAbout, without } from '../_support/messaging.ts';
import { ADMIN, ada, call, done, forbidden, mentions, poll, refused, rest, withRole, ident } from '../_support/steps.ts';
import { quiet } from '../workflows/helpers-triggers.ts';
import { BUSINESS_APP_TOOLS, WA, WRITE_TOOLS, accountPage, businessAppNumber, credentials, mark, networkIn } from './helpers.ts';

const TOOLS = [...WRITE_TOOLS, ...BUSINESS_APP_TOOLS, 'contacts.create'];

async function noWhatsApp(h: Harness, expect: Expect): Promise<void> {
  const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'whatsapp' }, 'listing WhatsApp numbers');
  for (const a of list.channelAccounts.filter((x) => x.name === WA && x.status !== 'disconnected')) {
    await done(expect, rest(h, ADMIN), V.ChannelAccountDisconnect, { id: a.id }, 'disconnecting Acme WhatsApp');
  }
}

async function adaWrites(h: Harness, expect: Expect, hours = 1) {
  await businessAppNumber(h, expect);
  await ada(h, expect);
  return networkIn(h, expect, 'whatsapp', WA, { from: ident(h, '+12025550143'), name: 'Ada Lovelace', body: unique('Is the shop open today?'), at: ago(hours) });
}

async function answered(h: Harness, expect: Expect, conversationId: string, body: string) {
  return poll(async () => (await entriesOf(h, expect, conversationId)).find((m) => m.body === body) ?? null, 'the answer from the business app in the conversation', 10_000);
}

export const uses: BindingFile['uses'] = {
  'channels.whatsapp.coexistence.ac1': [...TOOLS],
  'channels.whatsapp.coexistence.ac2': [...TOOLS, 'notifications.list'],
  'channels.whatsapp.coexistence.ac3': [...TOOLS, 'conversations.send'],
  'channels.whatsapp.coexistence.ac4': [...TOOLS],
  'channels.whatsapp.coexistence.ac5': [...TOOLS, ...RECONNECT_TOOLS],
  'channels.whatsapp.coexistence.ac6': [...TOOLS, ...RECONNECT_TOOLS],
};

export default {
  'channels.whatsapp.coexistence.ac1': async ({ h, expect }) => {
    await noWhatsApp(h, expect);
    const out = await done(expect, rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'whatsapp', name: WA, credentials: credentials(h, WA, { businessApp: true }) }, 'connecting Acme WhatsApp keeping the business app');
    const account = out.connected.find((a) => a.name === WA);
    expect.ok(account !== undefined && account.address === '+12025550102', 'it connects as Acme WhatsApp on +12025550102');
    if (!account) return;
    expect.ok((await accountPage(h, expect, account.id)).businessApp, 'its page shows the business app is still in use');
    const wrote = await networkIn(h, expect, 'whatsapp', WA);
    expect.equal(wrote.account.id, account.id, 'a message to the number reaches the inbox');
  },

  'channels.whatsapp.coexistence.ac2': async ({ h, expect }) => {
    const wrote = await adaWrites(h, expect);
    await quiet(1_000);
    const notesBefore = await notificationsAbout(h, expect, USER, wrote.conversation.id);
    const before = mark(h, 'whatsapp');
    const body = unique('Yes, until six tonight');
    const echoed = await fake(h, 'whatsapp').echo({ account: WA, to: ident(h, '+12025550143'), body });
    expect.ok(echoed.status >= 200 && echoed.status < 300, `the API accepted the echo (status ${echoed.status})`);
    const message = await answered(h, expect, wrote.conversation.id, body);
    expect.equal([message.direction, message.author?.kind ?? null], ['outbound', 'business-app'], "the answer shows in Ada's conversation as sent from the business app");
    expect.equal(mark(h, 'whatsapp'), before, 'nothing is sent from here');
    await quiet(1_000);
    expect.equal(await notificationsAbout(h, expect, USER, wrote.conversation.id), notesBefore, 'no Notification goes out');
  },

  'channels.whatsapp.coexistence.ac3': async ({ h, expect }) => {
    const wrote = await adaWrites(h, expect, 48);
    const body = unique('We have your size now');
    await fake(h, 'whatsapp').echo({ account: WA, to: ident(h, '+12025550143'), body, at: ago(1) });
    await answered(h, expect, wrote.conversation.id, body);
    const before = mark(h, 'whatsapp');
    const outcome = await call(rest(h, USER), V.Send, { conversationId: wrote.conversation.id, body: unique('Following up on that') });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a free-form message two days after Ada last wrote', 'channelAccountId'), ['24'], 'the error says the 24-hour window has closed');
    expect.equal(mark(h, 'whatsapp'), before, 'nothing is sent');
  },

  'channels.whatsapp.coexistence.ac4': async ({ h, expect }) => {
    const wrote = await adaWrites(h, expect);
    const body = unique('See you soon');
    await fake(h, 'whatsapp').echo({ account: WA, to: ident(h, '+12025550143'), body, times: 2 });
    await answered(h, expect, wrote.conversation.id, body);
    await quiet(1_500);
    expect.equal((await entriesOf(h, expect, wrote.conversation.id)).filter((m) => m.body === body).length, 1, 'the answer shows once');
  },

  'channels.whatsapp.coexistence.ac5': async ({ h, expect }) => {
    await noWhatsApp(h, expect);
    try {
      await withRole(h, USER, without('conversations', []), async () => {
        forbidden(expect, await call(rest(h, USER), V.ChannelAccountConnect, { channel: 'whatsapp', name: WA, credentials: credentials(h, WA, { businessApp: true }) }), 'connecting without manage settings in Conversations');
      });
      const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'whatsapp' }, 'listing WhatsApp numbers');
      expect.ok(!list.channelAccounts.some((a) => a.name === WA && a.status !== 'disconnected'), 'nothing is connected');
    } finally {
      await reconnect(h, expect, WA);
    }
  },

  'channels.whatsapp.coexistence.ac6': async ({ h, expect }) => {
    await noWhatsApp(h, expect);
    try {
      const creds = credentials(h, WA, { businessApp: true });
      fake(h, 'whatsapp').failNext({ code: 'signup_refused', message: 'This number is not eligible to keep the business app.' });
      const outcome = await call(rest(h, ADMIN), V.ChannelAccountConnect, { channel: 'whatsapp', name: WA, credentials: creds });
      mentions(expect, refused(expect, outcome, 'invalid_input', 'connecting after the network refused the sign-up', 'credentials'), ['not eligible'], 'the error gives the network\'s reason');
      const list = await done(expect, rest(h, ADMIN), V.ChannelAccountList, { channel: 'whatsapp' }, 'listing WhatsApp numbers');
      expect.ok(!list.channelAccounts.some((a) => a.name === WA && a.status !== 'disconnected'), 'nothing is connected');
    } finally {
      await reconnect(h, expect, WA);
    }
  },
} satisfies Bindings;
