// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, BIRCH_ADMIN, C, MISSING, R, T, ada, call, day, done, forbidden, loggedBy, loggedByAssistant, mentions, northwind, project, refused, rest, sameRefusal, task,
  undoLast, userId, withRole, without,
} from '../_support/crm.ts';
import { countNamed, getProject, getTask, projectHidden, taskHidden } from './helpers.ts';

const OTHER = 'Acme User';

async function samsRebuild(h: Harness, expect: Expect) {
  const [sam, kim] = [userId(h, 'Sam'), userId(h, 'Kim')];
  const p = await project(h, expect, 'Website rebuild', { ownerId: sam, memberIds: [sam, kim] }, 'Sam');
  const a = await ada(h, expect);
  const t = await task(h, expect, 'Design home page', { projectId: p.id, recordIds: [a.id] }, 'Sam');
  return { p, t, a };
}

export const uses: BindingFile['uses'] = {
  'tasks.project.create.ac1': ['companies.create', 'tasks.create', 'projects.get', 'projects.list', 'companies.list', 'companies.delete'],
  'tasks.project.create.ac2': ['projects.list'],
  'tasks.project.create.ac3': ['projects.list'],
  'tasks.project.create.ac4': ['projects.get'],
  'tasks.project.create.ac5': ['projects.get'],
  'tasks.project.create.ac6': ['tasks.create', 'projects.get'],
  'tasks.project.create.ac7': ['projects.get', 'projects.list', 'activity-log.undo'],
  'tasks.project.private.ac1': ['projects.create', 'tasks.create', 'contacts.create', 'projects.get', 'projects.list', 'tasks.get', 'tasks.list', 'search.query', 'records.timeline.list'],
  'tasks.project.private.ac2': ['projects.create', 'tasks.create', 'contacts.create', 'tasks.get'],
  'tasks.project.private.ac3': ['projects.create', 'tasks.create', 'contacts.create', 'projects.get'],
  'tasks.project.private.ac4': ['projects.create', 'tasks.create', 'contacts.create', 'tasks.update', 'projects.get'],
  'tasks.project.private.ac5': ['tasks.create', 'tasks.get'],
  'tasks.project.private.ac6': ['projects.create', 'tasks.create', 'contacts.create', 'projects.get', 'activity-log.undo'],
};

