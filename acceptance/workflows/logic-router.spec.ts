// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { RUN_TOOLS, ada, bob, branchOf, cast, key, live, manual, run, type Step } from '../_support/workflows.ts';
import { refusedSave, viewOnlyAdds } from './helpers-logic.ts';

function cityRouter(id = key('router')): Step {
  return {
    id,
    kind: 'router',
    value: '{{record.city}}',
    branches: [
      { id: 'paris', name: 'Paris', values: ['Paris'], next: null },
      { id: 'lyon', name: 'Lyon', values: ['Lyon'], next: null },
      { id: 'nice', name: 'Nice', values: ['Nice'], next: null },
      { id: 'default', name: 'default', next: null },
    ],
  };
}

export const uses: BindingFile['uses'] = {
  'workflows.logic.router.ac1': [...RUN_TOOLS, 'contacts.create'],
  'workflows.logic.router.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.router.ac3': ['workflows.create', 'workflows.get'],
  'workflows.logic.router.ac4': [...RUN_TOOLS, 'contacts.create'],
  'workflows.logic.router.ac5': [...RUN_TOOLS, 'contacts.create'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.router.ac1': async ({ h, expect }) => {
    const step = cityRouter();
    const wf = await live(h, expect, 'City router', manual([step]));
    const people = [
      [await ada(h, expect, { city: 'Paris' }), 'paris'],
      [await bob(h, expect, { city: 'Lyon' }), 'lyon'],
      [await cast(h, expect, 'Cy', { city: 'Nice' }), 'nice'],
    ] as const;
    for (const [person, branch] of people) {
      expect.equal(branchOf(expect, await run(h, expect, wf.id, person.id), step.id, person.firstName ?? ''), branch, `${person.firstName ?? ''} takes the branch for their City`);
    }
  },

  'workflows.logic.router.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'City router', cityRouter());
  },

  'workflows.logic.router.ac3': async ({ h, expect }) => {
    const step: Step = {
      id: key('router'),
      kind: 'router',
      value: '{{record.city}}',
      branches: [{ id: 'one', values: ['Paris'], next: null }, { id: 'two', values: ['Paris'], next: null }, { id: 'default', next: null }],
    };
    await refusedSave(h, expect, 'City router', manual([step]), 'definition.steps.0', 'two branches with the value Paris');
  },

  'workflows.logic.router.ac4': async ({ h, expect }) => {
    const step = cityRouter();
    const wf = await live(h, expect, 'City router', manual([step]));
    const rome = await ada(h, expect, { city: 'Rome' });
    expect.equal(branchOf(expect, await run(h, expect, wf.id, rome.id), step.id, 'the Rome Contact'), 'default', 'Rome takes the default branch');
  },

  'workflows.logic.router.ac5': async ({ h, expect }) => {
    const step = cityRouter();
    const wf = await live(h, expect, 'City router', manual([step]));
    const lower = await ada(h, expect, { city: 'paris' });
    expect.equal(branchOf(expect, await run(h, expect, wf.id, lower.id), step.id, "the 'paris' Contact"), 'paris', 'values match in any letter case');
  },
} satisfies Bindings;
