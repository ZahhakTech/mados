// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, PNG, TEMPLATE_TOOLS, ago, attention, castAccount, consented, entries, template, unique, writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, send, waitMessage, without } from '../_support/messaging.ts';
import { BIRCH_ADMIN, ada, bob, call, cast, done, entries as logEntries, forbidden, mentions, poll, refused, rest, userId, withRole, ident } from '../_support/steps.ts';

const WA = 'Acme WhatsApp';

const latest = new WeakMap<Harness, Map<string, string>>();

async function adaWrote(h: Harness, expect: Expect, hours: number, who: 'ada' | 'bob' = 'ada') {
  const added = who === 'ada' ? await ada(h, expect) : await bob(h, expect);
  const phone = added.phone;
  if (!phone) throw new Error('the cast Contact has no phone');
  const seen = latest.get(h) ?? new Map<string, string>();
  latest.set(h, seen);
  const expected = seen.get(phone) ?? added.id;
  const found = await writeIn(h, expect, 'whatsapp', { account: WA, from: phone, body: unique('hello on WhatsApp'), at: ago(hours) });
  expect.equal(found.message.contactId, expected, 'the message joins the Contact with the latest conversation with that phone');
  seen.set(phone, found.message.contactId);
  return { contact: { ...added, id: found.message.contactId }, ...found };
}

const BASE = [...CHANNEL_TOOLS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'conversations.whatsapp.ac1': [...BASE, 'conversations.attachments.upload', 'conversations.messages.get'],
  'conversations.whatsapp.ac2': BASE,
  'conversations.whatsapp.ac3': BASE,
  'conversations.whatsapp.ac4': [...BASE, ...TEMPLATE_TOOLS, 'consent.record', 'conversations.messages.get'],
  'conversations.whatsapp.ac5': [...BASE, 'needs-attention.list'],
  'conversations.whatsapp.ac6': BASE,
  'conversations.whatsapp.ac7': [...BASE],
};

export default {
  'conversations.whatsapp.ac1': async ({ h, expect }) => {
    const { contact, conversation } = await adaWrote(h, expect, 1);
    const before = fake(h, 'whatsapp').sent.length;
    const text = await send(h, expect, { conversationId: conversation.id, body: unique('Your order ships today') }, 'replying with text');
    const image = await done(expect, rest(h, USER), V.Upload, { conversationId: conversation.id, fileName: 'order.png', contentType: 'image/png', contentBase64: PNG, channel: 'whatsapp' }, 'uploading an image');
    const picture = await send(h, expect, { conversationId: conversation.id, attachmentIds: [image.id] }, 'replying with the image');
    const sent = fake(h, 'whatsapp').sent.slice(before);
    expect.equal(sent.map((s) => [s.to, s.body, s.media?.length ?? 0]), [[contact.phone, text.body, 0], [contact.phone, picture.body, 1]], 'the fake WhatsApp provider receives both');
    for (const [message, captured] of [[text, sent[0]], [picture, sent[1]]] as const) {
      expect.ok(message.status === 'sent' || message.status === 'queued', 'it shows as sent');
      if (!captured) throw new Error('nothing captured');
      await fake(h, 'whatsapp').report(captured.id, 'read');
      await waitMessage(h, expect, message.id, (m) => m.status === 'read', 'the message to show as read');
    }
  },
  'conversations.whatsapp.ac2': async ({ h, expect }) => {
    const { conversation } = await adaWrote(h, expect, 48);
    const before = fake(h, 'whatsapp').sent.length;
    const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Are you still interested?' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a free-form message after 24 hours', 'channelAccountId'), ['24', 'template'], 'the error says the 24-hour window has closed and offers approved templates');
    expect.equal(fake(h, 'whatsapp').sent.length, before, 'nothing is sent');
  },
  'conversations.whatsapp.ac3': async ({ h, expect }) => {
    const { conversation } = await adaWrote(h, expect, 1);
    const before = fake(h, 'whatsapp').sent.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Hi Ada' }), 'replying without send in Conversations');
    });
    expect.equal(fake(h, 'whatsapp').sent.length, before, 'nothing is sent');
  },
  'conversations.whatsapp.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    if (!b.phone) throw new Error('Bob has no phone');
    const account = await castAccount(h, expect, WA);
    const update = await template(h, expect, 'order_update', 'utility');
    await consented(h, expect, b.id, b.phone, update.purpose);
    fake(h, 'whatsapp').noAccount(b.phone);
    const refusedBefore = fake(h, 'whatsapp').refused.filter((r) => r.to === b.phone).length;
    const message = await send(h, expect, { contactId: b.id, channel: 'whatsapp', channelAccountId: account.id, templateId: update.id, variables: { '1': 'Bob' } }, 'sending Bob a template');
    const failed = await waitMessage(h, expect, message.id, (m) => m.status === 'failed', 'the message to show as failed');
    expect.ok(/whatsapp account/i.test(failed.statusDetail ?? ''), `it shows the provider's reason: ${failed.statusDetail ?? ''}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect.equal(fake(h, 'whatsapp').refused.filter((r) => r.to === b.phone).length, refusedBefore + 1, 'it is not retried');
    expect.equal((await done(expect, rest(h, USER), V.MessageGet, { id: message.id }, 'reading it again')).status, 'failed', 'it stays failed');
  },
  'conversations.whatsapp.ac5': async ({ h, expect }) => {
    await castAccount(h, expect, WA);
    try {
      await fake(h, 'whatsapp').quality(WA, 'low', 250);
      const shown = await poll(async () => {
        const account = (await done(expect, rest(h, 'Acme Admin'), V.ChannelAccountList, { channel: 'whatsapp' }, 'opening the account')).channelAccounts.find((a) => a.name === WA);
        return account?.quality?.rating === 'low' ? account : null;
      }, 'the new rating to show');
      expect.equal(shown.quality?.messagingLimit, 250, 'the new messaging limit shows');
      await attention(h, expect, [WA, 'quality'], 'Needs attention explains the drop');
    } finally {
      await fake(h, 'whatsapp').quality(WA, 'high', 1000);
    }
  },
  'conversations.whatsapp.ac6': async ({ h, expect }) => {
    const { conversation } = await adaWrote(h, expect, 1);
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const before = fake(h, 'whatsapp').sent.length;
    const reply = await done(expect, assistant.driver('mcp'), V.Send, { conversationId: conversation.id, body: unique('Thanks Ada, noted') }, 'the assistant replies');
    expect.equal(fake(h, 'whatsapp').sent.length, before + 1, 'the reply goes');
    expect.ok((await entries(h, expect, conversation.id)).some((m) => m.id === reply.id), 'it shows in the conversation');
    const first = (await logEntries(h, reply.id))[0];
    expect.equal([first?.principalKind, first?.principalId, first?.onBehalfOf], ['connected-assistant', assistant.grant.id, userId(h, USER)], 'the Activity log names the assistant and the User who gave the Grant');
  },
  'conversations.whatsapp.ac7': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WA);
    const z = await cast(h, expect, 'Zygmunt');
    const before = fake(h, 'whatsapp').sent.length;
    const outcome = await call(rest(h, BIRCH_ADMIN, 'Birch'), V.Send, { contactId: z.id, channel: 'whatsapp', channelAccountId: account.id, to: ident(h, '+12025550143'), body: 'Hi' });
    expect.refused(outcome, 'not_found', 'the Admin of Birch sends from Acme WhatsApp');
    expect.equal(fake(h, 'whatsapp').sent.length, before, 'nothing is sent');
  },
} satisfies Bindings;
