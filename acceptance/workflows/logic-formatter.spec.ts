// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { RUN_TOOLS, ada, bob, cast, workflowEntries, key, live, loggedByWorkflow, manual, outputOf, run, skipped, stepLog } from '../_support/workflows.ts';
import { contactOf, numberFields, valuesOf, viewOnlyAdds } from './helpers-logic.ts';

const FIELDS = ['custom-fields.list', 'custom-fields.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.logic.formatter.ac1': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'workflows.logic.formatter.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.formatter.ac3': [...RUN_TOOLS, ...FIELDS, 'contacts.create', 'contacts.get'],
  'workflows.logic.formatter.ac4': [...RUN_TOOLS, ...FIELDS, 'contacts.create', 'contacts.get'],
  'workflows.logic.formatter.ac5': [...RUN_TOOLS, 'contacts.create'],
};

export const pending: BindingFile['pending'] = {};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export default {
  'workflows.logic.formatter.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const id = key('fmt');
    const wf = await live(h, expect, 'Format dates', manual([{ id, kind: 'formatter', op: 'date.format', inputs: ['{{record.createdAt}}'], options: { format: 'D MMMM YYYY' }, output: 'created', next: null }]));
    const before = await contactOf(h, expect, a.id);
    const e = await run(h, expect, wf.id, a.id);
    const out = String(outputOf(expect, e, id, 'the formatter')['created'] ?? '');
    const at = new Date(a.createdAt);
    expect.ok(/^\d{1,2} [A-Z][a-z]+ \d{4}$/.test(out), `the output reads like '12 March 2026', got '${out}'`);
    expect.ok(out.includes(MONTHS[at.getUTCMonth()] ?? '?') && out.endsWith(String(at.getUTCFullYear())), `the output is Ada's created date, got '${out}'`);
    expect.equal((await contactOf(h, expect, a.id)).version, before.version, 'Ada is unchanged');
  },

  'workflows.logic.formatter.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Format dates', { id: key('fmt'), kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper' });
  },

  'workflows.logic.formatter.ac3': async ({ h, expect }) => {
    await numberFields(h, expect);
    const a = await ada(h, expect, { city: 'Paris', fields: { budget: 5000 } });
    const id = key('fmt');
    const wf = await live(h, expect, 'Add city', manual([{ id, kind: 'formatter', op: 'number.add', inputs: ['{{record.city}}', '{{record.fields.budget}}'], output: 'sum', writeTo: 'budget', next: null }]));
    const e = await run(h, expect, wf.id, a.id);
    skipped(expect, e, id, ['number'], 'adding City to Budget');
    expect.equal((await valuesOf(h, expect, a.id))['budget'], 5000, 'Budget is unchanged');
    expect.equal((await workflowEntries(h, a.id, wf.id)).length, 0, 'nothing is written');
  },

  'workflows.logic.formatter.ac4': async ({ h, expect }) => {
    await numberFields(h, expect);
    const b = await bob(h, expect, { fields: { budget: 500, extras: 50 } });
    const id = key('fmt');
    const wf = await live(
      h,
      expect,
      'Totals',
      manual([{ id, kind: 'formatter', op: 'number.add', inputs: ['{{record.fields.budget}}', '{{record.fields.extras}}'], output: 'total', writeTo: 'annual-budget', next: null }]),
    );
    const e = await run(h, expect, wf.id, b.id);
    expect.equal(Number(outputOf(expect, e, id, 'the formatter')['total']), 550, 'the output is 550');
    expect.equal(Number((await valuesOf(h, expect, b.id))['annual-budget']), 550, "Bob's Annual budget is 550");
    await loggedByWorkflow(h, expect, b.id, wf.id, 'Sam', 'writing Annual budget');
  },

  'workflows.logic.formatter.ac5': async ({ h, expect }) => {
    const c = await cast(h, expect, 'Cy');
    const id = key('fmt');
    const after = key('fmt');
    const wf = await live(
      h,
      expect,
      'Format dates',
      manual([
        { id, kind: 'formatter', op: 'date.format', inputs: ['{{record.dateOfBirth}}'], options: { format: 'D MMMM YYYY' }, output: 'birthday', next: after },
        { id: after, kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper', next: null },
      ]),
    );
    const e = await run(h, expect, wf.id, c.id);
    const out = outputOf(expect, e, id, 'the formatter')['birthday'];
    expect.ok(out === null || out === '' || out === undefined, `the output is empty, got ${JSON.stringify(out)}`);
    expect.equal(stepLog(expect, e, after, 'the next step').outcome, 'done', 'Cy goes on to the next step');
  },
} satisfies Bindings;
