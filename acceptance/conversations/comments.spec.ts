// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { KIM, TEXTED_TOOLS, USER, V, entriesOf, notificationsAbout, viewOnly } from '../_support/messaging.ts';
import { R, done, forbidden, lastEntry, mentions, poll, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { talker } from './people.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const uses: BindingFile['uses'] = {
  'conversations.comment.ac1': [...TEXTED_TOOLS, 'records.timeline.list', 'notifications.list'],
  'conversations.comment.ac2': [...TEXTED_TOOLS],
  'conversations.comment.ac3': [...TEXTED_TOOLS],
  'conversations.comment.ac4': [...TEXTED_TOOLS],
  'conversations.comment.ac5': [...TEXTED_TOOLS, 'notifications.list'],
  'conversations.comment.ac6': [...TEXTED_TOOLS],
  'conversations.comment.ac7': [...TEXTED_TOOLS, 'activity-log.undo'],
};

export default {
  'conversations.comment.ac1': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect);
    const mark = h.fakes.sms.sent.length;
    const comment = await done(expect, rest(h, USER), V.CommentAdd, { conversationId: conversation.id, body: '@Kim can you call her back', mentionIds: [userId(h, KIM)] }, 'adding the comment');
    expect.equal(comment.internal, true, 'it is marked internal');
    const shown = (await entriesOf(h, expect, conversation.id)).find((m) => m.id === comment.id);
    expect.equal([shown?.kind, shown?.direction], ['comment', 'internal'], 'it shows as internal in the conversation');
    const onTimeline = await poll(async () => {
      const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: contact.id }, "reading Ada's timeline");
      return timeline.entries.some((e) => e.refId === comment.id || e.summary.includes('can you call her back')) ? true : null;
    }, "the comment on Ada's timeline", 10_000).catch(() => false);
    expect.ok(onTimeline, "and on Ada's timeline");
    await pause(500);
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches any provider');
    await poll(async () => ((await notificationsAbout(h, expect, KIM, conversation.id)) > 0 ? true : null), 'Kim to get a Notification');
  },

  'conversations.comment.ac2': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, viewOnly('conversations'), async () => {
      forbidden(expect, await rest(h, USER).call(V.CommentAdd.name, { conversationId: conversation.id, body: 'Note' }), 'commenting with view but not edit');
    });
    expect.ok((await entriesOf(h, expect, conversation.id)).every((m) => m.kind !== 'comment'), 'nothing is written');
  },

  'conversations.comment.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const comment = await done(expect, rest(h, USER), V.CommentAdd, { conversationId: conversation.id, body: 'Sam was here' }, 'Sam comments');
    forbidden(expect, await rest(h, KIM).call(V.CommentUpdate.name, { id: comment.id, body: 'Kim was here' }), "Kim edits Sam's comment");
    expect.equal((await entriesOf(h, expect, conversation.id)).find((m) => m.id === comment.id)?.body, 'Sam was here', 'it is unchanged');
  },

  'conversations.comment.ac4': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const outcome = await rest(h, USER).call(V.CommentAdd.name, { conversationId: conversation.id, body: '   ' });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'an empty comment', 'body'), ['empty'], 'the error says the comment is empty');
    expect.ok((await entriesOf(h, expect, conversation.id)).every((m) => m.kind !== 'comment'), 'nothing is written');
  },

  'conversations.comment.ac5': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, KIM, 'assigned', async () => {
      const comment = await done(expect, rest(h, USER), V.CommentAdd, { conversationId: conversation.id, body: '@Kim please look', mentionIds: [userId(h, KIM)] }, 'Sam mentions Kim');
      expect.equal(comment.unreachedMentionIds, [userId(h, KIM)], 'Sam is told Kim cannot see the conversation');
      await pause(500);
      expect.equal(await notificationsAbout(h, expect, KIM, conversation.id), 0, 'Kim gets no Notification');
    });
  },

  'conversations.comment.ac6': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const comment = await done(expect, rest(h, USER), V.CommentAdd, { conversationId: conversation.id, body: 'Call her at noon' }, 'Sam comments');
    const edited = await done(expect, rest(h, USER), V.CommentUpdate, { id: comment.id, body: 'Call her at 2pm' }, 'Sam edits it');
    expect.ok(edited.editedAt !== null, 'the comment shows as edited');
    const entry = await lastEntry(h, comment.id);
    expect.ok(JSON.stringify(entry.lines.map((l) => l.before)).includes('Call her at noon'), 'the Activity log keeps the earlier text');
  },

  'conversations.comment.ac7': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const d = rest(h, USER);
    const comment = await done(expect, d, V.CommentAdd, { conversationId: conversation.id, body: 'Keep this' }, 'Sam comments');
    await done(expect, d, V.CommentDelete, { id: comment.id }, 'Sam deletes it');
    expect.ok(!(await entriesOf(h, expect, conversation.id)).some((m) => m.id === comment.id), 'it is gone');
    await undoLast(h, expect, d, comment.id, 'undoing the delete');
    expect.equal((await entriesOf(h, expect, conversation.id)).find((m) => m.id === comment.id)?.body, 'Keep this', 'the comment is back in its place');
  },
} satisfies Bindings;
