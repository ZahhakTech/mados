// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';
import { ADMIN, HIDES_BUDGET, RUN_TOOLS, USER, ada, bob, enrol, key, lastEntry, live, logOf, manual, outputOf, run, settle, stepLog, withRole, type Step } from '../_support/workflows.ts';
import { extracted, modelAnswers, numberFields, valuesOf } from './helpers-logic.ts';

function extract(id = key('extract')): Step {
  return {
    id,
    kind: 'ai',
    task: 'extract',
    source: 'latest-message',
    fields: [
      { name: 'budget', type: 'number', writeTo: 'budget' },
      { name: 'start', type: 'date' },
    ],
  };
}

const FIELDS = ['custom-fields.list', 'custom-fields.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.ai-step.extract.ac1': [...RUN_TOOLS, ...TEXTED_TOOLS, ...FIELDS, 'contacts.get'],
  'workflows.ai-step.extract.ac2': [...RUN_TOOLS, ...TEXTED_TOOLS, ...FIELDS, 'contacts.get'],
  'workflows.ai-step.extract.ac3': [...RUN_TOOLS, ...TEXTED_TOOLS, ...FIELDS, 'contacts.get'],
  'workflows.ai-step.extract.ac4': [...RUN_TOOLS, ...TEXTED_TOOLS, ...FIELDS],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.ai-step.extract.ac1': async ({ h, expect }) => {
    await numberFields(h, expect);
    const a = await ada(h, expect);
    await texted(h, expect, a, 'our budget is about 5,000 and we start on 1 March');
    modelAnswers(h, [extracted({ budget: 5000, start: '2027-03-01' })]);
    const step = extract();
    const wf = await live(h, expect, 'Parse enquiries', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(Number((await valuesOf(h, expect, a.id))['budget']), 5000, "Ada's Budget is 5,000");
    expect.ok(String(outputOf(expect, e, step.id, 'the extract step')['start'] ?? '').includes('03-01'), 'the start date is 1 March');
    const last = await lastEntry(h, a.id);
    expect.equal({ kind: last.principalKind, id: last.principalId }, { kind: 'workflow-ai-step', id: `${wf.id}/${step.id}` }, 'the Activity log names the workflow AI step');
  },

  'workflows.ai-step.extract.ac2': async ({ h, expect }) => {
    await numberFields(h, expect);
    const a = await ada(h, expect);
    await texted(h, expect, a, 'our budget is about 5,000');
    modelAnswers(h, [extracted({ budget: 5000, start: null })]);
    const step = extract();
    await withRole(h, USER, HIDES_BUDGET, async () => {
      const wf = await live(h, expect, 'Parse enquiries', manual([step]));
      const started = await enrol(h, expect, wf.id, a.id, { who: ADMIN });
      const e = await settle(h, expect, started.id, undefined, 'Ada at the extract step', ADMIN);
      const text = `${e.waitingOn?.reason ?? ''} ${logOf(e, step.id)?.reason ?? ''}`;
      expect.ok(/permission|hidden|right|role/i.test(text), `the write is refused with the permission reason, got ${text}`);
    });
    const budget = (await valuesOf(h, expect, a.id))['budget'];
    expect.ok(budget === null || budget === undefined, 'Budget is unchanged');
  },

  'workflows.ai-step.extract.ac3': async ({ h, expect }) => {
    await numberFields(h, expect);
    const a = await ada(h, expect);
    await texted(h, expect, a, 'the budget is a lot');
    modelAnswers(h, [extracted({ budget: 'a lot', start: null })]);
    const step = extract();
    const wf = await live(h, expect, 'Parse enquiries', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    const budget = (await valuesOf(h, expect, a.id))['budget'];
    expect.ok(budget === null || budget === undefined, 'Budget stays empty');
    expect.ok(/fit|number|not/i.test(JSON.stringify(stepLog(expect, e, step.id, 'the extract step'))), 'the log says the value did not fit');
  },

  'workflows.ai-step.extract.ac4': async ({ h, expect }) => {
    await numberFields(h, expect);
    const b = await bob(h, expect);
    await texted(h, expect, b, 'please send the price list');
    modelAnswers(h, [extracted({ budget: null, start: null })]);
    const step = extract();
    const wf = await live(h, expect, 'Parse enquiries', manual([step]));
    const e = await run(h, expect, wf.id, b.id);
    const start = outputOf(expect, e, step.id, 'the extract step')['start'];
    expect.ok(start === null || start === '' || start === undefined, `the start date is empty and nothing is guessed, got ${JSON.stringify(start)}`);
  },
} satisfies Bindings;
