// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, entries, eventsAbout, handle, unique, writeIn, type NetworkKey } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, send, without } from '../_support/messaging.ts';
import { call, done, forbidden, lastEntry, mentions, refused, rest, withRole } from '../_support/steps.ts';

const PAGE = 'Acme Facebook page';

async function commented(h: Harness, expect: Expect, key: NetworkKey, account: string, body: string) {
  const postId = `post-${handle()}`;
  const found = await writeIn(h, expect, key, { account, from: handle(key), body: unique(body), kind: 'comment', postId });
  return { ...found, postId };
}

export const uses: BindingFile['uses'] = {
  'conversations.social-comments.ac1': [...CHANNEL_TOOLS],
  'conversations.social-comments.ac2': [...CHANNEL_TOOLS, 'conversations.get'],
  'conversations.social-comments.ac3': [...CHANNEL_TOOLS],
  'conversations.social-comments.ac4': [...CHANNEL_TOOLS],
  'conversations.social-comments.ac5': [...CHANNEL_TOOLS],
  'conversations.social-comments.ac6': [...CHANNEL_TOOLS, 'activity-log.undo'],
};

export default {
  'conversations.social-comments.ac1': async ({ h, expect }) => {
    const { conversation, message, externalId, postId } = await commented(h, expect, 'facebook', PAGE, 'price?');
    expect.equal(message.comment?.postId, postId, 'the comment shows in the inbox as a comment on that post');
    const before = fake(h, 'facebook').sent.length;
    const reply = await send(h, expect, { conversationId: conversation.id, body: unique('It is 20 USD'), reply: 'public' }, 'replying publicly');
    expect.equal(fake(h, 'facebook').sent.slice(before).map((s) => [s.reply, s.to, s.body]), [['public', externalId, reply.body]], 'the fake Facebook provider receives a public reply to the comment');
    expect.ok((await entries(h, expect, conversation.id)).some((m) => m.id === reply.id), 'the conversation shows the reply');
  },
  'conversations.social-comments.ac2': async ({ h, expect }) => {
    const { conversation, message } = await commented(h, expect, 'facebook', PAGE, 'price?');
    const before = fake(h, 'facebook').sent.length;
    const reply = await send(h, expect, { conversationId: conversation.id, body: unique('I sent you the price privately'), reply: 'private' }, 'replying privately');
    expect.equal(fake(h, 'facebook').sent.slice(before).map((s) => [s.reply, s.to]), [['private', message.from]], 'the network receives one private reply to that person');
    expect.equal(reply.channel, 'facebook', 'the private reply is a Messenger message');
    expect.equal(reply.conversationId, conversation.id, "it stays in the comment's conversation");
    expect.equal(reply.commentReply, 'private', 'said as a private reply');
    expect.ok((await entries(h, expect, conversation.id)).some((m) => m.id === reply.id), 'beside the comment it answers');
    const answer = await writeIn(h, expect, 'facebook', { account: PAGE, from: fake(h, 'facebook').directId(message.from ?? ''), body: unique('Thanks, got it') });
    expect.equal(answer.conversation.id, conversation.id, 'their answer comes in the same conversation');
    expect.equal(answer.message.contactId, message.contactId, 'from the same Contact');
  },
  'conversations.social-comments.ac3': async ({ h, expect }) => {
    const { conversation } = await commented(h, expect, 'facebook', PAGE, 'price?');
    await send(h, expect, { conversationId: conversation.id, body: 'Sent you a message', reply: 'private' }, 'the first private reply');
    const before = fake(h, 'facebook').sent.length;
    const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'And another', reply: 'private' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a second private reply', 'reply'), ['one private reply'], 'the network allows one private reply per comment');
    expect.equal(fake(h, 'facebook').sent.length, before, 'nothing is sent');
  },
  'conversations.social-comments.ac4': async ({ h, expect }) => {
    const { conversation } = await commented(h, expect, 'instagram', 'Acme Instagram', 'nice!');
    const before = fake(h, 'instagram').sent.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Thanks', reply: 'public' }), 'a public reply without send in Conversations');
    });
    expect.equal(fake(h, 'instagram').sent.length, before, 'nothing is posted');
  },
  'conversations.social-comments.ac5': async ({ h, expect }) => {
    const { account, message } = await commented(h, expect, 'tiktok', 'Acme TikTok', 'where can I buy this');
    expect.ok(account.channel === 'tiktok' && message.channelAccountId === account.id && message.comment !== null, 'it shows in the inbox as a TikTok comment');
    expect.equal(await eventsAbout(h, message.id), 1, 'one inbound comment event is emitted');
  },
  'conversations.social-comments.ac6': async ({ h, expect }) => {
    const { message, externalId } = await commented(h, expect, 'facebook', PAGE, 'this is spam');
    const hidden = await done(expect, rest(h, USER), V.CommentHide, { messageId: message.id }, 'hiding the comment');
    expect.ok(hidden.comment?.hidden === true && fake(h, 'facebook').hidden(externalId), 'the comment is hidden on the post');
    const last = await lastEntry(h, message.id);
    expect.done(await rest(h, USER).call('activity-log.undo', { entryId: last.id }), 'undoing the hide');
    expect.ok(!fake(h, 'facebook').hidden(externalId), 'the comment is visible on the post again');
    expect.equal((await done(expect, rest(h, USER), V.MessageGet, { id: message.id }, 'reading the comment')).comment?.hidden, false, 'and shows as visible');
  },
} satisfies Bindings;
