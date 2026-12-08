// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN,
  AWAY_TOOLS,
  CAST_TOOLS,
  RUN_TOOLS,
  ada,
  away,
  bob,
  cast,
  getContact,
  key,
  live,
  manual,
  rest,
  run,
  stepLog,
  skipped,
  userId,
  type Step,
} from '../_support/workflows.ts';
import { runAs } from './helpers-actions-b.ts';
import { lostRight } from './helpers-actions-a.ts';

const ATTENTION = ['needs-attention.list'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.assign.ac1': [...RUN_TOOLS, ...CAST_TOOLS],
  'workflows.action.assign.ac2': [...RUN_TOOLS, ...CAST_TOOLS, ...ATTENTION],
  'workflows.action.assign.ac3': [...RUN_TOOLS, ...CAST_TOOLS, ...AWAY_TOOLS, ...ATTENTION],
  'workflows.action.assign.ac4': [...RUN_TOOLS, ...CAST_TOOLS],
  'workflows.action.assign.ac5': [...RUN_TOOLS, ...CAST_TOOLS],
  'workflows.action.assign.ac6': [...RUN_TOOLS, ...CAST_TOOLS, ...AWAY_TOOLS],
};

const turns = (userIds: string[], id = key('assign')): Step => ({ id, kind: 'assign', action: 'owner', userIds, turns: true });

export default {
  'workflows.action.assign.ac1': async ({ h, expect }) => {
    const step = turns([userId(h, 'Sam'), userId(h, 'Kim')]);
    const wf = await live(h, expect, 'Round robin owners', manual([step]));
    const people = [await ada(h, expect), await bob(h, expect), await cast(h, expect, 'Cy')];
    for (const p of people) {
      const e = await run(h, expect, wf.id, p.id);
      expect.equal(e.status, 'finished', `${p.firstName} finishes the workflow`);
    }
    const owners = [];
    for (const p of people) owners.push((await getContact(expect, rest(h, ADMIN), p.id)).ownerId);
    expect.equal(owners, [userId(h, 'Sam'), userId(h, 'Kim'), userId(h, 'Sam')], 'their owners are Sam, Kim and Sam');
  },

  'workflows.action.assign.ac2': async ({ h, expect }) => {
    const step = turns([userId(h, 'Kim')]);
    const a = await ada(h, expect);
    await lostRight(h, expect, { name: 'Assign owner', definition: manual([step]), recordId: a.id, module: 'contacts', action: 'edit', stepId: step.id }, async () => {
      expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).ownerId, a.ownerId, "Ada's owner is unchanged");
    });
  },

  'workflows.action.assign.ac3': async ({ h, expect }) => {
    const step = turns([userId(h, 'Sam')]);
    const wf = await live(h, expect, 'Assign to Sam', manual([step]), { who: ADMIN });
    const a = await ada(h, expect);
    await away(h, 'Sam', async () => {
      const e = await runAs(h, expect, wf.id, a.id, ADMIN);
      skipped(expect, e, step.id, [], 'nobody in the turn group can be assigned');
    });
  },

  'workflows.action.assign.ac4': async ({ h, expect }) => {
    const step: Step = { id: key('assign'), kind: 'assign', action: 'owner', userIds: [userId(h, 'Sam')], keepExisting: true };
    const wf = await live(h, expect, 'Assign if unowned', manual([step]));
    const a = await ada(h, expect, { ownerId: userId(h, 'Kim') });
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(e.status, 'finished', 'Ada passes the step');
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).ownerId, userId(h, 'Kim'), "Ada's owner stays Kim");
  },

  'workflows.action.assign.ac5': async ({ h, expect }) => {
    const step: Step = { id: key('follow'), kind: 'assign', action: 'add-followers', userIds: [userId(h, 'Kim')] };
    const wf = await live(h, expect, 'Kim follows', manual([step]));
    const b = await bob(h, expect);
    const e = await run(h, expect, wf.id, b.id);
    expect.equal(e.status, 'finished', 'Bob passes the step');
    expect.ok((await getContact(expect, rest(h, ADMIN), b.id)).followerIds.includes(userId(h, 'Kim')), 'Kim follows Bob');
  },

  'workflows.action.assign.ac6': async ({ h, expect }) => {
    const step = turns([userId(h, 'Kim'), userId(h, 'Sam')]);
    const wf = await live(h, expect, 'Round robin with leavers', manual([step]), { who: ADMIN });
    const a = await ada(h, expect);
    await runAs(h, expect, wf.id, a.id, ADMIN);
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).ownerId, userId(h, 'Kim'), 'Ada was assigned to Kim');
    const b = await bob(h, expect);
    await away(h, 'Sam', async () => {
      const e = await runAs(h, expect, wf.id, b.id, ADMIN);
      expect.equal((await getContact(expect, rest(h, ADMIN), b.id)).ownerId, userId(h, 'Kim'), 'Bob goes to Kim');
      expect.ok((stepLog(expect, e, step.id, 'the assign step').reason ?? '').toLowerCase().includes('skip'), "Bob's log says Sam was skipped");
    });
  },
} satisfies Bindings;
