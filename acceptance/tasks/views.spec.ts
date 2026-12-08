// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  BIRCH_ADMIN, R, T, call, day, done, forbidden, fresh, lastEntry, mentions, only, project, refused, rest, statuses, task, undoLast, userId, withRole,
} from '../_support/crm.ts';
import type { Filter } from '../contracts/shared.ts';
import { at, getTask, instant, sinceMonday } from './helpers.ts';

const tagged = (tag: string): Filter => ({ field: 'tags', op: 'is', value: tag });
const tagOf = (what: string) => fresh(what).toLowerCase().replace(/\s+/g, '-');

async function rebuild(h: Harness, expect: Expect) {
  const p = await project(h, expect, 'Website rebuild', { memberIds: [userId(h, 'Kim')] });
  const list = await statuses(h, expect, undefined, p.id);
  const todo = list.get('To do') ?? '';
  const progress = list.get('In progress') ?? '';
  const design = await task(h, expect, 'Design home page', { projectId: p.id, statusId: todo });
  return { p, todo, progress, design };
}

const BOARD = ['projects.create', 'tasks.statuses.get', 'tasks.statuses.update', 'tasks.create', 'tasks.get'];

export const uses: BindingFile['uses'] = {
  'tasks.list.ac1': ['tasks.create'],
  'tasks.list.ac2': ['projects.create', 'tasks.create'],
  'tasks.list.ac3': ['tasks.create'],
  'tasks.list.ac4': ['tasks.create', 'records.followers.add'],
  'tasks.list.ac6': ['tasks.create'],
  'tasks.board.ac1': BOARD,
  'tasks.board.ac2': BOARD,
  'tasks.board.ac3': BOARD,
  'tasks.board.ac4': ['projects.create', 'tasks.create'],
  'tasks.board.ac5': BOARD,
  'tasks.board.ac6': [...BOARD, 'activity-log.undo'],
};

async function boardPage(h: Harness, who: string, projectId: string) {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', `tasks/projects/${projectId}`));
  const column = (name: string) => page.getByRole('region', { name }).or(page.getByRole('list', { name })).or(page.getByRole('group', { name })).first();
  const card = (name: string, title: string) => column(name).getByText(title, { exact: true }).first();
  return { page, column, card };
}

async function shows(locator: { waitFor(options: { state: 'visible'; timeout: number }): Promise<void> }, ms = 5_000): Promise<boolean> {
  return locator.waitFor({ state: 'visible', timeout: ms }).then(
    () => true,
    () => false,
  );
}

