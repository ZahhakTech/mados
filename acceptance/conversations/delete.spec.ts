// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { PNG } from '../_support/channels.ts';
import { TEXTED_TOOLS, USER, V, conversationsOf, entriesOf, fresh, textIn, waitFor, without } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, C, R, mentions, approvalOf, done, forbidden, lastEntry, rest, userId, withRole } from '../_support/steps.ts';
import { STRANGER_TOOLS, talker, unreadMany } from './people.ts';

async function get(h: Harness, expect: Expect, id: string) {
  return done(expect, rest(h, ADMIN), V.ConversationGet, { id, markRead: false }, 'reading the conversation');
}

async function trash(h: Harness, expect: Expect): Promise<string[]> {
  return (await done(expect, rest(h, USER), V.ConversationList, { trash: true, limit: 100 }, 'opening the trash')).conversations.map((c) => c.id);
}

export const uses: BindingFile['uses'] = {
  'conversations.delete.ac1': [...TEXTED_TOOLS, 'conversations.search', 'contacts.get'],
  'conversations.delete.ac2': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.delete.ac3': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.delete.ac4': [...TEXTED_TOOLS, 'conversations.comments.add'],
  'conversations.delete.ac5': [...TEXTED_TOOLS],
  'conversations.delete.ac6': [...STRANGER_TOOLS, 'conversations.get', 'approvals.get'],
  'conversations.delete.ac7': [...TEXTED_TOOLS, 'conversations.get'],
};

export default {
  'conversations.delete.ac1': async ({ h, expect }) => {
    const word = fresh('zanzibar');
    const { contact, conversation } = await talker(h, expect, 'Ada Lovelace', `Is the ${word} parcel here`);
    const deleted = await done(expect, rest(h, USER), V.ConversationDelete, { ids: [conversation.id] }, 'deleting it');
    expect.ok(deleted.conversations[0]?.deletedAt, 'it carries its deletion date');
    expect.equal((await conversationsOf(h, expect, contact.id)).length, 0, 'it leaves the inbox at once');
    const hits = await done(expect, rest(h, USER), V.Search, { q: word }, 'searching its text');
    expect.ok(hits.hits.every((hit) => hit.conversationId !== conversation.id), 'and search');
    expect.ok((await trash(h, expect)).includes(conversation.id), 'it shows in the trash');
    await done(expect, rest(h, USER), C.ContactGet, { id: contact.id }, 'Ada stays in Contacts');
  },

  'conversations.delete.ac2': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, without('conversations', ['delete']), async () => {
      forbidden(expect, await rest(h, USER).call(V.ConversationDelete.name, { ids: [conversation.id] }), 'deleting without delete in Conversations');
    });
    expect.equal((await get(h, expect, conversation.id)).deletedAt, null, 'it is unchanged');
  },

  'conversations.delete.ac3': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    await done(expect, rest(h, USER), V.ConversationDelete, { ids: [conversation.id] }, 'deleting it');
    if (!h.engine) throw new Error('the harness has no clock to move');
    await h.engine.advance(31 * 86_400_000);
    const outcome = await rest(h, USER).call(V.ConversationRestore.name, { id: conversation.id });
    expect.ok(!outcome.ok, `restoring it 31 days later is refused: ${JSON.stringify(outcome).slice(0, 300)}`);
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['trash'], 'the error says it is no longer in the trash');
    expect.ok(!(await conversationsOf(h, expect, contact.id)).some((c) => c.id === conversation.id), 'nothing changes: it is not back in the inbox');
  },

  'conversations.delete.ac4': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const body = fresh('photo of the damage');
    await textIn(h, expect, { from: contact.phone ?? '', body, media: [{ fileName: 'damage.png', contentType: 'image/png', contentBase64: PNG }] }, 'Ada sends a picture');
    await waitFor(h, expect, contact.id, (m) => m.body === body && m.attachments.length === 1, 'the picture');
    const comment = await done(expect, rest(h, USER), V.CommentAdd, { conversationId: conversation.id, body: 'Refund approved' }, 'adding a comment');
    const before = await entriesOf(h, expect, conversation.id);
    await done(expect, rest(h, USER), V.ConversationDelete, { ids: [conversation.id] }, 'deleting it');
    const restored = await done(expect, rest(h, USER), V.ConversationRestore, { id: conversation.id }, 'restoring it');
    expect.equal(restored.deletedAt, null, 'it is back');
    const after = await entriesOf(h, expect, conversation.id);
    expect.equal(after.map((m) => [m.id, m.attachments.length]), before.map((m) => [m.id, m.attachments.length]), 'with its messages, comments and attachments');
    expect.ok(after.some((m) => m.kind === 'comment' && m.id === comment.id), 'the comment among them');
    const entry = await lastEntry(h, conversation.id);
    expect.ok(entry.action.includes('restore') && entry.principalId === userId(h, USER), `the restore is its own Activity log entry (${entry.action})`);
  },

  'conversations.delete.ac5': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    await done(expect, rest(h, USER), V.ConversationDelete, { ids: [conversation.id] }, 'deleting it');
    const body = fresh('Hello again');
    await textIn(h, expect, { from: contact.phone ?? '', body }, 'Ada texts Acme main number');
    const { conversation: fresh_ } = await waitFor(h, expect, contact.id, (m) => m.body === body, 'her new text');
    expect.ok(fresh_.id !== conversation.id, 'a new conversation starts for Ada');
    expect.ok((await trash(h, expect)).includes(conversation.id), 'and the deleted one stays in the trash');
  },

  'conversations.delete.ac6': async ({ h, expect }) => {
    const ids = await unreadMany(h, expect, 25);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await assistant.call(V.ConversationDelete.name, { ids }), 'the assistant deletes 25 in one call');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'it waits in the Approvals list');
    for (const id of [ids[0], ids[24]]) expect.equal((await get(h, expect, id ?? '')).deletedAt, null, 'all 25 stay until someone approves');
  },

  'conversations.delete.ac7': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    expect.refused(await rest(h, BIRCH_ADMIN, 'Birch').call(V.ConversationDelete.name, { ids: [conversation.id] }), 'not_found', 'the Admin of Birch deletes it by id');
    expect.equal((await get(h, expect, conversation.id)).deletedAt, null, 'it is unchanged');
  },
} satisfies Bindings;
