// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { KIM, TEXTED_TOOLS, USER, V } from '../_support/messaging.ts';
import { done, forbidden, mentions, refused, rest, undoLast, withRole } from '../_support/steps.ts';
import { talker } from './people.ts';

const NAME = 'Unread texts';
const FILTER = { unread: true, channel: 'sms' } as const;

async function views(h: Harness, expect: Expect, who: string) {
  return (await done(expect, rest(h, who), V.ConversationList, { limit: 1 }, `${who} opens the inbox`)).views;
}

async function unreadTexts(h: Harness, expect: Expect, shared: 'nobody' | 'sub-account') {
  const found = (await views(h, expect, USER)).find((v) => v.name === NAME && v.ownerId === h.world.user(USER).id);
  const view = found ?? (await done(expect, rest(h, USER), V.ViewSave, { name: NAME, filter: FILTER }, `Sam saves '${NAME}'`));
  return view.sharedWith === shared ? view : done(expect, rest(h, USER), V.ViewShare, { id: view.id, with: shared }, `Sam sets who sees '${NAME}'`);
}

export const uses: BindingFile['uses'] = {
  'conversations.views.ac1': ['conversations.list', 'conversations.views.share'],
  'conversations.views.ac2': [...TEXTED_TOOLS, 'conversations.views.save'],
  'conversations.views.ac3': ['conversations.list', 'conversations.views.share'],
  'conversations.views.ac4': ['conversations.list', 'conversations.views.share'],
  'conversations.views.ac5': ['conversations.list', 'conversations.views.save', 'activity-log.undo'],
};

export default {
  'conversations.views.ac1': async ({ h, expect }) => {
    const view = await unreadTexts(h, expect, 'nobody');
    expect.equal([view.name, view.filter], [NAME, FILTER], 'the view keeps the filter');
    const mine = (await views(h, expect, USER)).find((v) => v.id === view.id);
    expect.ok(mine && mine.unreadCount >= 0, 'it shows in his inbox with its unread count');
    expect.ok(!(await views(h, expect, KIM)).some((v) => v.id === view.id), 'Kim does not see it');
  },

  'conversations.views.ac2': async ({ h, expect }) => {
    const view = await unreadTexts(h, expect, 'nobody');
    const a = await talker(h, expect, 'Ada Lovelace');
    const b = await talker(h, expect, 'Bob');
    const shared = await done(expect, rest(h, USER), V.ViewShare, { id: view.id, with: 'sub-account' }, 'Sam shares it with Acme');
    expect.equal(shared.sharedWith, 'sub-account', 'it is shared');
    expect.ok((await views(h, expect, KIM)).some((v) => v.id === view.id), 'Kim sees the view');
    await withRole(h, KIM, 'assigned', async () => {
      const listed = await done(expect, rest(h, KIM), V.ConversationList, { viewId: view.id }, 'Kim opens the view');
      expect.ok(listed.conversations.every((c) => c.id !== a.conversation.id && c.id !== b.conversation.id), 'it lists only the conversations her Role lets her see');
    });
    const sams = await done(expect, rest(h, USER), V.ConversationList, { viewId: view.id }, 'Sam opens the view');
    expect.ok(sams.conversations.some((c) => c.id === a.conversation.id), 'while Sam sees Ada in it');
  },

  'conversations.views.ac3': async ({ h, expect }) => {
    const view = await unreadTexts(h, expect, 'sub-account');
    forbidden(expect, await rest(h, KIM).call(V.ViewSave.name, { id: view.id, name: 'Kim texts', filter: FILTER }), 'Kim renames the shared view');
    expect.ok((await views(h, expect, USER)).some((v) => v.id === view.id && v.name === NAME), 'it keeps its name');
  },

  'conversations.views.ac4': async ({ h, expect }) => {
    await unreadTexts(h, expect, 'nobody');
    const before = (await views(h, expect, USER)).length;
    const outcome = await rest(h, USER).call(V.ViewSave.name, { name: NAME, filter: { unread: true } });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a second view with the same name', 'name'), ['taken'], 'the error says the name is taken');
    expect.equal((await views(h, expect, USER)).length, before, 'nothing is saved');
  },

  'conversations.views.ac5': async ({ h, expect }) => {
    const view = await unreadTexts(h, expect, 'sub-account');
    const d = rest(h, USER);
    await done(expect, d, V.ViewDelete, { id: view.id }, 'Sam deletes his shared view');
    expect.ok(!(await views(h, expect, USER)).some((v) => v.id === view.id), 'it is gone');
    await undoLast(h, expect, d, view.id, 'undoing the delete');
    const back = (await views(h, expect, KIM)).find((v) => v.id === view.id);
    expect.equal(back?.sharedWith, 'sub-account', 'the view is back, shared as before');
  },
} satisfies Bindings;
