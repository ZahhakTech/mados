// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { RECONNECT_TOOLS, castAccount, eventsAbout, reconnect, unique, writeIn, type NetworkKey } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, entriesOf, send, waitMessage } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, done, rest, ident } from '../_support/steps.ts';
import { quiet } from '../workflows/helpers-triggers.ts';
import { BIRCH_TG, FB, IG, TG, TT, WA, WRITE_TOOLS, birchAccount, networkIn, person } from './helpers.ts';

async function holds(h: Harness, expect: Expect, accountId: string, body: string, who = USER, subAccount = 'Acme'): Promise<boolean> {
  const list = await done(expect, rest(h, who, subAccount), V.ConversationList, { filter: { channelAccountId: accountId }, limit: 100 }, 'listing the account\'s conversations');
  for (const c of list.conversations) if ((await entriesOf(h, expect, c.id, who, subAccount)).some((m) => m.body === body)) return true;
  return false;
}

async function turnedAway(h: Harness, expect: Expect, key: NetworkKey, account: string, extra: { signature?: 'wrong' | 'stale'; signedBy?: string }, what: string): Promise<void> {
  const cast = await castAccount(h, expect, account);
  const body = unique(`a webhook that is ${what}`);
  const result = await fake(h, key).receive({ account, from: person(key), body, ...extra });
  expect.ok(result.status >= 400 && result.status < 500, `${what}: it is rejected (status ${result.status})`);
  await quiet(1_500);
  expect.ok(!(await holds(h, expect, cast.id, body)), `${what}: no message is made`);
  expect.equal(await eventsAbout(h, result.externalId), 0, `${what}: no inbound event is emitted`);
}

export const uses: BindingFile['uses'] = {
  'channels.webhooks.ac1': [...WRITE_TOOLS],
  'channels.webhooks.ac2': [...WRITE_TOOLS],
  'channels.webhooks.ac3': [...WRITE_TOOLS],
  'channels.webhooks.ac4': [...WRITE_TOOLS],
  'channels.webhooks.ac5': [...WRITE_TOOLS],
  'channels.webhooks.ac6': [...WRITE_TOOLS],
  'channels.webhooks.ac7': [...WRITE_TOOLS],
  'channels.webhooks.ac8': [...WRITE_TOOLS, 'conversations.send', 'conversations.messages.get'],
  'channels.webhooks.ac9': [...WRITE_TOOLS, 'conversations.events.receive'],
  'channels.webhooks.ac10': [...WRITE_TOOLS, ...RECONNECT_TOOLS],
};

