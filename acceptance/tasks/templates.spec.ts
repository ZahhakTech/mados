// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  OWNER, T, call, day, done, mentions, project, rest, task, undoLast, userId, withRole, without,
} from '../_support/crm.ts';
import { account } from '../_support/platform.ts';
import { S, copyIn, item, waitPush } from '../_support/setup.ts';
import type { Out } from '../contracts/shared.ts';
import { countNamed, projectHidden, taskHidden, untilNext } from './helpers.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { northwind } from '../_support/crm.ts';

const DAYS = [1, 2, 3, 5, 7, 9, 11, 14];
const ROLE = 'account manager';

async function onboarding(h: Harness, expect: Expect): Promise<Out<typeof T.TemplateCreate>> {
  const sam = userId(h, 'Sam');
  const start = day(0);
  const source = await project(h, expect, 'Onboarding source', { startOn: start }, 'Sam');
  for (const [i, offset] of DAYS.entries()) {
    await task(h, expect, `Onboarding step ${i + 1}`, { projectId: source.id, dueAt: `${day(offset)}T09:00:00.000Z`, ...(i % 2 === 0 ? { assigneeIds: [sam] } : {}) }, 'Sam');
  }
  return done(expect, rest(h, 'Sam'), T.TemplateCreate, { projectId: source.id, name: 'Client onboarding', roles: { [sam]: ROLE } }, "saving 'Client onboarding'");
}

const SOURCE = ['projects.create', 'tasks.create'];

export const uses: BindingFile['uses'] = {
  'tasks.project.template.ac1': SOURCE,
  'tasks.project.template.ac2': [...SOURCE, 'projects.list'],
  'tasks.project.template.ac3': [...SOURCE, 'projects.list'],
  'tasks.project.template.ac6': [...SOURCE, 'projects.get', 'tasks.get', 'activity-log.undo'],
  'tasks.project.template.ac4': ['shared-items.create', 'shared-items.link', 'shared-items.get', 'shared-items.publish', 'shared-items.pushes.get', 'tasks.list'],
  'tasks.project.template.ac5': [...SOURCE, ...ASK_TOOLS, 'projects.templates.create', 'projects.list', 'companies.create'],
};

function sharedOnboarding(n: number) {
  return {
    name: 'Client onboarding',
    roles: [ROLE],
    tasks: Array.from({ length: n }, (_, i) => ({ title: `Onboarding step ${i + 1}`, dueAfterDays: i + 1, role: i % 2 === 0 ? ROLE : null, parent: null, waitsOn: [], status: 'To do' })),
  };
}


