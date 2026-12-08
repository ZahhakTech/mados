// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { OWNER, T, call, done, forbidden, mentions, only, refused, rest, task, undoLast, userId, withRole } from '../_support/crm.ts';
import { getTask, taskHidden, tasksWhere } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'tasks.subtask.ac1': ['tasks.get', 'tasks.list'],
  'tasks.subtask.ac2': ['tasks.get'],
  'tasks.subtask.ac4': ['tasks.delete', 'tasks.restore', 'tasks.get', 'tasks.list'],
  'tasks.subtask.ac5': ['tasks.get', 'activity-log.undo'],
};

export default {
  'tasks.subtask.ac1': async ({ h, expect }) => {
    const parent = await task(h, expect, 'Onboard client');
    const [sam, kim] = [userId(h, 'Sam'), userId(h, 'Kim')];
    const d = rest(h, 'Sam');
    const send = await done(expect, d, T.TaskCreate, { title: 'Send contract', parentId: parent.id, assigneeIds: [sam] }, "adding 'Send contract' for Sam");
    const book = await done(expect, d, T.TaskCreate, { title: 'Book kickoff', parentId: parent.id, assigneeIds: [kim] }, "adding 'Book kickoff' for Kim");
    expect.equal([send.parentId, book.parentId], [parent.id, parent.id], 'both are subtasks of Onboard client');
    expect.equal((await getTask(expect, d, parent.id)).subtasks, { total: 2, done: 0 }, 'the parent shows 0 of 2 done');
    for (const [who, id] of [['Sam', send.id], ['Kim', book.id]] as const) {
      const theirs = await done(expect, rest(h, who), T.TaskList, { assigneeId: userId(h, who), limit: 500 }, `${who}'s Tasks`);
      expect.ok(theirs.tasks.some((t) => t.id === id), `${who} sees their subtask`);
    }
  },
  'tasks.subtask.ac2': async ({ h, expect }) => {
    const parent = await task(h, expect, 'Onboard client');
    await withRole(h, 'Kim', only('tasks', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, T.TaskCreate, { title: 'Send contract', parentId: parent.id }), `adding a subtask over ${d.surface}`);
      }
    });
    expect.equal((await getTask(expect, rest(h, OWNER), parent.id)).subtasks.total, 0, 'nothing is written');
  },
  'tasks.subtask.ac3': async ({ h, expect }) => {
    const parent = await task(h, expect, 'Onboard client');
    const send = await task(h, expect, 'Send contract', { parentId: parent.id });
    const message = refused(expect, await call(rest(h, 'Sam'), T.TaskCreate, { title: 'Print contract', parentId: send.id }), 'invalid_input', "a subtask of 'Send contract'", 'parentId');
    mentions(expect, message, ['one level'], 'it says subtasks go one level deep');
  },
  'tasks.subtask.ac4': async ({ h, expect }) => {
    const parent = await task(h, expect, 'Onboard client');
    const subs = [await task(h, expect, 'Send contract', { parentId: parent.id }), await task(h, expect, 'Book kickoff', { parentId: parent.id })];
    const d = rest(h, 'Sam');
    await done(expect, d, T.TaskDelete, { id: parent.id }, 'deleting Onboard client');
    for (const sub of subs) await taskHidden(expect, d, sub.id, `${sub.title} leaves the live Tasks`);
    const trash = await tasksWhere(h, expect, { field: 'parentId', op: 'is', value: parent.id }, { who: 'Sam', trash: true });
    expect.ok(subs.every((sub) => trash.some((t) => t.id === sub.id)), 'both subtasks went to the trash with it');
    await done(expect, d, T.TaskRestore, { id: parent.id }, 'restoring it');
    for (const sub of subs) expect.equal((await getTask(expect, d, sub.id, `${sub.title} is back`)).deletedAt, null, `${sub.title} is back with it`);
  },
  'tasks.subtask.ac5': async ({ h, expect }) => {
    const parent = await task(h, expect, 'Onboard client');
    await task(h, expect, 'Send contract', { parentId: parent.id });
    const d = rest(h, 'Sam');
    const book = await done(expect, d, T.TaskCreate, { title: 'Book kickoff', parentId: parent.id }, "adding 'Book kickoff'");
    await undoLast(h, expect, d, book.id, 'undoing');
    await taskHidden(expect, d, book.id, "'Book kickoff' is gone");
    expect.equal((await getTask(expect, d, parent.id)).subtasks, { total: 1, done: 0 }, 'the parent shows 0 of 1 done');
  },
} satisfies Bindings;
