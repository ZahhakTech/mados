// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { LEE, W, call, live, loadIn, manual, rest, wait } from '../_support/workflows.ts';

export const uses: BindingFile['uses'] = {
  'workflows.engine.fairness.ac2': ['workflows.create', 'workflows.publish'],
};

export const pending: BindingFile['pending'] = {
  'workflows.engine.fairness.ac1': `${loadIn('engine.test.ts')} (started detached by tests/scale/engine.sh): Birch enrols 100,000 Contacts in a send while Acme's reminder comes due`,
  'workflows.engine.fairness.ac3': `${loadIn('fairness.test.ts')}: Birch's SMS steps go over Birch's own rate limit while Acme sends`,
  'workflows.engine.fairness.ac4': `${loadIn('fairness.test.ts')}: a Birch workflow looping as fast as it can while Acme's Enrollments come due`,
};

export default {
  'workflows.engine.fairness.ac2': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    for (const sub of ['Birch', 'Cedar']) {
      expect.refused(await call(rest(h, LEE, sub), W.StatsGet, { workflowId: wf.id }), 'not_found', `Lee asks for Acme's stats from ${sub}`);
      expect.refused(await call(rest(h, LEE, sub), W.StatsGet, { workflowId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }), 'not_found', 'as for an id that never existed');
    }
  },
} satisfies Bindings;