export default {
  'channels.webhooks.ac1': async ({ h, expect }) => {
    await castAccount(h, expect, IG);
    const started = Date.now();
    const wrote = await writeIn(h, expect, 'instagram', { account: IG, from: person('instagram'), body: unique('is the blue one in stock') });
    const took = Date.now() - started;
    await quiet(1_000);
    expect.equal(await eventsAbout(h, wrote.message.id), 1, 'one inbound event is emitted');
    expect.ok(took <= 2_000, `it shows in the inbox within 2 seconds (took ${took} ms)`);
  },

  'channels.webhooks.ac2': async ({ h, expect }) => turnedAway(h, expect, 'whatsapp', WA, { signature: 'wrong' }, 'a WhatsApp webhook with a wrong signature'),
  'channels.webhooks.ac3': async ({ h, expect }) => turnedAway(h, expect, 'telegram', TG, { signature: 'wrong' }, 'an update with a wrong secret token'),
  'channels.webhooks.ac4': async ({ h, expect }) => turnedAway(h, expect, 'tiktok', TT, { signature: 'wrong' }, 'a TikTok webhook with a wrong signature'),
  'channels.webhooks.ac5': async ({ h, expect }) => turnedAway(h, expect, 'tiktok', TT, { signature: 'stale' }, 'a TikTok webhook signed 10 minutes ago'),

  'channels.webhooks.ac6': async ({ h, expect }) => {
    const birch = await birchAccount(h, expect, BIRCH_TG);
    await turnedAway(h, expect, 'telegram', TG, { signedBy: BIRCH_TG }, "an update naming Acme Telegram bot signed with Birch Telegram bot's secret");
    const list = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ConversationList, { filter: { channelAccountId: birch.id }, limit: 100 }, "listing Birch's bot conversations");
    expect.ok(!list.conversations.some((c) => (c.lastMessage?.body ?? '').includes('signed with Birch')), 'nothing reaches Birch');
  },

  'channels.webhooks.ac7': async ({ h, expect }) => {
    const from = person('facebook');
    const body = unique('do you deliver on Sunday');
    const wrote = await writeIn(h, expect, 'facebook', { account: FB, from, body, times: 3 });
    if (h.engine) await h.engine.advance(60_000);
    const replayed = await fake(h, 'facebook').replay(wrote.externalId);
    expect.ok(replayed.status < 500, `the replay is answered (status ${replayed.status})`);
    await quiet(1_500);
    const stored = (await entriesOf(h, expect, wrote.conversation.id)).filter((m) => m.body === body);
    expect.equal(stored.length, 1, 'one message is stored');
    expect.equal(await eventsAbout(h, wrote.message.id), 1, 'one inbound event is emitted');
  },

  'channels.webhooks.ac8': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'whatsapp', WA);
    const before = fake(h, 'whatsapp').sent.length;
    const message = await send(h, expect, { conversationId: wrote.conversation.id, body: unique('Your parcel is on its way') }, 'replying on WhatsApp');
    const taken = fake(h, 'whatsapp').sent.slice(before).find((s) => s.to === wrote.from);
    if (!taken) throw new Error('the fake WhatsApp provider took no reply');
    await fake(h, 'whatsapp').report(taken.id, 'read');
    await waitMessage(h, expect, message.id, (m) => m.status === 'read', 'the reply to show as read');
    const late = await fake(h, 'whatsapp').report(taken.id, 'delivered');
    expect.ok(late.status < 500, `the late report is answered (status ${late.status})`);
    await quiet(1_500);
    const now = await done(expect, rest(h, USER), V.MessageGet, { id: message.id }, 'reading the reply');
    expect.equal(now.status, 'read', 'the reply still shows as read');
  },

  'channels.webhooks.ac9': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    const body = unique('a message posted by staff');
    const outcome = await rest(h, ADMIN).call('conversations.events.receive', {
      provider: 'meta',
      connection: account.address ?? '+12025550102',
      signature: 'sha256=0',
      payload: JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: account.address, changes: [{ field: 'messages', value: { messages: [{ id: `wamid_${Date.now()}`, from: ident(h, '+12025550143'), type: 'text', text: { body } }] } }] }] }),
    });
    expect.ok(!outcome.ok && ['forbidden', 'unauthenticated', 'invalid_input'].includes(outcome.error.code), `refused (${outcome.ok ? 'it was accepted' : outcome.error.code})`);
    await quiet(1_000);
    expect.ok(!(await holds(h, expect, account.id, body)), 'no message is made');
  },

  'channels.webhooks.ac10': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, TG);
    try {
      await done(expect, rest(h, OWNER), V.ChannelAccountDisconnect, { id: bot.id }, 'disconnecting Acme Telegram bot');
      const body = unique('a late update for a disconnected bot');
      await fake(h, 'telegram').receive({ account: TG, from: person('telegram'), body });
      await quiet(1_500);
      expect.ok(!(await holds(h, expect, bot.id, body)), "nothing is added to Acme's inbox");
      const all = await done(expect, rest(h, USER), V.ConversationList, { limit: 100 }, 'listing the inbox');
      expect.ok(!all.conversations.some((c) => c.lastMessage?.body === body), 'no conversation anywhere in Acme holds it');
    } finally {
      await reconnect(h, expect, TG);
    }
  },
} satisfies Bindings;
