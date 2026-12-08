// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { OWNER, T, call, done, forbidden, mentions, only, refused, rest, task, userId, withRole } from '../_support/crm.ts';
import { at, getTask, notices, onDay, passTo } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'tasks.reminder.ac1': ['tasks.create', 'notifications.list'],
  'tasks.reminder.ac2': ['tasks.create', 'tasks.update', 'notifications.list'],
  'tasks.reminder.ac3': ['tasks.create', 'tasks.complete', 'notifications.list'],
  'tasks.reminder.ac4': ['tasks.create', 'tasks.get'],
  'tasks.reminder.ac5': ['tasks.create', 'tasks.get'],
};

export default {
  'tasks.reminder.ac1': async ({ h, expect }) => {
    const made = await task(h, expect, 'Call back', { dueAt: new Date(onDay(h, 1, '10:00')).toISOString(), assigneeIds: [userId(h, 'Kim')] });
    await done(expect, rest(h, 'Sam'), T.RemindersSet, { id: made.id, reminders: [{ minutesBefore: 60 }] }, 'a reminder an hour before');
    const before = await notices(h, expect, 'Kim', made.id);
    await passTo(h, onDay(h, 1, '08:50'));
    expect.equal(await notices(h, expect, 'Kim', made.id), before, 'nothing before 09:00');
    await passTo(h, onDay(h, 0, '09:05'));
    expect.equal(await notices(h, expect, 'Kim', made.id), before + 1, "at 09:00 Kim gets a Notification about 'Call back'");
  },
  'tasks.reminder.ac2': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const made = await task(h, expect, 'Call back', { dueAt: new Date(onDay(h, 1, '10:00')).toISOString(), assigneeIds: [userId(h, 'Kim')] });
    await done(expect, sam, T.RemindersSet, { id: made.id, reminders: [{ minutesBefore: 60 }] }, 'a reminder an hour before');
    await passTo(h, onDay(h, 1, '08:00'));
    const due = new Date(onDay(h, 0, '15:00')).toISOString();
    await done(expect, sam, T.TaskUpdate, { id: made.id, dueAt: due }, 'moving the due time to 15:00 before 09:00');
    expect.equal((await getTask(expect, sam, made.id)).reminders, [{ minutesBefore: 60 }], 'the reminder moves with the due time');
    const before = await notices(h, expect, 'Kim', made.id);
    await passTo(h, onDay(h, 0, '13:55'));
    expect.equal(await notices(h, expect, 'Kim', made.id), before, 'no reminder at 09:00 nor before 14:00');
    await passTo(h, onDay(h, 0, '14:05'));
    expect.equal(await notices(h, expect, 'Kim', made.id), before + 1, 'the reminder comes at 14:00 instead');
  },
  'tasks.reminder.ac3': async ({ h, expect }) => {
    const made = await task(h, expect, 'Call back', { dueAt: new Date(onDay(h, 1, '10:00')).toISOString(), assigneeIds: [userId(h, 'Kim')] });
    await done(expect, rest(h, 'Sam'), T.RemindersSet, { id: made.id, reminders: [{ minutesBefore: 60 }] }, 'a reminder at 09:00');
    await passTo(h, onDay(h, 1, '08:30'));
    await done(expect, rest(h, 'Kim'), T.TaskComplete, { id: made.id }, "Kim marks 'Call back' done at 08:30");
    const before = await notices(h, expect, 'Kim', made.id);
    await passTo(h, onDay(h, 0, '09:30'));
    expect.equal(await notices(h, expect, 'Kim', made.id), before, 'no reminder is sent');
  },
  'tasks.reminder.ac4': async ({ h, expect }) => {
    const made = await task(h, expect, 'Call back', { dueAt: at(1) });
    await withRole(h, 'Kim', only('tasks', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, T.RemindersSet, { id: made.id, reminders: [{ minutesBefore: 60 }] }), `adding a reminder over ${d.surface}`);
      }
    });
    expect.equal((await getTask(expect, rest(h, OWNER), made.id)).reminders, [], 'nothing changes');
  },
  'tasks.reminder.ac5': async ({ h, expect }) => {
    const made = await task(h, expect, 'Call back');
    const d = rest(h, 'Sam');
    const message = refused(expect, await call(d, T.RemindersSet, { id: made.id, reminders: [{ minutesBefore: 60 }] }), 'invalid_input', 'a reminder on a Task with no due date', 'reminders');
    mentions(expect, message, ['due date'], 'the error says a due date is needed');
    expect.equal((await getTask(expect, d, made.id)).reminders, [], 'nothing is saved');
  },
} satisfies Bindings;
