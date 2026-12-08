// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { companyLabel, northwind } from '../_support/crm.ts';
import {
  CAST_TOOLS,
  DRAFT_TOOLS,
  R,
  RUN_TOOLS,
  VIEW_ONLY,
  W,
  ada,
  call,
  done,
  draft,
  enrolled,
  forbidden,
  get,
  key,
  live,
  manual,
  mentions,
  refused,
  rest,
  run,
  save,
  settle,
  skipped,
  unchanged,
  wait,
  withRole,
  type Step,
} from '../_support/workflows.ts';

const BASE = [...RUN_TOOLS, ...CAST_TOOLS] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.workflow.ac1': [...BASE],
  'workflows.action.workflow.ac2': [...DRAFT_TOOLS],
  'workflows.action.workflow.ac3': [...BASE],
  'workflows.action.workflow.ac4': [...BASE],
  'workflows.action.workflow.ac5': [...DRAFT_TOOLS, 'workflows.publish'],
  'workflows.action.workflow.ac6': [...BASE, 'companies.create', 'companies.list', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add', 'companies.delete'],
};

const addTo = (workflowIds: string[], extra: Record<string, unknown> = {}): Step => ({ id: key('add'), kind: 'workflow', action: 'add', workflowIds, ...extra });
const holding = () => manual([wait(1, 'days')]);

export default {
  'workflows.action.workflow.ac1': async ({ h, expect }) => {
    const nurture = await live(h, expect, 'Nurture', holding());
    const welcome = await live(h, expect, 'Welcome series', manual([addTo([nurture.id])]));
    const a = await ada(h, expect);
    expect.equal((await run(h, expect, welcome.id, a.id)).status, 'finished', "Ada reaches the end of 'Welcome series'");
    const e = await enrolled(h, expect, nurture.id, a.id, "Ada's Enrollment in 'Nurture'");
    expect.equal([e.startedBy.kind, e.startedBy.workflowId], ['workflow', welcome.id], "it says 'Welcome series' started it");
  },

  'workflows.action.workflow.ac2': async ({ h, expect }) => {
    const nurture = await live(h, expect, 'Nurture', holding());
    const wf = await draft(h, expect, 'Welcome series', manual([]));
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.WorkflowUpdate, { id: wf.id, definition: manual([addTo([nurture.id])]) }), `adding the step over ${d.surface}`);
      }
    });
    await unchanged(h, expect, wf, 'nothing changes');
  },

  'workflows.action.workflow.ac3': async ({ h, expect }) => {
    const nurture = await draft(h, expect, 'Nurture', holding());
    const step = addTo([nurture.id]);
    const welcome = await live(h, expect, 'Welcome series', manual([step]));
    const e = await run(h, expect, welcome.id, (await ada(h, expect)).id);
    skipped(expect, e, step.id, ['not published'], "the step that adds Ada to the draft 'Nurture'");
  },

  'workflows.action.workflow.ac4': async ({ h, expect }) => {
    const one = await live(h, expect, 'Nurture', holding());
    const two = await live(h, expect, 'Webinar follow-up', holding());
    const a = await ada(h, expect);
    const first = await run(h, expect, one.id, a.id);
    const second = await run(h, expect, two.id, a.id);
    const tidy = await live(h, expect, 'Customer', manual([{ id: key('rm'), kind: 'workflow', action: 'remove-from-all-others' }]));
    await run(h, expect, tidy.id, a.id);
    for (const [e, name] of [[first, 'Nurture'], [second, 'Webinar follow-up']] as const) {
      const now = await settle(h, expect, e.id, (x) => x.status !== 'active', `Ada's Enrollment in '${name}' to end`);
      expect.equal([now.status, now.endReason], ['ended', 'removed by workflow'], `Ada's Enrollment in '${name}' ends with the reason 'removed by workflow'`);
    }
  },

  'workflows.action.workflow.ac5': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'Loop back', manual([]));
    await save(h, expect, wf.id, manual([addTo([wf.id])]));
    const before = await get(h, expect, wf.id);
    const message = refused(expect, await call(rest(h, 'Sam'), W.WorkflowPublish, { id: wf.id }), 'invalid_input', "publishing 'Loop back'");
    mentions(expect, message, ['wait'], 'the error says the step needs a wait before it');
    await unchanged(h, expect, before, 'no version is made');
    expect.equal((await get(h, expect, wf.id)).liveVersion, null, "'Loop back' has no version");
  },

  'workflows.action.workflow.ac6': async ({ h, expect }) => {
    const onboarding = await live(h, expect, 'Company onboarding', holding());
    const welcome = await live(h, expect, 'Welcome series', manual([addTo([onboarding.id], { target: { linked: { kind: 'company' } } })]));
    const a = await ada(h, expect);
    const nw = await northwind(h, expect);
    const label = await companyLabel(h, expect, 'employee');
    await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: nw.id, labelId: label.id }, 'linking Ada to Northwind');
    await run(h, expect, welcome.id, a.id);
    const e = await enrolled(h, expect, onboarding.id, nw.id, "Northwind's Enrollment in 'Company onboarding'");
    expect.equal([e.record?.kind ?? null, e.startedBy.kind, e.startedBy.workflowId], ['company', 'workflow', welcome.id], "Northwind has an Enrollment that says 'Welcome series' started it");
  },
} satisfies Bindings;
