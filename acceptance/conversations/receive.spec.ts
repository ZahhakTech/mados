// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import { fake } from '../_support/fakes.ts';
import {
  INBOUND_EVENT,
  SEND_TOOLS,
  TEXTED_TOOLS,
  USER,
  V,
  channelAccount,
  conversationsOf,
  entriesOf,
  eventsNaming,
  fresh,
  freshPhone,
  notificationsAbout,
  numberOf,
  sms,
  smsTo,
  textIn,
  texted,
  waitFor,
  without,
} from '../_support/messaging.ts';
import { charged, wallet } from '../_support/phone.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { ADMIN, BIRCH_ADMIN, C, OWNER, cast, done, entries, forbidden, rest, withRole } from '../_support/steps.ts';
import { STRANGER_TOOLS, person, stranger } from './people.ts';
import { chain, live, note, notEnrolled, trigger } from '../_support/workflows.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const uses: BindingFile['uses'] = {
  'conversations.receive.ac1': [...TEXTED_TOOLS, ...SEND_TOOLS, 'conversations.assign', 'notifications.list'],
  'conversations.receive.ac2': [...STRANGER_TOOLS, 'contacts.get'],
  'conversations.receive.ac3': [...TEXTED_TOOLS, 'conversations.get', 'notifications.list'],
  'conversations.receive.ac4': [...TEXTED_TOOLS, 'contacts.list'],
  'conversations.receive.ac5': [...TEXTED_TOOLS],
  'conversations.receive.ac6': [...TEXTED_TOOLS],
  'conversations.receive.ac8': [...TEXTED_TOOLS],
  'conversations.receive.ac9': [...TEXTED_TOOLS, 'notifications.list', 'workflows.create', 'workflows.publish', 'workflows.enrollments.list'],
  'conversations.receive.ac10': [...TEXTED_TOOLS, ...SEND_TOOLS, 'consent.list'],
  'conversations.receive.ac7': [...TEXTED_TOOLS, 'wallet.get'],
};

