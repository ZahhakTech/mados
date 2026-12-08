// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  OWNER, R, T, approvalOf, call, done, forbidden, loggedBy, project, rest, statuses, task, userId, withRole, without,
} from '../_support/crm.ts';
import { getProject, getTask, projectHidden, taskHidden, tasksWhere } from './helpers.ts';

async function rebuild30(h: Harness, expect: Expect) {
  const p = await project(h, expect, 'Website rebuild');
  const list = await statuses(h, expect, undefined, p.id);
  const tasks = [];
  for (let i = 0; i < 30; i++) {
    tasks.push(await task(h, expect, `Page ${i + 1}`, { projectId: p.id, statusId: (i % 2 ? list.get('In progress') : list.get('To do')) ?? '' }));
  }
  return { p, tasks };
}

const THIRTY = ['projects.create', 'tasks.statuses.get', 'tasks.statuses.update', 'tasks.create'];

export const uses: BindingFile['uses'] = {
  'tasks.delete.ac1': ['tasks.create', 'tasks.get', 'tasks.list'],
  'tasks.delete.ac2': [...THIRTY, 'projects.get', 'projects.list', 'tasks.get', 'tasks.list'],
  'tasks.delete.ac3': [...THIRTY, 'projects.get', 'tasks.list'],
  'tasks.delete.ac4': ['tasks.create', 'tasks.get'],
  'tasks.delete.ac5': ['tasks.create', 'tasks.get'],
  'tasks.delete.ac6': [...THIRTY, 'projects.get', 'approvals.get'],
};

export default {
  'tasks.delete.ac1': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const made = await task(h, expect, 'Call back', { assigneeIds: [kim] });
      await done(expect, d, T.TaskDelete, { id: made.id }, `deleting Call back over ${d.surface}`);
      await taskHidden(expect, d, made.id, 'it leaves the Task page');
      expect.ok(!(await tasksWhere(h, expect, { field: 'title', op: 'is', value: 'Call back' }, { who: 'Sam' })).some((t) => t.id === made.id), 'it leaves the list');
      const hers = await done(expect, rest(h, 'Kim'), T.TaskList, { assigneeId: kim, limit: 500 }, "Kim's Tasks");
      expect.ok(!hers.tasks.some((t) => t.id === made.id), "and its assignee's Tasks");
      expect.ok((await tasksWhere(h, expect, { field: 'title', op: 'is', value: 'Call back' }, { who: 'Sam', trash: true })).some((t) => t.id === made.id && t.deletedAt !== null), 'it shows in the trash');
      await loggedBy(h, expect, made.id, 'Sam', 'the delete');
    }
  },
  'tasks.delete.ac2': async ({ h, expect }) => {
    const { p, tasks } = await rebuild30(h, expect);
    const d = rest(h, 'Sam');
    await done(expect, d, T.ProjectDelete, { id: p.id }, 'deleting the Project');
    await projectHidden(expect, d, p.id, 'the Project leaves the live Projects');
    expect.ok((await done(expect, d, T.ProjectList, { trash: true }, 'the trash')).projects.some((x) => x.id === p.id), 'the Project shows in the trash');
    const trashed = await tasksWhere(h, expect, { field: 'projectId', op: 'is', value: p.id }, { who: 'Sam', trash: true });
    expect.ok(tasks.every((t) => trashed.some((x) => x.id === t.id)), 'and its 30 Tasks');
    await taskHidden(expect, d, tasks[0]?.id ?? '', 'its Tasks leave the live Tasks');
  },
  'tasks.delete.ac3': async ({ h, expect }) => {
    const { p, tasks } = await rebuild30(h, expect);
    const d = rest(h, 'Sam');
    await done(expect, d, T.ProjectDelete, { id: p.id }, 'deleting the Project');
    await done(expect, d, T.ProjectRestore, { id: p.id }, 'restoring it');
    expect.equal((await getProject(expect, d, p.id, 'the Project is back')).deletedAt, null, 'the Project is back');
    const back = await tasksWhere(h, expect, { field: 'projectId', op: 'is', value: p.id }, { who: 'Sam' });
    expect.equal(
      back.map((t) => [t.id, t.statusId]).sort(),
      tasks.map((t) => [t.id, t.statusId]).sort(),
      'with its 30 Tasks in their statuses',
    );
  },
  'tasks.delete.ac4': async ({ h, expect }) => {
    const made = await task(h, expect, 'Call back');
    await withRole(h, 'Kim', without('tasks', ['delete']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, T.TaskDelete, { id: made.id }), `deleting Call back over ${d.surface}`);
    });
    expect.equal((await getTask(expect, rest(h, OWNER), made.id)).deletedAt, null, 'nothing changes');
  },
  'tasks.delete.ac5': async ({ h, expect }) => {
    const made = await task(h, expect, 'Call back');
    const d = rest(h, 'Sam');
    await done(expect, d, T.TaskDelete, { id: made.id }, 'deleting Call back');
    await done(expect, d, T.TaskDelete, { id: made.id }, 'deleting it again through REST');
    await taskHidden(expect, d, made.id, 'it stays in the trash');
  },
  'tasks.delete.ac6': async ({ h, expect }) => {
    const { p } = await rebuild30(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, T.ProjectDelete, { id: p.id }), 'the assistant deletes the Project');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the delete waits in the Approvals list');
    expect.equal((await getProject(expect, rest(h, 'Sam'), p.id)).deletedAt, null, 'the Project stays until someone approves');
  },
} satisfies Bindings;
