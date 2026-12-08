// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as T from '../contracts/tasks.ts';
import { ADMIN, AWAY_TOOLS, ada, away, done, enrol, key, live, manual, rest, settle, skipped, userId, addTag, type Step } from '../_support/workflows.ts';
import { ATTENTION, CORE, byWorkflow, lostRight } from './helpers-actions-a.ts';

const KIM = 'Kim';
const SAM = 'Sam';

function task(assignee: Extract<Step, { kind: 'task' }>['assignee'], title = 'Call {{record.firstName}}'): Step {
  return { id: key('task'), kind: 'task', title, assignee, dueIn: { amount: 2, unit: 'days' } };
}

async function tasksOn(h: Harness, expect: Expect, recordId: string, who = ADMIN) {
  const list = await done(expect, rest(h, who), T.TaskList, { filter: { field: 'recordIds', op: 'is', value: recordId } }, 'listing the Tasks on the Record');
  return list.tasks.filter((t) => t.recordIds.includes(recordId));
}

const TOOLS = [...CORE, 'tasks.list'];

export const uses: BindingFile['uses'] = {
  'workflows.action.task.ac1': TOOLS,
  'workflows.action.task.ac2': [...TOOLS, ...ATTENTION],
  'workflows.action.task.ac3': [...TOOLS, ...ATTENTION, ...AWAY_TOOLS],
  'workflows.action.task.ac4': [...TOOLS, 'tasks.complete', 'records.tags.add'],
};

export default {
  'workflows.action.task.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, KIM) });
    const w = await live(h, expect, 'New enquiry', manual([task('owner')]));
    const started = await enrol(h, expect, w.id, a.id);
    await settle(h, expect, started.id);
    const made = await tasksOn(h, expect, a.id, KIM);
    expect.equal(made.map((t) => t.title), ['Call Ada'], "Ada has the Task 'Call Ada'");
    const t = made[0];
    if (!t) return;
    expect.equal(t.assigneeIds, [userId(h, KIM)], 'assigned to Kim, her owner');
    const due = Date.parse(t.dueAt ?? '') - Date.parse(started.startedAt);
    expect.ok(Math.abs(due - 2 * 86_400_000) < 3_600_000, `due in 2 days (${due} ms after the Enrollment started)`);
    await byWorkflow(h, expect, [t.id, a.id], w.id, SAM, 'the Task');
  },

  'workflows.action.task.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, KIM) });
    const step = task('owner');
    await lostRight(h, expect, { name: 'New enquiry', definition: manual([step]), recordId: a.id, module: 'tasks', action: 'create', stepId: step.id }, async () => {
      expect.equal((await tasksOn(h, expect, a.id)).length, 0, 'no Task is created');
    });
  },

  'workflows.action.task.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const step = task({ userId: userId(h, SAM) });
    const w = await live(h, expect, 'New enquiry', manual([step]), { who: KIM });
    await away(h, SAM, async () => {
      const started = await enrol(h, expect, w.id, a.id, { who: KIM });
      const e = await settle(h, expect, started.id, undefined, 'the step to stop', KIM);
      skipped(expect, e, step.id, [], 'a Task for Sam, who was removed from Acme');
      expect.equal((await tasksOn(h, expect, a.id)).length, 0, 'no Task is created');
    });
  },

  'workflows.action.task.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, KIM) });
    const after = { ...addTag('called'), next: null } as Step;
    const step = task('owner');
    const waitDone: Step = {
      id: key('wait'),
      kind: 'wait',
      event: { kind: 'task-completed', within: { amount: 7, unit: 'days' } },
      branches: [
        { id: 'happened', next: after.id },
        { id: 'timed-out', next: null },
      ],
    };
    const w = await live(h, expect, 'New enquiry', manual([step, waitDone, after]));
    const started = await enrol(h, expect, w.id, a.id);
    await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'event', "Ada to wait for her Task");
    const t = (await tasksOn(h, expect, a.id, KIM))[0];
    if (!t) throw new Error('the Task was not created');
    await done(expect, rest(h, KIM), T.TaskComplete, { id: t.id }, "Kim completes 'Call Ada'");
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada to move on');
    expect.equal(e.log.filter((l) => l.stepId === waitDone.id).at(-1)?.branch, 'happened', 'Ada moves to the next step');
    expect.equal(e.log.filter((l) => l.stepId === after.id).at(-1)?.outcome, 'done', 'the next step runs');
  },
} satisfies Bindings;
