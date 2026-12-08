// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { RECONNECT_TOOLS, ago, castAccount, credentials, reconnect, unique } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, send, waitMessage, without } from '../_support/messaging.ts';
import { BIRCH_ADMIN, bob, call, forbidden, rest, withRole, ident } from '../_support/steps.ts';
import { quiet } from '../workflows/helpers-triggers.ts';
import { BIRCH_FB, BIRCH_TG, BIRCH_WA, FB, IG, TG, WA, WRITE_TOOLS, accountPage, mark, messageNow, networkIn, person, recover, sentTo, writeInBirch } from './helpers.ts';

const TOOLS = [...WRITE_TOOLS, 'conversations.send', 'conversations.messages.get'];

export const uses: BindingFile['uses'] = {
  'channels.containment.ac1': [...TOOLS],
  'channels.containment.ac2': [...TOOLS],
  'channels.containment.ac3': [...TOOLS, 'channel-accounts.get'],
  'channels.containment.ac4': [...TOOLS, ...RECONNECT_TOOLS, 'channel-accounts.get'],
  'channels.containment.ac5': [...TOOLS, 'contacts.create'],
  'channels.containment.ac6': [...TOOLS, ...RECONNECT_TOOLS, 'channel-accounts.get'],
};

export default {
  'channels.containment.ac1': async ({ h, expect }) => {
    const who = person('telegram');
    const acme = await networkIn(h, expect, 'telegram', TG, { from: who, body: unique('/start') });
    const birch = await writeInBirch(h, expect, 'telegram', { account: BIRCH_TG, from: who, body: unique('/start') });
    fake(h, 'telegram').block(who, TG);
    const before = mark(h, 'telegram');
    const ours = await send(h, expect, { conversationId: acme.conversation.id, body: unique('Acme here') }, 'Acme replies');
    const theirs = await send(h, expect, { conversationId: birch.conversation.id, body: unique('Birch here') }, 'Birch replies', rest(h, BIRCH_ADMIN, 'Birch'));
    const failed = await waitMessage(h, expect, ours.id, (m) => m.status === 'failed', "Acme's reply to fail");
    expect.ok(/block/i.test(failed.statusDetail ?? ''), `Acme's reply fails with the network's reason, got ${failed.statusDetail ?? ''}`);
    expect.equal(sentTo(h, 'telegram', before, who).filter((s) => s.body === theirs.body).map((s) => s.account), [BIRCH_TG], "Birch's reply goes");
    await recover(h);
    expect.equal(fake(h, 'telegram').refused.filter((r) => r.to === who).length, 1, "Acme's reply is not tried again");
  },

  'channels.containment.ac2': async ({ h, expect }) => {
    const acme = await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) });
    const birchFrom = person('whatsapp');
    const birch = await writeInBirch(h, expect, 'whatsapp', { account: BIRCH_WA, from: birchFrom, body: unique('hello Birch'), at: ago(1) });
    fake(h, 'whatsapp').throttle(WA, 1);
    const before = mark(h, 'whatsapp');
    const [ours, theirs] = await Promise.all([
      send(h, expect, { conversationId: acme.conversation.id, body: unique('Acme answers') }, 'Acme replies'),
      send(h, expect, { conversationId: birch.conversation.id, body: unique('Birch answers') }, 'Birch replies', rest(h, BIRCH_ADMIN, 'Birch')),
    ]);
    expect.equal(sentTo(h, 'whatsapp', before, birchFrom).filter((s) => s.body === theirs.body).length, 1, "Birch's reply goes at once");
    expect.equal(sentTo(h, 'whatsapp', before, acme.from).filter((s) => s.body === ours.body).length, 0, "Acme's reply waits");
    await recover(h);
    expect.equal(sentTo(h, 'whatsapp', before, acme.from).filter((s) => s.body === ours.body).length, 1, "Acme's reply goes once when the limit lifts");
  },

  'channels.containment.ac3': async ({ h, expect }) => {
    const onWhatsApp = await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) });
    const onTelegram = await networkIn(h, expect, 'telegram', TG, { body: unique('/start') });
    fake(h, 'whatsapp').throttle(WA, 1);
    await send(h, expect, { conversationId: onWhatsApp.conversation.id, body: unique('Waiting for the limit') }, 'a WhatsApp reply that meets the limit');
    const before = mark(h, 'telegram');
    const reply = await send(h, expect, { conversationId: onTelegram.conversation.id, body: unique('Telegram is not held up') }, 'replying on Telegram');
    expect.equal(sentTo(h, 'telegram', before, onTelegram.from).filter((s) => s.body === reply.body).length, 1, 'the Telegram reply goes at once');
    const page = await accountPage(h, expect, onWhatsApp.account.id);
    expect.ok(page.waiting !== null && /limit/i.test(page.waiting.reason), `Acme WhatsApp's page says it is waiting for the network's limit, got ${JSON.stringify(page.waiting)}`);
    await recover(h);
  },

  'channels.containment.ac4': async ({ h, expect }) => {
    const fan = person('facebook');
    const birch = await writeInBirch(h, expect, 'facebook', { account: BIRCH_FB, from: fan, body: unique('hello Birch page') });
    const instagram = await networkIn(h, expect, 'instagram', IG);
    const page = await castAccount(h, expect, FB);
    try {
      await fake(h, 'facebook').revoke(FB, 'The page admin removed the app.');
      const fbBefore = mark(h, 'facebook');
      const igBefore = mark(h, 'instagram');
      const theirs = await send(h, expect, { conversationId: birch.conversation.id, body: unique('Birch page answers') }, 'Birch replies on its page', rest(h, BIRCH_ADMIN, 'Birch'));
      const ours = await send(h, expect, { conversationId: instagram.conversation.id, body: unique('Acme Instagram answers') }, 'Acme replies on Instagram');
      expect.equal(sentTo(h, 'facebook', fbBefore, fan).filter((s) => s.body === theirs.body).length, 1, "Birch's reply goes");
      expect.equal(sentTo(h, 'instagram', igBefore, instagram.from).filter((s) => s.body === ours.body).length, 1, "Acme's Instagram reply goes");
      expect.equal((await accountPage(h, expect, page.id)).status, 'revoked', 'Acme Facebook page shows as revoked');
      expect.equal((await accountPage(h, expect, instagram.account.id)).status, 'healthy', 'Acme Instagram stays healthy');
      expect.equal((await accountPage(h, expect, birch.account.id, BIRCH_ADMIN, 'Birch')).status, 'healthy', "Birch's page stays healthy");
    } finally {
      await reconnect(h, expect, FB);
    }
  },

  'channels.containment.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const phone = b.phone ?? ident(h, '+12025550199');
    const toBob = await networkIn(h, expect, 'whatsapp', WA, { from: phone, name: 'Bob', body: unique('hi from Bob'), at: ago(1) });
    const others = [await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) }), await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) })];
    fake(h, 'whatsapp').noAccount(phone);
    const refusedMessage = await send(h, expect, { conversationId: toBob.conversation.id, body: unique('Hello Bob') }, 'replying to Bob');
    await waitMessage(h, expect, refusedMessage.id, (m) => m.status === 'failed', "Bob's message to fail");
    const before = mark(h, 'whatsapp');
    for (const o of others) {
      const body = unique('Your appointment is tomorrow');
      await send(h, expect, { conversationId: o.conversation.id, body }, 'sending to another person right after');
      expect.equal(sentTo(h, 'whatsapp', before, o.from).filter((s) => s.body === body).length, 1, 'the message goes');
    }
    await recover(h);
    expect.equal(fake(h, 'whatsapp').refused.filter((r) => r.to === phone).length, 1, "Bob's message is not tried again");
    expect.equal((await messageNow(h, expect, refusedMessage.id)).status, 'failed', "Bob's message stays failed");
  },

  'channels.containment.ac6': async ({ h, expect }) => {
    const fan = person('facebook');
    const birch = await writeInBirch(h, expect, 'facebook', { account: BIRCH_FB, from: fan, body: unique('hello again Birch page') });
    const page = await castAccount(h, expect, FB);
    try {
      await fake(h, 'facebook').revoke(FB, 'The page admin removed the app.');
      await withRole(h, USER, without('conversations', []), async () => {
        forbidden(expect, await call(rest(h, USER), V.ChannelAccountConnect, { channel: 'facebook', name: FB, credentials: credentials(h, FB) }), 'reconnecting without manage settings in Conversations');
      });
      expect.equal((await accountPage(h, expect, page.id)).status, 'revoked', 'it stays revoked');
      const before = mark(h, 'facebook');
      const theirs = await send(h, expect, { conversationId: birch.conversation.id, body: unique('Birch page still answers') }, 'Birch replies on its page', rest(h, BIRCH_ADMIN, 'Birch'));
      await quiet(500);
      expect.equal(sentTo(h, 'facebook', before, fan).filter((s) => s.body === theirs.body).length, 1, "Birch Facebook page keeps sending");
    } finally {
      await reconnect(h, expect, FB);
    }
  },
} satisfies Bindings;