export default {
  'tasks.list.ac1': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    const tag = tagOf('mine');
    const overdue = await task(h, expect, 'Send invoice', { assigneeIds: [kim], dueAt: at(-1), tags: [tag] });
    const later = await task(h, expect, 'Call back', { assigneeIds: [kim], dueAt: at(3), tags: [tag] });
    const soon = await task(h, expect, 'Book kickoff', { assigneeIds: [kim], dueAt: at(1), tags: [tag] });
    const page = await done(
      expect,
      rest(h, 'Kim'),
      T.TaskList,
      { assigneeId: kim, filter: { all: [tagged(tag), { field: 'done', op: 'is', value: false }] }, sort: [{ field: 'dueAt', direction: 'asc' }], limit: 500 },
      "Kim opens 'My tasks'",
    );
    expect.equal(page.tasks.map((t) => t.id), [overdue.id, soon.id, later.id], 'the 3 show sorted by due date');
    expect.equal(page.tasks.map((t) => t.overdue), [true, false, false], 'with the overdue one marked');
  },
  'tasks.list.ac2': async ({ h, expect }) => {
    const tag = tagOf('priority');
    const [a, b] = [await project(h, expect, 'Website rebuild'), await project(h, expect, 'Brand refresh')];
    const highA = await task(h, expect, 'Design home page', { projectId: a.id, priority: 'high', tags: [tag] });
    await task(h, expect, 'Write copy', { projectId: a.id, priority: 'normal', tags: [tag] });
    const highB = await task(h, expect, 'New logo', { projectId: b.id, priority: 'high', tags: [tag] });
    await task(h, expect, 'Pick fonts', { projectId: b.id, priority: 'low', tags: [tag] });
    const page = await done(
      expect,
      rest(h, 'Sam'),
      T.TaskList,
      { filter: { all: [tagged(tag), { field: 'priority', op: 'is', value: 'high' }] }, groupBy: 'project', limit: 500 },
      'filtering by priority high, grouped by Project',
    );
    expect.equal(page.tasks.map((t) => t.id).sort(), [highA.id, highB.id].sort(), 'only high-priority Tasks show');
    const groups = (page.groups ?? []).map((g) => [g.key, g.taskIds]);
    expect.equal(
      groups.sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      [[a.id, [highA.id]], [b.id, [highB.id]]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      'grouped under their Projects',
    );
  },
  'tasks.list.ac3': async ({ h, expect }) => {
    const tag = tagOf('week');
    const monday = -sinceMonday();
    const inWeek = [];
    for (const offset of [monday, monday + 2, monday + 4, monday + 6]) inWeek.push(await task(h, expect, `Due ${day(offset)}`, { dueAt: at(offset, '09:30'), tags: [tag] }));
    const next = await task(h, expect, 'Due next week', { dueAt: at(monday + 8), tags: [tag] });
    const page = await done(
      expect,
      rest(h, 'Sam'),
      T.TaskList,
      { dueFrom: `${day(monday)}T00:00:00.000Z`, dueTo: `${day(monday + 7)}T00:00:00.000Z`, filter: tagged(tag), limit: 500 },
      'the calendar for this week',
    );
    expect.equal(page.tasks.map((t) => t.id).sort(), inWeek.map((t) => t.id).sort(), 'each Task due this week shows, and no other');
    for (const t of inWeek) expect.equal(instant(page.tasks.find((x) => x.id === t.id)?.dueAt), instant(t.dueAt), `${t.title} shows on its day`);
    expect.ok(!page.tasks.some((t) => t.id === next.id), "next week's Task does not show");
  },
  'tasks.list.ac4': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    const tag = tagOf('kim-view');
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await task(h, expect, `Task ${i + 1}`, { tags: [tag], ...(i < 2 ? { assigneeIds: [kim] } : {}) })).id);
    await done(expect, rest(h, 'Sam'), R.FollowersAdd, { recordId: ids[2] ?? '', userIds: [kim] }, 'Kim follows one');
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const page = await done(expect, rest(h, 'Kim'), T.TaskList, { filter: tagged(tag), limit: 500 }, 'Kim opens the Tasks list');
      expect.equal(page.tasks.map((t) => t.id).sort(), ids.slice(0, 3).sort(), 'exactly those 3 show');
      expect.equal(page.count, 3, 'and the count says 3');
    });
  },
  'tasks.list.ac5': async ({ h, expect }) => {
    const status = fresh('Waiting on parts');
    const outcome = await call(rest(h, 'Sam'), T.TaskList, { filter: { field: 'status', op: 'is', value: status } });
    const message = refused(expect, outcome, 'invalid_input', 'filtering by a status that does not exist', 'filter');
    mentions(expect, message, [status], 'the error names the status');
    expect.ok(!outcome.ok && outcome.status === 400, 'no server error');
  },
  'tasks.list.ac6': async ({ h, expect }) => {
    const tag = tagOf('both');
    const acme = await task(h, expect, 'Call back', { tags: [tag] });
    const birch = await task(h, expect, 'Call back', { tags: [tag] }, BIRCH_ADMIN, 'Birch');
    const page = await done(expect, rest(h, 'Admin of Harbor', 'Acme'), T.TaskList, { filter: tagged(tag), limit: 500 }, "Acme's Tasks list");
    expect.ok(page.tasks.some((t) => t.id === acme.id), "Acme's Tasks show");
    expect.ok(!page.tasks.some((t) => t.id === birch.id), "and only Acme's");
  },
  'tasks.board.ac1': async ({ h, expect }) => {
    const { p, progress, design } = await rebuild(h, expect);
    const sam = await boardPage(h, 'Sam', p.id);
    const kim = await boardPage(h, 'Kim', p.id);
    expect.ok(await shows(sam.card('To do', 'Design home page')), "the board shows 'Design home page' in 'To do'");
    await sam.card('To do', 'Design home page').dragTo(sam.column('In progress'));
    expect.ok(await shows(sam.card('In progress', 'Design home page')), "it shows in 'In progress' for Sam");
    expect.ok(await shows(kim.card('In progress', 'Design home page')), "and for Kim, viewing the same board");
    expect.equal((await getTask(expect, rest(h, 'Sam'), design.id)).statusId, progress, "the Task's status is 'In progress'");
    expect.equal((await lastEntry(h, design.id)).principalId, userId(h, 'Sam'), 'the Activity log names the User');
  },
  'tasks.board.ac2': async ({ h, expect }) => {
    const { p, progress, design } = await rebuild(h, expect);
    const sam = await boardPage(h, 'Sam', p.id);
    const card = sam.card('To do', 'Design home page');
    expect.ok(await shows(card), "the board shows 'Design home page' in 'To do'");
    await card.click({ button: 'right' }).catch(() => undefined);
    const menu = sam.page.getByRole('button', { name: /move/i }).first();
    expect.ok(await shows(menu), "its card has a move menu");
    await menu.click();
    await sam.page.getByRole('menuitem', { name: 'In progress' }).click();
    expect.ok(await shows(sam.card('In progress', 'Design home page')), 'it moves');
    expect.equal((await getTask(expect, rest(h, 'Sam'), design.id)).statusId, progress, "the Task's status is 'In progress'");
    const announced = await sam.page.locator('[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"]').allInnerTexts();
    expect.ok(announced.some((text) => /in progress/i.test(text)), `a screen reader announces the move: ${JSON.stringify(announced)}`);
  },
  'tasks.board.ac3': async ({ h, expect }) => {
    const { design, todo, progress } = await rebuild(h, expect);
    await withRole(h, 'Kim', only('tasks', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, T.TaskUpdate, { id: design.id, statusId: progress }), `moving it to 'In progress' over ${d.surface}`);
      }
    });
    expect.equal((await getTask(expect, rest(h, 'Sam'), design.id)).statusId, todo, "it stays in 'To do'");
  },
  'tasks.board.ac4': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    const p = await project(h, expect, 'Website rebuild', { memberIds: [kim] });
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await task(h, expect, `Page ${i + 1}`, { projectId: p.id, ...(i < 2 ? { assigneeIds: [kim] } : {}) })).id);
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const page = await done(expect, rest(h, 'Kim'), T.TaskList, { projectId: p.id, groupBy: 'status', limit: 500 }, 'Kim opens the board');
      expect.equal(page.tasks.map((t) => t.id).sort(), ids.slice(0, 2).sort(), "only Kim's 2 Tasks show");
      expect.equal((page.groups ?? []).flatMap((g) => g.taskIds).sort(), ids.slice(0, 2).sort(), 'in its columns too');
    });
  },
  'tasks.board.ac5': async ({ h, expect }) => {
    const { design, todo } = await rebuild(h, expect);
    const brand = await project(h, expect, 'Brand refresh');
    const theirs = await statuses(h, expect, [{ name: 'Brief', done: false }, { name: 'Shipped', done: true }], brand.id);
    const message = refused(expect, await call(rest(h, 'Sam'), T.TaskUpdate, { id: design.id, statusId: theirs.get('Brief') ?? '' }), 'invalid_input', "moving it to a status of 'Brand refresh'", 'statusId');
    mentions(expect, message, ['Brief'], 'the error names the status');
    expect.equal((await getTask(expect, rest(h, 'Sam'), design.id)).statusId, todo, 'nothing changes');
  },
  'tasks.board.ac6': async ({ h, expect }) => {
    const { design, todo, progress } = await rebuild(h, expect);
    const d = rest(h, 'Sam');
    await done(expect, d, T.TaskUpdate, { id: design.id, statusId: progress }, "moving it to 'In progress'");
    await undoLast(h, expect, d, design.id, 'undoing');
    expect.equal((await getTask(expect, d, design.id)).statusId, todo, "it is back in 'To do'");
  },
} satisfies Bindings;
