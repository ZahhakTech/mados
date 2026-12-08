// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, T, call, done, forbidden, mentions, oneEntryFor, project, refused, rest, statuses, task, undoLast } from '../_support/crm.ts';
import { getTask } from './helpers.ts';

const WITH_REVIEW = [
  { name: 'To do', done: false },
  { name: 'In progress', done: false },
  { name: 'In review', done: false },
  { name: 'Done', done: true },
];

function id(map: Map<string, string>, name: string): string {
  const found = map.get(name);
  if (!found) throw new Error(`no status "${name}"`);
  return found;
}

export const uses: BindingFile['uses'] = {
  'tasks.status.ac1': ['projects.create', 'tasks.statuses.get', 'tasks.create', 'tasks.list'],
  'tasks.status.ac2': ['tasks.statuses.get'],
  'tasks.status.ac3': ['tasks.statuses.get'],
  'tasks.status.ac4': ['projects.create', 'tasks.statuses.get', 'tasks.create', 'tasks.get'],
  'tasks.status.ac5': ['projects.create', 'tasks.statuses.get', 'tasks.create', 'tasks.get', 'activity-log.undo'],
};

export default {
  'tasks.status.ac1': async ({ h, expect }) => {
    const p = await project(h, expect, 'Website rebuild');
    const before = await statuses(h, expect, undefined, p.id);
    const admin = rest(h, ADMIN);
    const saved = await done(
      expect,
      admin,
      T.StatusesUpdate,
      { projectId: p.id, statuses: WITH_REVIEW.map((s) => ({ ...(before.get(s.name) ? { id: id(before, s.name) } : {}), ...s })) },
      "adding 'In review' before done",
    );
    expect.equal(saved.statuses.map((s) => [s.name, s.done]), WITH_REVIEW.map((s) => [s.name, s.done]), "'In review' is an open status before done");
    const review = saved.statuses.find((s) => s.name === 'In review')?.id ?? '';
    const t = await task(h, expect, 'Design home page', { projectId: p.id });
    expect.equal((await done(expect, rest(h, 'Sam'), T.TaskUpdate, { id: t.id, statusId: review }, "moving a Task to 'In review'")).statusId, review, "its Tasks can move to 'In review'");
    const board = await done(expect, rest(h, 'Sam'), T.TaskList, { projectId: p.id, groupBy: 'status', limit: 500 }, 'its board');
    expect.ok((await done(expect, admin, T.StatusesGet, { projectId: p.id }, 'its columns')).statuses.some((s) => s.id === review), "its board shows an 'In review' column");
    expect.ok((board.groups ?? []).some((g) => g.key === review && g.taskIds.includes(t.id)), "with the Task under 'In review'");
  },
  'tasks.status.ac2': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const current = await done(expect, admin, T.StatusesGet, {}, 'the default statuses');
    const added = [...current.statuses.map((s) => ({ id: s.id, name: s.name, done: s.done })), { name: 'Blocked', done: false }];
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, T.StatusesUpdate, { statuses: added }), `adding a status over ${d.surface}`);
    expect.equal((await done(expect, admin, T.StatusesGet, {}, 'the default statuses again')).statuses, current.statuses, 'nothing changes');
  },
  'tasks.status.ac3': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const current = await done(expect, admin, T.StatusesGet, {}, 'the default statuses');
    const open = current.statuses.filter((s) => !s.done).map((s) => ({ id: s.id, name: s.name, done: s.done }));
    expect.ok(open.length < current.statuses.length, 'the default list has a done status');
    const message = refused(expect, await call(admin, T.StatusesUpdate, { statuses: open }), 'invalid_input', 'removing the done status', 'statuses');
    mentions(expect, message, ['done'], 'it says a list needs a done status');
    expect.equal((await done(expect, admin, T.StatusesGet, {}, 'the default statuses again')).statuses, current.statuses, 'nothing changes');
  },
  'tasks.status.ac4': async ({ h, expect }) => {
    const p = await project(h, expect, 'Website rebuild');
    const list = await statuses(h, expect, WITH_REVIEW, p.id);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await task(h, expect, `Review page ${i + 1}`, { projectId: p.id, statusId: id(list, 'In review') })).id);
    const kept = WITH_REVIEW.filter((s) => s.name !== 'In review').map((s) => ({ id: id(list, s.name), ...s }));
    await done(expect, rest(h, ADMIN), T.StatusesUpdate, { projectId: p.id, statuses: kept, moveTo: { [id(list, 'In review')]: id(list, 'In progress') } }, "removing 'In review'");
    for (const taskId of ids) expect.equal((await getTask(expect, rest(h, 'Sam'), taskId)).statusId, id(list, 'In progress'), "the Task is 'In progress'");
    await oneEntryFor(h, expect, ids, 'the move');
  },
  'tasks.status.ac5': async ({ h, expect }) => {
    const p = await project(h, expect, 'Website rebuild');
    const list = await statuses(h, expect, WITH_REVIEW, p.id);
    const review = id(list, 'In review');
    const t = await task(h, expect, 'Review home page', { projectId: p.id, statusId: review });
    const admin = rest(h, ADMIN);
    await done(
      expect,
      admin,
      T.StatusesUpdate,
      { projectId: p.id, statuses: WITH_REVIEW.map((s) => ({ id: id(list, s.name), name: s.name === 'In review' ? 'QA' : s.name, done: s.done })) },
      "renaming 'In review' to 'QA'",
    );
    await undoLast(h, expect, admin, review, 'undoing the rename');
    const back = await done(expect, admin, T.StatusesGet, { projectId: p.id }, 'the statuses');
    expect.equal(back.statuses.find((s) => s.id === review)?.name, 'In review', "it is 'In review' again");
    expect.equal((await getTask(expect, rest(h, 'Sam'), t.id)).statusId, review, 'with the same Tasks');
  },
} satisfies Bindings;
