// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { RUN_TOOLS, USER, W, ada, addTag, done, key, live, manual, many, poll, publish, rest, save, settle, enrol, stepLog, wait } from '../_support/workflows.ts';
import { refusedSave, tagsOf, viewOnlyAdds } from './helpers-logic.ts';

export const uses: BindingFile['uses'] = {
  'workflows.logic.split.ac1': [...RUN_TOOLS, 'contacts.create', 'contacts.import.start', 'contacts.import.get'],
  'workflows.logic.split.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.split.ac3': ['workflows.create', 'workflows.get'],
  'workflows.logic.split.ac4': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.split.ac1': async ({ h, expect }) => {
    const ids = await many(h, expect, 200);
    const id = key('split');
    const wf = await live(h, expect, 'Offer test', manual([{ id, kind: 'split', branches: [{ id: 'first', percent: 70, next: null }, { id: 'second', percent: 30, next: null }] }]));
    await done(expect, rest(h, USER), W.Enrol, { workflowId: wf.id, recordIds: ids }, 'enrolling the 200 Contacts');
    const rows = await poll(async () => {
      const seen: { branch: string | null }[] = [];
      let cursor: string | undefined;
      for (;;) {
        const list = await done(expect, rest(h, USER), W.EnrollmentList, { workflowId: wf.id, stepId: id, limit: 200, ...(cursor ? { cursor } : {}) }, 'listing the Enrollments at the split');
        seen.push(...list.enrollments.map((e) => ({ branch: e.step?.branch ?? null })));
        if (!list.cursor) break;
        cursor = list.cursor;
      }
      return seen.length >= 200 && seen.every((s) => s.branch !== null) ? seen : null;
    }, 'all 200 to pass the split', 120_000);
    const first = rows.filter((r) => r.branch === 'first').length;
    expect.ok(first >= 120 && first <= 160, `between 120 and 160 take the first path, got ${first}`);
    expect.equal(rows.filter((r) => r.branch === 'second').length, 200 - first, 'the rest take the second, and each log shows its path');
  },

  'workflows.logic.split.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Offer test', { id: key('split'), kind: 'split', branches: [{ id: 'a', percent: 50, next: null }, { id: 'b', percent: 50, next: null }] });
  },

  'workflows.logic.split.ac3': async ({ h, expect }) => {
    await refusedSave(
      h,
      expect,
      'Offer test',
      manual([{ id: key('split'), kind: 'split', branches: [{ id: 'a', percent: 60, next: null }, { id: 'b', percent: 30, next: null }] }]),
      'definition.steps.0',
      'percentages that add up to 90',
    );
  },

  'workflows.logic.split.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const id = key('split');
    const holdA = key('wait');
    const holdB = key('wait');
    const tagA = key('tag');
    const tagB = key('tag');
    const definition = (pa: number, pb: number) =>
      manual([
        { id, kind: 'split', branches: [{ id: 'first', percent: pa, next: holdA }, { id: 'second', percent: pb, next: holdB }] },
        { ...wait(8, 'seconds', holdA), next: tagA },
        { ...addTag('path-first', tagA), next: null },
        { ...wait(8, 'seconds', holdB), next: tagB },
        { ...addTag('path-second', tagB), next: null },
      ]);
    const wf = await live(h, expect, 'Offer test', definition(0, 100));
    const started = await enrol(h, expect, wf.id, a.id);
    const waiting = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'Ada waiting on her path');
    expect.equal(stepLog(expect, waiting, id, 'the split').branch, 'second', 'Ada took the second path on version 1');
    await save(h, expect, wf.id, definition(50, 50));
    expect.equal((await publish(h, expect, wf.id)).version.number, 2, 'version 2 splits 50 and 50');
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada finishing');
    expect.equal(e.version, 1, 'Ada stays on version 1');
    expect.equal(stepLog(expect, e, id, 'the split').branch, 'second', 'Ada stays on the path she took');
    const tags = await tagsOf(h, expect, a.id);
    expect.ok(tags.includes('path-second') && !tags.includes('path-first'), `Ada finishes on the second path, got ${tags.join(', ')}`);
  },
} satisfies Bindings;