export default {
  'tasks.project.create.ac1': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const callBack = await task(h, expect, 'Call back');
    const [sam, kim] = [userId(h, 'Sam'), userId(h, 'Kim')];
    const d = rest(h, 'Sam');
    const p = await done(expect, d, T.ProjectCreate, { name: 'Website rebuild', recordId: n.id, ownerId: sam, memberIds: [kim] }, 'creating Website rebuild for Northwind');
    expect.equal([p.recordId, p.ownerId, p.memberIds.includes(kim)], [n.id, sam, true], 'for Northwind, owned by Sam, with Kim as a member');
    await loggedBy(h, expect, p.id, 'Sam', 'creating the Project');
    await done(expect, d, T.TaskUpdate, { id: callBack.id, projectId: p.id }, 'moving Call back into it');
    const forNorthwind = (await done(expect, d, T.ProjectList, {}, 'the Projects')).projects.filter((x) => x.recordId === n.id);
    expect.equal(forNorthwind.map((x) => [x.id, x.progress.total]), [[p.id, 1]], "the Project shows on Northwind's page with 1 Task");
  },
  'tasks.project.create.ac2': async ({ h, expect }) => {
    const before = await countNamed(h, expect, 'Website rebuild');
    await withRole(h, 'Kim', without('projects', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, T.ProjectCreate, { name: 'Website rebuild' }), `creating it over ${d.surface}`);
    });
    expect.equal(await countNamed(h, expect, 'Website rebuild'), before, 'nothing is written');
  },
  'tasks.project.create.ac3': async ({ h, expect }) => {
    const before = await countNamed(h, expect, 'Website rebuild');
    const message = refused(expect, await call(rest(h, 'Sam'), T.ProjectCreate, { name: 'Website rebuild', startOn: day(10), dueOn: day(5) }), 'invalid_input', 'due before it starts', 'dueOn');
    mentions(expect, message, [day(10), day(5)], 'the error names the dates');
    expect.equal(await countNamed(h, expect, 'Website rebuild'), before, 'nothing is written');
  },
  'tasks.project.create.ac4': async ({ h, expect }) => {
    const p = await project(h, expect, 'Website rebuild', { memberIds: [userId(h, 'Sam')] });
    const message = refused(expect, await call(rest(h, 'Sam'), T.ProjectUpdate, { id: p.id, memberIds: [userId(h, 'Sam'), userId(h, 'Lee')] }), 'invalid_input', 'adding Lee', 'memberIds');
    mentions(expect, message, ['Lee'], 'the error names Lee');
    expect.equal((await getProject(expect, rest(h, 'Sam'), p.id)).memberIds, [userId(h, 'Sam')], 'nothing changes');
  },
  'tasks.project.create.ac5': async ({ h, expect }) => {
    const p = await project(h, expect, 'Website rebuild');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, T.ProjectGet, { id: p.id }), await call(birch, T.ProjectGet, { id: MISSING }), 'the Admin of Birch fetches it');
  },
  'tasks.project.create.ac6': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const mcp = assistant.driver('mcp');
    const p = await done(expect, mcp, T.ProjectCreate, { name: 'Website rebuild' }, 'the assistant creates the Project');
    for (let i = 0; i < 5; i++) await done(expect, mcp, T.TaskCreate, { title: `Page ${i + 1}`, projectId: p.id }, `and Task ${i + 1}`);
    expect.equal((await getProject(expect, rest(h, 'Sam'), p.id)).progress.total, 5, 'the Project exists with its 5 Tasks');
    await loggedByAssistant(h, expect, p.id, assistant.grant.id, 'Sam', 'the create');
  },
  'tasks.project.create.ac7': async ({ h, expect }) => {
    const d = rest(h, 'Sam');
    const p = await done(expect, d, T.ProjectCreate, { name: 'Website rebuild' }, 'creating it');
    await undoLast(h, expect, d, p.id, 'undoing');
    await projectHidden(expect, d, p.id, 'it leaves the live Projects');
    expect.ok((await done(expect, d, T.ProjectList, { trash: true }, 'the trash')).projects.some((x) => x.id === p.id), 'it moves to the trash');
  },
  'tasks.project.private.ac1': async ({ h, expect }) => {
    const { p, t, a } = await samsRebuild(h, expect);
    await done(expect, rest(h, 'Sam'), T.ProjectUpdate, { id: p.id, private: true }, 'Sam makes it private');
    for (const who of ['Sam', 'Kim', ADMIN]) {
      await getProject(expect, rest(h, who), p.id, `${who} sees the Project`);
      await getTask(expect, rest(h, who), t.id, `${who} sees its Task`);
    }
    const other = rest(h, OTHER);
    await projectHidden(expect, other, p.id, 'another User does not find the Project through REST');
    await taskHidden(expect, other, t.id, 'nor its Task');
    const listed = await done(expect, other, T.TaskList, { filter: { field: 'title', op: 'is', value: 'Design home page' }, limit: 500 }, 'their Tasks list');
    expect.ok(!listed.tasks.some((x) => x.id === t.id), 'nor in lists');
    expect.ok(!(await done(expect, other, T.ProjectList, {}, 'their Projects')).projects.some((x) => x.id === p.id), 'nor among Projects');
    const hits = (await done(expect, other, C.SearchQuery, { q: 'Website rebuild' }, 'their search')).hits.map((x) => x.id);
    expect.ok(!hits.includes(p.id) && !hits.includes(t.id), 'nor in search');
    const timeline = await done(expect, other, R.TimelineList, { recordId: a.id, types: ['task'] }, "Ada's page");
    expect.ok(!timeline.entries.some((e) => e.refId === t.id), "nor on Records' pages");
    const mcp = h.assistant(OTHER, { subAccount: 'Acme' }).driver('mcp');
    expect.refused(await call(mcp, T.TaskGet, { id: t.id }), 'not_found', 'nor through MCP');
  },
  'tasks.project.private.ac2': async ({ h, expect }) => {
    const { p, t } = await samsRebuild(h, expect);
    await done(expect, rest(h, 'Sam'), T.ProjectUpdate, { id: p.id, private: true }, 'Sam makes it private');
    const other = rest(h, OTHER);
    sameRefusal(expect, await call(other, T.TaskGet, { id: t.id }), await call(other, T.TaskGet, { id: MISSING }), 'a non-member opens one of its Tasks through REST');
  },
  'tasks.project.private.ac3': async ({ h, expect }) => {
    const { p } = await samsRebuild(h, expect);
    await done(expect, rest(h, 'Sam'), T.ProjectUpdate, { id: p.id, private: true }, 'Sam makes it private');
    for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, T.ProjectUpdate, { id: p.id, private: false }), `Kim makes it public over ${d.surface}`);
    expect.equal((await getProject(expect, rest(h, 'Sam'), p.id)).private, true, 'it stays private');
  },
  'tasks.project.private.ac4': async ({ h, expect }) => {
    const { p, t } = await samsRebuild(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, T.ProjectUpdate, { id: p.id, private: true }, 'Sam makes it private');
    await projectHidden(expect, rest(h, OTHER), p.id, 'before, the User does not see it');
    await done(expect, sam, T.TaskUpdate, { id: t.id, assigneeIds: [userId(h, OTHER)] }, "Sam assigns one of its Tasks to Acme's User role");
    const seen = await getProject(expect, rest(h, OTHER), p.id, 'that User opens the Project');
    expect.ok(seen.memberIds.includes(userId(h, OTHER)), 'that User becomes a member and sees the Project');
  },
  'tasks.project.private.ac5': async ({ h, expect }) => {
    const callBack = await task(h, expect, 'Call back', {}, 'Sam');
    const message = refused(expect, await call(rest(h, 'Sam'), T.ProjectUpdate, { id: callBack.id, private: true }), 'invalid_input', "making 'Call back' private", 'id');
    mentions(expect, message, ['Project'], 'the error says only Projects can be private');
    await getTask(expect, rest(h, OTHER), callBack.id, 'nothing changes: others still see it');
  },
  'tasks.project.private.ac6': async ({ h, expect }) => {
    const { p } = await samsRebuild(h, expect);
    const sam = rest(h, 'Sam');
    await getProject(expect, rest(h, OTHER), p.id, 'before, the User sees it');
    await done(expect, sam, T.ProjectUpdate, { id: p.id, private: true }, 'Sam makes it private');
    await undoLast(h, expect, sam, p.id, 'Sam undoes it');
    expect.equal((await getProject(expect, rest(h, OTHER), p.id, 'the User sees it again')).private, false, 'every User who could see it before sees it again');
  },
} satisfies Bindings;
