// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { MAILBOX_TOOLS, mailbox, mailToSam } from '../_support/email.ts';
import { KIM, READ_TOOLS, TEXTED_TOOLS, USER, V, freshPhone, texted } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, C, cast, done, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { person, talker } from './people.ts';

async function hits(expect: Expect, d: Driver, q: string) {
  return done(expect, d, V.Search, { q }, `searching '${q}'`);
}

export const uses: BindingFile['uses'] = {
  'conversations.search.ac1': [...TEXTED_TOOLS],
  'conversations.search.ac2': [...TEXTED_TOOLS],
  'conversations.search.ac3': ['contacts.create', ...MAILBOX_TOOLS, ...READ_TOOLS],
  'conversations.search.ac4': [],
  'conversations.search.ac5': [...TEXTED_TOOLS],
  'conversations.search.ac6': [...TEXTED_TOOLS, 'contacts.erase'],
  'conversations.search.ac7': [...TEXTED_TOOLS],
};

export default {
  'conversations.search.ac1': async ({ h, expect }) => {
    const { message, conversation } = await talker(h, expect, 'Ada Lovelace', 'is the invoice ready');
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
      const found = (await hits(expect, d, 'invoce')).hits.find((hit) => hit.messageId === message.id);
      expect.ok(found, `Ada's message is a hit over ${d.surface}`);
      expect.equal(found?.conversationId, conversation.id, 'and it opens in her conversation at that message');
    }
  },

  'conversations.search.ac2': async ({ h, expect }) => {
    await talker(h, expect, 'Bob', 'refund please');
    await withRole(h, KIM, 'assigned', async () => {
      const result = await hits(expect, rest(h, KIM), 'refund');
      expect.equal([result.hits.length, result.count], [0, 0], 'no hits, and the count is 0');
    });
  },

  'conversations.search.ac3': async ({ h, expect }) => {
    await mailbox(h, expect);
    const a = await person(h, expect, 'Ada Lovelace', true);
    await mailToSam(h, expect, a.id, a.email ?? '', 'contract renewal');
    const result = await hits(expect, rest(h, KIM), 'renewal');
    expect.equal([result.hits.length, result.count], [0, 0], 'Kim gets no hits, and nothing hints the email exists');
  },

  'conversations.search.ac4': async ({ h, expect }) => {
    const outcome = await rest(h, USER).call(V.Search.name, { q: '' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'an empty query', 'q'), ['query'], 'the error says a query is needed');
  },

  'conversations.search.ac5': async ({ h, expect }) => {
    const { message } = await talker(h, expect, 'Ada Lovelace', 'invoice');
    const result = await hits(expect, rest(h, BIRCH_ADMIN, 'Birch'), 'invoice');
    expect.ok(result.hits.every((hit) => hit.messageId !== message.id), 'the Admin of Birch gets no hits from Acme');
  },

  'conversations.search.ac6': async ({ h, expect }) => {
    const a = await cast(h, expect, 'Ada Lovelace', { phone: freshPhone() });
    const { message } = await texted(h, expect, a, 'invoice');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    const result = await hits(expect, rest(h, ADMIN), 'invoice');
    expect.ok(result.hits.every((hit) => hit.messageId !== message.id && hit.contactId !== a.id), 'no hit for Ada, even before the index catches up');
  },

  'conversations.search.ac7': async ({ h, expect }) => {
    await talker(h, expect, 'Ada Lovelace', 'is the invoice ready');
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const theirs = (await hits(expect, assistant, 'invoice')).hits.map((x) => x.messageId).sort();
    const sams = (await hits(expect, rest(h, USER), 'invoice')).hits.map((x) => x.messageId).sort();
    expect.ok(theirs.length > 0, 'it finds the message');
    expect.equal(theirs, sams, 'the same hits as a User with its sponsor\'s Role');
  },
} satisfies Bindings;
