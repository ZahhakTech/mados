// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, PNG, castAccount, entries, handle, unique, writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, send, waitMessage, without } from '../_support/messaging.ts';
import { ada, call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';

const BOT = 'Acme Telegram bot';

export const uses: BindingFile['uses'] = {
  'conversations.telegram.ac1': [...CHANNEL_TOOLS, 'conversations.attachments.upload'],
  'conversations.telegram.ac2': [...CHANNEL_TOOLS, 'contacts.create'],
  'conversations.telegram.ac3': [...CHANNEL_TOOLS],
  'conversations.telegram.ac4': [...CHANNEL_TOOLS, 'conversations.messages.get'],
};

export default {
  'conversations.telegram.ac1': async ({ h, expect }) => {
    const person = handle('tg');
    const { conversation } = await writeIn(h, expect, 'telegram', { account: BOT, from: person, body: unique('/start') });
    const before = fake(h, 'telegram').sent.length;
    const text = await send(h, expect, { conversationId: conversation.id, body: unique('Welcome to Acme') }, 'replying with text');
    const image = await done(expect, rest(h, USER), V.Upload, { conversationId: conversation.id, fileName: 'menu.png', contentType: 'image/png', contentBase64: PNG, channel: 'telegram' }, 'uploading an image');
    const picture = await send(h, expect, { conversationId: conversation.id, attachmentIds: [image.id] }, 'replying with the image');
    expect.equal(fake(h, 'telegram').sent.slice(before).map((s) => [s.to, s.media?.length ?? 0]), [[person, 0], [person, 1]], 'the fake Telegram provider receives both');
    const shown = (await entries(h, expect, conversation.id)).map((m) => m.id);
    expect.ok(shown.includes(text.id) && shown.includes(picture.id), 'the conversation shows them');
  },
  'conversations.telegram.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const bot = await castAccount(h, expect, BOT);
    const before = fake(h, 'telegram').sent.length;
    const outcome = await call(rest(h, USER), V.Send, { contactId: a.id, channel: 'telegram', channelAccountId: bot.id, body: 'Hello Ada' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'writing first to Ada', 'channelAccountId'), ['start'], 'the error says Ada must start a chat with the bot first');
    expect.equal(fake(h, 'telegram').sent.length, before, 'nothing is sent');
  },
  'conversations.telegram.ac3': async ({ h, expect }) => {
    const { conversation } = await writeIn(h, expect, 'telegram', { account: BOT, from: handle('tg'), body: unique('/start') });
    const before = fake(h, 'telegram').sent.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Hi' }), 'replying without send in Conversations');
    });
    expect.equal(fake(h, 'telegram').sent.length, before, 'nothing is sent');
  },
  'conversations.telegram.ac4': async ({ h, expect }) => {
    const person = handle('tg');
    const { conversation } = await writeIn(h, expect, 'telegram', { account: BOT, from: person, body: unique('/start') });
    fake(h, 'telegram').block(person);
    const message = await send(h, expect, { conversationId: conversation.id, body: unique('Are you still there?') }, 'replying to someone who blocked the bot');
    const failed = await waitMessage(h, expect, message.id, (m) => m.status === 'failed', 'the message to show as failed');
    expect.ok(/block/i.test(failed.statusDetail ?? ''), `it shows the provider's reason: ${failed.statusDetail ?? ''}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect.equal(fake(h, 'telegram').refused.filter((r) => r.to === person).length, 1, 'it is not retried');
  },
} satisfies Bindings;
