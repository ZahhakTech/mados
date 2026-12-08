// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, T, call, done, forbidden, mentions, only, refused, rest, task, undoLast, userId, withRole } from '../_support/crm.ts';
import { getTask, notices } from './helpers.ts';

async function pair(h: Harness, expect: Expect, launch: Parameters<typeof task>[3] = {}) {
  return { launch: await task(h, expect, 'Launch site', launch), approve: await task(h, expect, 'Approve design') };
}

export const uses: BindingFile['uses'] = {
  'tasks.dependency.ac1': ['tasks.create', 'tasks.get'],
  'tasks.dependency.ac2': ['tasks.create', 'tasks.complete', 'tasks.get'],
  'tasks.dependency.ac3': ['tasks.create', 'tasks.get'],
  'tasks.dependency.ac4': ['tasks.create', 'tasks.complete', 'notifications.list'],
  'tasks.dependency.ac5': ['tasks.create', 'tasks.get'],
  'tasks.dependency.ac6': ['tasks.create', 'tasks.get', 'activity-log.undo'],
};

export default {
  'tasks.dependency.ac1': async ({ h, expect }) => {
    const { launch, approve } = await pair(h, expect);
    const d = rest(h, 'Sam');
    const saved = await done(expect, d, T.DependencyAdd, { taskId: launch.id, waitsOnId: approve.id }, "making 'Launch site' wait on 'Approve design'");
    expect.equal(saved.waitsOn, [approve.id], "'Launch site' shows the wait");
    expect.equal((await getTask(expect, d, approve.id)).blocks, [launch.id], "and 'Approve design' shows it too");
  },
  'tasks.dependency.ac2': async ({ h, expect }) => {
    const { launch, approve } = await pair(h, expect);
    const d = rest(h, 'Sam');
    await done(expect, d, T.DependencyAdd, { taskId: launch.id, waitsOnId: approve.id }, 'the wait');
    await done(expect, d, T.TaskComplete, { id: launch.id }, "marking 'Launch site' done");
    const after = await getTask(expect, d, launch.id);
    expect.equal([after.done, after.waitsOn], [true, [approve.id]], "'Launch site' is done and keeps its wait");
  },
  'tasks.dependency.ac3': async ({ h, expect }) => {
    const { launch, approve } = await pair(h, expect);
    const d = rest(h, 'Sam');
    await done(expect, d, T.DependencyAdd, { taskId: launch.id, waitsOnId: approve.id }, 'the wait');
    const message = refused(expect, await call(d, T.DependencyAdd, { taskId: approve.id, waitsOnId: launch.id }), 'invalid_input', "making 'Approve design' wait on 'Launch site'", 'waitsOnId');
    mentions(expect, message, ['circular'], 'refused as circular');
    expect.equal((await getTask(expect, d, approve.id)).waitsOn, [], 'nothing changes');
  },
  'tasks.dependency.ac4': async ({ h, expect }) => {
    const { launch, approve } = await pair(h, expect, { assigneeIds: [userId(h, 'Kim')] });
    const d = rest(h, 'Sam');
    await done(expect, d, T.DependencyAdd, { taskId: launch.id, waitsOnId: approve.id }, 'the wait');
    const before = await notices(h, expect, 'Kim', launch.id);
    await done(expect, d, T.TaskComplete, { id: approve.id }, "'Approve design' is marked done");
    expect.ok((await notices(h, expect, 'Kim', launch.id)) > before, "Kim gets a Notification that 'Launch site' can start");
  },
  'tasks.dependency.ac5': async ({ h, expect }) => {
    const { launch, approve } = await pair(h, expect);
    await withRole(h, 'Kim', only('tasks', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, T.DependencyAdd, { taskId: launch.id, waitsOnId: approve.id }), `adding the wait over ${d.surface}`);
      }
    });
    expect.equal((await getTask(expect, rest(h, OWNER), launch.id)).waitsOn, [], 'nothing changes');
  },
  'tasks.dependency.ac6': async ({ h, expect }) => {
    const { launch, approve } = await pair(h, expect);
    const d = rest(h, 'Sam');
    await done(expect, d, T.DependencyAdd, { taskId: launch.id, waitsOnId: approve.id }, 'the wait');
    await done(expect, d, T.DependencyRemove, { taskId: launch.id, waitsOnId: approve.id }, 'removing the wait');
    await undoLast(h, expect, d, launch.id, 'undoing');
    expect.equal((await getTask(expect, d, launch.id)).waitsOn, [approve.id], "'Launch site' waits on 'Approve design' again");
  },
} satisfies Bindings;
