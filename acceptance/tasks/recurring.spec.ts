// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, T, call, day, done, forbidden, mentions, refused, rest, undoLast, userId, withRole, without } from '../_support/crm.ts';
import { countTitled, dateOf, daysToNext, onDay, passTo, tasksWhere, untilNext } from './helpers.ts';

async function entriesBy(h: Harness, since: Date): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE action LIKE 'tasks.recurrences.%' AND at >= $1", [since]);
  return Number(rows[0]?.n ?? 0);
}

const DAY = 86_400_000;

async function weekly(h: Harness, expect: Expect, who: string) {
  const first = onDay(h, daysToNext(h, 1), '12:00');
  const series = await done(
    expect,
    rest(h, 'Sam'),
    T.RecurrenceCreate,
    { title: 'Weekly report', assigneeIds: [userId(h, who)], recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: dateOf(first), startsAt: '09:00' } },
    'making Weekly report repeat every Monday',
  );
  return { series, first };
}

async function made(h: Harness, expect: Expect, seriesId: string) {
  const all = await tasksWhere(h, expect, { field: 'title', op: 'is', value: 'Weekly report' });
  return all.filter((t) => t.seriesId === seriesId).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

export const uses: BindingFile['uses'] = {
  'tasks.recurring.ac1': ['tasks.list'],
  'tasks.recurring.ac2': ['tasks.list'],
  'tasks.recurring.ac3': ['tasks.list'],
  'tasks.recurring.ac4': ['tasks.list'],
  'tasks.recurring.ac5': ['tasks.list', 'activity-log.undo'],
  'tasks.recurring.ac6': ['tasks.list'],
};

export default {
  'tasks.recurring.ac1': async ({ h, expect }) => {
    const { series, first } = await weekly(h, expect, 'Sam');
    expect.equal((await made(h, expect, series.id)).length, 0, 'no Task before the first Monday');
    await passTo(h, first);
    const one = await made(h, expect, series.id);
    expect.equal(one.length, 1, 'the first Monday makes a Weekly report Task linked to the series');
    await passTo(h, first + 7 * DAY);
    const two = await made(h, expect, series.id);
    expect.equal(two.length, 2, 'the next Monday makes another');
    expect.ok(two.every((t) => t.assigneeIds.length === 1 && t.assigneeIds[0] === userId(h, 'Sam')), "each is Sam's");
  },
  'tasks.recurring.ac2': async ({ h, expect }) => {
    const { series, first } = await weekly(h, expect, 'Sam');
    await passTo(h, first);
    await passTo(h, first + 2 * DAY);
    await done(expect, rest(h, 'Sam'), T.RecurrenceUpdate, { id: series.id, assigneeIds: [userId(h, 'Kim')] }, "changing the series' assignee to Kim on Wednesday");
    await passTo(h, first + 7 * DAY);
    const tasks = await made(h, expect, series.id);
    expect.equal(tasks.length, 2, 'two Mondays made two Tasks');
    expect.equal(tasks.map((t) => t.assigneeIds), [[userId(h, 'Sam')], [userId(h, 'Kim')]], "the earlier one stays Sam's and next Monday's is Kim's");
  },
  'tasks.recurring.ac3': async ({ h, expect }) => {
    const since = new Date();
    const before = await countTitled(h, expect, 'Monthly invoice run');
    const start = day(10);
    const outcome = await call(rest(h, 'Sam'), T.RecurrenceCreate, {
      title: 'Monthly invoice run',
      assigneeIds: [userId(h, 'Sam')],
      recurrence: { rule: 'FREQ=MONTHLY;BYMONTHDAY=1', timeZone: 'Europe/London', startsOn: start },
      endsOn: day(3),
    });
    const message = refused(expect, outcome, 'invalid_input', 'a monthly repeat ending before its start', 'endsOn');
    mentions(expect, message, ['end'], 'the error names the end date');
    expect.equal([await countTitled(h, expect, 'Monthly invoice run'), await entriesBy(h, since)], [before, 0], 'nothing is saved');
  },
  'tasks.recurring.ac4': async ({ h, expect }) => {
    const since = new Date();
    const before = await countTitled(h, expect, 'Weekly report');
    await withRole(h, 'Kim', without('tasks', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        const outcome = await call(d, T.RecurrenceCreate, {
          title: 'Weekly report',
          assigneeIds: [userId(h, 'Sam')],
          recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: day(untilNext(1)) },
        });
        forbidden(expect, outcome, `making Weekly report repeat over ${d.surface}`);
      }
    });
    expect.equal([await countTitled(h, expect, 'Weekly report'), await entriesBy(h, since)], [before, 0], 'nothing is saved');
  },
  'tasks.recurring.ac5': async ({ h, expect }) => {
    const { series, first } = await weekly(h, expect, 'Sam');
    await passTo(h, first);
    expect.equal((await made(h, expect, series.id)).length, 1, 'the first Monday makes one Task');
    const sam = rest(h, 'Sam');
    await passTo(h, first + DAY);
    await done(expect, sam, T.RecurrenceUpdate, { id: series.id, active: false }, 'stopping the series on Tuesday');
    await passTo(h, first + 10 * DAY);
    expect.equal((await made(h, expect, series.id)).length, 1, 'nothing is made while it is stopped');
    await undoLast(h, expect, sam, series.id, 'undoing the stop on Thursday');
    expect.equal((await made(h, expect, series.id)).length, 1, 'no missed Task is created');
    await passTo(h, first + 14 * DAY);
    expect.equal((await made(h, expect, series.id)).length, 2, 'the series runs again from the next Monday');
  },
  'tasks.recurring.ac6': async ({ h, expect }) => {
    const { series, first } = await weekly(h, expect, 'Sam');
    for (let week = 0; week < 3; week++) await passTo(h, first + week * 7 * DAY);
    const past = await made(h, expect, series.id);
    expect.equal(past.length, 3, 'three Mondays made three Tasks');
    await done(expect, rest(h, OWNER), T.RecurrenceDelete, { id: series.id }, 'deleting the series');
    await passTo(h, first + 3 * 7 * DAY);
    const after = await made(h, expect, series.id);
    expect.equal(after.map((t) => t.id).sort(), past.map((t) => t.id).sort(), 'no more are created, and the 3 past Tasks stay');
  },
} satisfies Bindings;

