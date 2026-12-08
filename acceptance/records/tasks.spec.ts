// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { R, ada, call, contactRights, done, entries, forbidden, mentions, northwind, notified, refused, rest, userId, withRole } from '../_support/crm.ts';

const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

export const uses: BindingFile['uses'] = {
  'records.task.add.ac1': ['records.timeline.list', 'tasks.list', 'notifications.list', 'contacts.create'],
  'records.task.add.ac2': ['contacts.create'],
  'records.task.add.ac3': ['contacts.create'],
  'records.task.add.ac4': ['records.timeline.list', 'tasks.list', 'companies.create'],
};

export default {
  'records.task.add.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      const task = await done(expect, d, R.TaskCreate, { title: 'Call back', recordIds: [a.id], assigneeIds: [userId(h, 'Kim')], dueAt: tomorrow() }, `adding the Task over ${d.surface}`);
      const timeline = await done(expect, rest(h, 'Sam'), R.TimelineList, { recordId: a.id, types: ['task'] }, "reading Ada's timeline");
      expect.ok(timeline.entries.some((e) => e.refId === task.id), "the Task shows on Ada's timeline");
      const kims = await done(expect, rest(h, 'Kim'), R.TaskList, { assigneeId: userId(h, 'Kim') }, "reading Kim's Tasks");
      expect.ok(kims.tasks.some((t) => t.id === task.id), "the Task shows in Kim's Tasks");
      expect.ok((await notified(h, expect, 'Kim', task.id)) + (await notified(h, expect, 'Kim', a.id)) > 0, 'Kim gets a Notification');
    }
  },
  'records.task.add.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const logged = (await entries(h, a.id)).length;
    await withRole(h, 'Kim', { rights: contactRights(['create'], 'tasks') }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.TaskCreate, { title: 'Call back', recordIds: [a.id] }), `over ${d.surface}`);
    });
    expect.equal((await entries(h, a.id)).length, logged, 'nothing is written');
  },
  'records.task.add.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), R.TaskCreate, { title: 'Call back', recordIds: [a.id], assigneeIds: [userId(h, 'Lee')] }), 'invalid_input', 'assigning Lee', 'assigneeIds');
    mentions(expect, message, ['Lee'], 'the error names Lee');
    expect.equal((await entries(h, a.id)).length, 1, 'nothing is written beyond adding Ada');
  },
  'records.task.add.ac4': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const task = await done(expect, rest(h, 'Sam'), R.TaskCreate, { title: 'Renewal call', recordIds: [n.id], assigneeIds: [userId(h, 'Sam')], dueAt: tomorrow() }, 'adding the Task to Northwind');
    const timeline = await done(expect, rest(h, 'Sam'), R.TimelineList, { recordId: n.id, types: ['task'] }, "reading Northwind's timeline");
    expect.ok(timeline.entries.some((e) => e.refId === task.id), "the Task shows on Northwind's timeline");
    const sams = await done(expect, rest(h, 'Sam'), R.TaskList, { assigneeId: userId(h, 'Sam') }, "reading Sam's Tasks");
    expect.ok(sams.tasks.some((t) => t.id === task.id), "and in Sam's Tasks");
  },
} satisfies Bindings;