export default {
  'tasks.project.template.ac4': async ({ h, expect }) => {
    const harbor = account(h, OWNER);
    const made = await done(expect, harbor, S.SharedItemCreate, { kind: 'project-template', name: `Client onboarding ${Date.now()}`, definition: sharedOnboarding(8) }, "Harbor's 'Client onboarding'");
    const linked = (await done(expect, harbor, S.SharedItemLink, { id: made.id, subAccountIds: [h.world.subAccount('Acme').id] }, "linking it to Acme")).item;
    const templateId = copyIn(h, linked, 'Acme').objectId;
    const sam = rest(h, 'Sam');
    const from = (name: string) => done(expect, sam, T.CreateFromTemplate, { templateId, name, startOn: day(0), assignees: { [ROLE]: userId(h, 'Sam') } }, `Acme creating '${name}' from it`);
    const first = await from('Acme onboarding');
    expect.equal(first.tasks.length, 8, 'the Project starts with 8 Tasks');
    const published = await done(expect, harbor, S.SharedItemPublish, { id: made.id, definition: sharedOnboarding(9) }, 'Harbor publishes a version with a ninth Task');
    if (published.push) await waitPush(h, expect, published.push.id);
    await item(h, expect, made.id);
    const second = await from('Acme onboarding 2');
    expect.equal(second.tasks.length, 9, "Acme's template has 9 Tasks");
    const still = await done(expect, sam, T.TaskList, { projectId: first.project.id, limit: 100 }, "listing the existing Project's Tasks");
    expect.equal(still.tasks.length, 8, 'and the existing Project still has 8');
  },
  'tasks.project.template.ac1': async ({ h, expect }) => {
    const template = await onboarding(h, expect);
    expect.equal([template.tasks.length, template.roles], [8, [ROLE]], 'the template has 8 Tasks and the account manager role');
    expect.equal(template.tasks.map((t) => t.dueAfterDays), DAYS, 'due 1 to 14 days after the start');
    const monday = day(untilNext(1));
    const sam = userId(h, 'Sam');
    const made = await done(
      expect,
      rest(h, 'Sam'),
      T.CreateFromTemplate,
      { templateId: template.id, name: 'Northwind onboarding', startOn: monday, assignees: { [ROLE]: sam } },
      'creating a Project from it starting Monday',
    );
    expect.equal(made.tasks.length, 8, '8 Tasks exist');
    const offset = untilNext(1);
    expect.equal(made.tasks.map((t) => t.dueAt?.slice(0, 10)).sort(), DAYS.map((d) => day(offset + d)).sort(), 'with due dates from Tuesday to two weeks on');
    for (const spec of template.tasks) {
      const real = made.tasks.find((t) => t.title === spec.title);
      expect.equal(real?.assigneeIds ?? null, spec.role === ROLE ? [sam] : [], `${spec.title}: Sam is assigned where the template says`);
    }
  },
  'tasks.project.template.ac2': async ({ h, expect }) => {
    const template = await onboarding(h, expect);
    const before = await countNamed(h, expect, 'Northwind onboarding');
    await withRole(h, 'Kim', without('projects', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        const outcome = await call(d, T.CreateFromTemplate, { templateId: template.id, name: 'Northwind onboarding', startOn: day(untilNext(1)), assignees: { [ROLE]: userId(h, 'Sam') } });
        expect.refused(outcome, 'forbidden', `creating a Project from it over ${d.surface}`);
      }
    });
    expect.equal(await countNamed(h, expect, 'Northwind onboarding'), before, 'nothing is written');
  },
  'tasks.project.template.ac3': async ({ h, expect }) => {
    const template = await onboarding(h, expect);
    const before = await countNamed(h, expect, 'Northwind onboarding');
    await done(expect, rest(h, 'Sam'), T.CreateFromTemplate, { templateId: template.id, name: 'Northwind onboarding', assignees: { [ROLE]: userId(h, 'Sam') } }, 'no start date');
    expect.equal(await countNamed(h, expect, 'Northwind onboarding'), before + 1, 'the Project is made');
  },
  'tasks.project.template.ac6': async ({ h, expect }) => {
    const template = await onboarding(h, expect);
    const sam = rest(h, 'Sam');
    const made = await done(expect, sam, T.CreateFromTemplate, { templateId: template.id, name: 'Northwind onboarding', startOn: day(untilNext(1)), assignees: { [ROLE]: userId(h, 'Sam') } }, 'creating a Project from it');
    await undoLast(h, expect, sam, made.project.id, 'undoing');
    await projectHidden(expect, sam, made.project.id, 'the Project moves to the trash');
    for (const t of made.tasks) await taskHidden(expect, sam, t.id, `${t.title} moves to the trash with it`);
  },
  'tasks.project.template.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const template = await onboarding(h, expect);
    const n = await northwind(h, expect);
    const name = `Northwind onboarding ${Date.now().toString(36)}`;
    const monday = day(untilNext(1));
    const asked = await askFor(h, expect, 'Acme Admin', "Set up onboarding for Northwind from 'Client onboarding'", [
      { tool: 'projects.create-from-template', input: { templateId: template.id, name, startOn: monday, assignees: { [ROLE]: userId(h, 'Sam') }, recordId: n.id } },
    ]);
    const card = cardOf(expect, asked, 'projects.create-from-template', 'the onboarding Project');
    const shown = `${card.summary} ${JSON.stringify(card.input)}`;
    mentions(expect, shown, [name], 'the card lists the Project');
    const dates = DAYS.map((d) => day(untilNext(1) + d));
    const titles = DAYS.map((_, i) => `Onboarding step ${i + 1}`);
    expect.ok(titles.every((t) => shown.includes(t)) && dates.every((d) => shown.includes(d)), `and its 8 Tasks with dates: ${shown.slice(0, 500)}`);
    expect.equal(await countNamed(h, expect, name), 0, 'nothing is created until the Admin confirms the card');
  },
} satisfies Bindings;