export default {
  'conversations.receive.ac2': async ({ h, expect }) => {
    const account = await channelAccount(h, expect, 'Acme main number');
    const phone = '+12025550111';
    const { contact, conversation } = await stranger(h, expect, phone);
    expect.equal(contact.phone, phone, 'a new Contact holds that phone');
    expect.equal(conversation.contactId, contact.id, 'and the conversation');
    const read = await done(expect, rest(h, OWNER), C.ContactGet, { id: contact.id }, 'reading the new Contact');
    expect.ok(/sms/i.test(read.source ?? ''), `its source is SMS: ${JSON.stringify(read.source)}`);
    const made = (await entries(h, contact.id))[0];
    expect.equal(made?.principalId, account.id, 'the Activity log names the Channel account that received it');
  },
  'conversations.receive.ac7': async ({ h, expect }) => {
    const a = await person(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    await withEmptyWallet(h, async () => {
      const before = await wallet(h, expect);
      const body = fresh('Texting an empty Wallet');
      await textIn(h, expect, { from: a.phone ?? '', body }, 'Ada sends an SMS');
      const { message } = await waitFor(h, expect, a.id, (m) => m.body === body, 'the text in her conversation');
      expect.equal(message.status, 'received', 'it is received and shown as usual');
      await charged(h, expect, before, 'its cost is charged to the Wallet afterwards');
    });
  },
  'conversations.receive.ac5': async ({ h, expect }) => {
    const a = await person(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const body = fresh('One text only');
    fake(h, 'sms').duplicateWebhooks(true);
    try {
      await textIn(h, expect, { from: a.phone ?? '', body }, 'Ada sends one SMS');
      const { conversation, message } = await waitFor(h, expect, a.id, (m) => m.body === body, 'the text');
      await pause(1_500);
      expect.equal((await entriesOf(h, expect, conversation.id)).filter((m) => m.body === body).length, 1, 'one message is stored');
      expect.equal(await eventsNaming(h, message.id, INBOUND_EVENT), 1, 'one inbound event is emitted');
    } finally {
      fake(h, 'sms').duplicateWebhooks(false);
    }
  },
  'conversations.receive.ac1': async ({ h, expect }) => {
    const a = await person(h, expect);
    const first = await sms(h, expect, a.id, fresh('Your order is ready'));
    await done(expect, rest(h, USER), V.Assign, { id: first.conversationId, assigneeId: h.world.user(USER).id }, 'Sam takes the conversation, so its Notifications are his');
    const notesBefore = await notificationsAbout(h, expect, USER, first.conversationId);
    const body = fresh('Thanks, on my way');
    await textIn(h, expect, { from: a.phone ?? '', body }, 'Ada texts back');
    const started = Date.now();
    const { conversation, message } = await waitFor(h, expect, a.id, (m) => m.direction === 'inbound' && m.body === body, 'the reply in her conversation', 2_000);
    expect.ok(Date.now() - started <= 2_000, 'it appears within 2 seconds');
    expect.equal(conversation.id, first.conversationId, "it appears in Ada's conversation");
    expect.equal(message.status, 'received', 'it is an inbound message');
    const now = await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading the conversation without opening it');
    expect.ok(now.unreadCount >= 1, 'it is marked unread');
    expect.ok((await notificationsAbout(h, expect, USER, conversation.id)) > notesBefore, 'a Notification goes to the User set to get it');
  },


  'conversations.receive.ac3': async ({ h, expect }) => {
    const a = await person(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    await withRole(h, USER, without('conversations', ['view']), async () => {
      const body = fresh('Is anyone there?');
      await textIn(h, expect, { from: a.phone ?? '', body }, 'Ada texts');
      const { conversation } = await waitFor(h, expect, a.id, (m) => m.body === body, 'the text, as the Owner sees it', 10_000, OWNER);
      forbidden(expect, await rest(h, USER).call(V.ConversationGet.name, { id: conversation.id }), "opening Ada's conversation without view in Conversations");
      expect.equal(await notificationsAbout(h, expect, USER, conversation.id), 0, 'they got no Notification for the message');
    });
  },

  'conversations.receive.ac4': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    const phone = freshPhone();
    const result = await fake(h, 'sms').receive({ from: phone, to: numberOf('Acme main number'), body: fresh('hello'), signature: 'wrong' });
    expect.ok(result.status >= 400, `the webhook is rejected (status ${result.status})`);
    await pause(1_000);
    const found = await done(expect, rest(h, OWNER), C.ContactList, { filter: { field: 'phone', op: 'is', value: phone } }, 'looking for a Contact');
    expect.equal(found.contacts.length, 0, 'no Contact, message or inbound event is created');
  },


  'conversations.receive.ac6': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    await channelAccount(h, expect, 'Birch main number');
    const a = await person(h, expect);
    const birchBefore = (await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ConversationList, {}, "listing Birch's inbox")).count;
    const result = await fake(h, 'sms').receive({ from: a.phone ?? '', to: numberOf('Acme main number'), body: fresh('hello'), signedBy: 'Birch' });
    expect.ok(result.status >= 400, `the webhook is rejected (status ${result.status})`);
    await pause(1_000);
    expect.equal((await conversationsOf(h, expect, a.id, ADMIN)).length, 0, 'nothing reaches Acme');
    expect.equal((await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ConversationList, {}, "listing Birch's inbox")).count, birchBefore, 'nothing reaches Birch');
  },

  'conversations.receive.ac8': async ({ h, expect }) => {
    const a = await cast(h, expect, 'Ada Lovelace');
    const first = await texted(h, expect, a, fresh('Last week'));
    const adaL = await cast(h, expect, 'Ada L.');
    const body = fresh('Me again');
    await textIn(h, expect, { from: a.phone ?? '', body }, 'an SMS from the shared number');
    const { conversation } = await waitFor(h, expect, a.id, (m) => m.body === body, 'the text in a conversation of Ada');
    expect.equal(conversation.id, first.conversation.id, "it joins Ada's conversation, the latest one with that number");
    const now = await done(expect, rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false }, 'reading the conversation');
    expect.ok(now.alsoMatchedContactIds.includes(adaL.id), 'the conversation notes that Ada L. shares the number');
  },

  'conversations.receive.ac9': async ({ h, expect }) => {
    const a = await person(h, expect);
    const account = await channelAccount(h, expect, 'Acme main number');
    const flow = await live(h, expect, `On a reply ${fresh('import')}`, chain([trigger('message.received', { channel: 'sms' })], [note('Ada replied')]), { who: ADMIN });
    const importer = h.importer('Acme').driver('internal');
    const mark = h.fakes.sms.sent.length;
    const start = Date.parse('2024-03-01T09:00:00.000Z');
    const written: { id: string; at: string }[] = [];
    for (let i = 0; i < 50; i++) {
      const at = new Date(start + i * 3_600_000).toISOString();
      const message = await done(
        expect,
        importer,
        V.InboundAdd,
        { channelAccountId: account.id, from: a.phone ?? '', body: `Past text ${i + 1}`, externalId: `import-${a.id}-${i}`, at },
        `the Import writing past SMS ${i + 1}`,
      );
      written.push({ id: message.id, at });
    }
    const conversations = await conversationsOf(h, expect, a.id);
    const shown = (await Promise.all(conversations.map((c) => entriesOf(h, expect, c.id)))).flat();
    for (const one of written) {
      const found = shown.find((m) => m.id === one.id);
      expect.ok(found, `past SMS ${one.id} appears in Ada's conversation`);
      expect.equal(found?.at, one.at, 'with its original date');
    }
    await pause(1_500);
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
    for (const c of conversations) expect.equal(await notificationsAbout(h, expect, USER, c.id), 0, 'no Notification goes out');
    await notEnrolled(h, expect, flow.id, a.id, 'no workflow starts');
  },

  'conversations.receive.ac10': async ({ h, expect }) => {
    const a = await person(h, expect);
    await sms(h, expect, a.id, fresh('Your appointment is at 3'));
    const mark = h.fakes.sms.sent.length;
    const { message } = await texted(h, expect, a, 'stop');
    expect.equal(message.body, 'stop', 'the reply shows in the conversation');
    const consent = JSON.stringify(await done(expect, rest(h, ADMIN), CS.ConsentList, { contactId: a.id }, "reading Ada's consent")).toLowerCase();
    expect.ok(consent.includes('withdrawn'), `the opt-out is recorded for Acme's Sending business: ${consent.slice(0, 300)}`);
    await pause(1_500);
    expect.ok(smsTo(h, mark, a.phone ?? '').length <= 1, 'at most one confirmation SMS goes back');
  },
} satisfies Bindings;
