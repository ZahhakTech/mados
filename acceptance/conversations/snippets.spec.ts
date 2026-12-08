// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { TEXTED_TOOLS, USER, V, asWritten, channelAccount, fresh, numberOf, textIn } from '../_support/messaging.ts';
import { ADMIN, C, call, done, forbidden, poll, rest, undoLast } from '../_support/steps.ts';
import { freshPhone, talker } from './people.ts';

const HOURS_BODY = 'Hi {{contact.first_name|there}}, we open at 9am';

async function hours(h: Harness, expect: Expect) {
  const admin = rest(h, ADMIN);
  const found = (await done(expect, admin, V.SnippetList, {}, 'listing snippets')).snippets.find((s) => s.name === 'Hours');
  return found ?? done(expect, admin, V.SnippetCreate, { name: 'Hours', body: HOURS_BODY, folder: 'Opening' }, "adding the snippet 'Hours'");
}

async function insert(h: Harness, expect: Expect, conversationId: string, to: string, snippetId: string): Promise<string> {
  const mark = h.fakes.sms.sent.length;
  await done(expect, rest(h, USER), V.Send, { conversationId, channel: 'sms', snippetId }, 'sending the snippet by SMS');
  const got = await poll(async () => h.fakes.sms.sent.slice(mark).find((m) => m.to === to) ?? null, 'the SMS at the fake provider');
  return asWritten(got.body, { first: true });
}

const SENDS = [...TEXTED_TOOLS, 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'conversations.snippet.ac1': SENDS,
  'conversations.snippet.ac2': [...SENDS, 'contacts.get'],
  'conversations.snippet.ac3': SENDS,
  'conversations.snippet.ac5': ['activity-log.undo'],
};

export default {
  'conversations.snippet.ac1': async ({ h, expect }) => {
    const snippet = await hours(h, expect);
    const { contact, conversation } = await talker(h, expect);
    expect.equal(await insert(h, expect, conversation.id, contact.phone ?? '', snippet.id), 'Hi Ada, we open at 9am', 'the fake SMS provider receives the filled-in text');
  },
  'conversations.snippet.ac2': async ({ h, expect }) => {
    const snippet = await hours(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const phone = freshPhone();
    const body = fresh('who is this');
    await textIn(h, expect, { from: phone, to: numberOf('Acme main number'), body }, 'an unknown number texts Acme');
    const conversation = await poll(async () => {
      const list = await done(expect, rest(h, USER), V.ConversationList, { limit: 100 }, 'reading the inbox');
      return list.conversations.find((c) => c.lastMessage?.body === body) ?? null;
    }, 'the new Contact\'s conversation');
    const made = await done(expect, rest(h, USER), C.ContactGet, { id: conversation.contactId }, 'reading the new Contact');
    expect.equal(made.firstName, null, 'the new Contact has no first name');
    expect.equal(await insert(h, expect, conversation.id, phone, snippet.id), 'Hi there, we open at 9am', 'the fallback fills in for the missing first name');
  },
  'conversations.snippet.ac3': async ({ h, expect }) => {
    const snippet = await hours(h, expect);
    forbidden(expect, await call(rest(h, USER), V.SnippetUpdate, { id: snippet.id, body: 'We open at 10am' }), 'a User without manage settings edits the snippet');
    const { contact, conversation } = await talker(h, expect);
    expect.equal(await insert(h, expect, conversation.id, contact.phone ?? '', snippet.id), 'Hi Ada, we open at 9am', 'they can still insert it, unchanged');
  },
  'conversations.snippet.ac4': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const name = fresh('Shoes');
    await done(expect, admin, V.SnippetCreate, { name, body: 'Your size is {{contact.shoe_size}}' }, 'a snippet using an unknown merge field');
    expect.ok((await done(expect, admin, V.SnippetList, {}, 'listing snippets')).snippets.some((s) => s.name === name), 'it is saved');
  },
  'conversations.snippet.ac5': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const snippet = await hours(h, expect);
    await done(expect, admin, V.SnippetDelete, { id: snippet.id }, "deleting 'Hours'");
    await undoLast(h, expect, admin, snippet.id, 'undoing the delete');
    const back = (await done(expect, admin, V.SnippetList, {}, 'listing snippets')).snippets.find((s) => s.id === snippet.id);
    expect.equal(back && { name: back.name, folder: back.folder, body: back.body }, { name: 'Hours', folder: snippet.folder, body: snippet.body }, 'the snippet is back in its folder');
  },
} satisfies Bindings;
