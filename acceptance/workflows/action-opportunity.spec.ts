// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { O, opportunity, pipeline, stage, type Pipeline } from '../_support/crm.ts';
import { usd } from '../_support/money.ts';
import {
  ADMIN,
  CAST_TOOLS,
  RUN_TOOLS,
  ada,
  done,
  key,
  live,
  loggedByWorkflow,
  manual,
  rest,
  run,
  skipped,
  type Step,
} from '../_support/workflows.ts';
import { undoWorkflowEntry } from './helpers-actions-b.ts';
import { lostRight } from './helpers-actions-a.ts';

const BASE = [...RUN_TOOLS, ...CAST_TOOLS, 'pipelines.create', 'opportunities.list'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.opportunity.ac1': [...BASE],
  'workflows.action.opportunity.ac2': [...BASE, 'needs-attention.list'],
  'workflows.action.opportunity.ac3': [...BASE, 'pipelines.update', 'needs-attention.list'],
  'workflows.action.opportunity.ac4': [...BASE, 'opportunities.get'],
  'workflows.action.opportunity.ac5': [...BASE, 'opportunities.get', 'opportunities.status.set'],
  'workflows.action.opportunity.ac6': [...BASE, 'opportunities.get', 'activity-log.undo'],
};

const toProposal = (p: Pipeline, extra: { value?: { amountMicros: number; currency: string } } = {}): Step => ({
  id: key('opp'),
  kind: 'opportunity',
  pipelineId: p.id,
  stageId: stage(p, 'Proposal'),
  ...extra,
});

async function opportunitiesOf(h: Harness, expect: Expect, p: Pipeline, contactId: string) {
  const list = await done(expect, rest(h, ADMIN), O.OpportunityList, { pipelineId: p.id, filter: { field: 'contactId', op: 'is', value: contactId }, limit: 50 }, "listing Ada's Opportunities");
  return list.opportunities;
}

export default {
  'workflows.action.opportunity.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const wf = await live(h, expect, 'New deal', manual([toProposal(p, { value: usd(1000) })]));
    const a = await ada(h, expect);
    expect.equal((await run(h, expect, wf.id, a.id)).status, 'finished', 'Ada passes the step');
    const found = await opportunitiesOf(h, expect, p, a.id);
    expect.equal(found.length, 1, 'Ada has one Opportunity');
    const o = found[0];
    expect.equal([o?.stageId, o?.value.amountMicros], [stage(p, 'Proposal'), usd(1000).amountMicros], 'it is in Proposal, worth 1,000');
    await loggedByWorkflow(h, expect, o?.id ?? '', wf.id, 'Sam', 'the new Opportunity');
  },

  'workflows.action.opportunity.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const step = toProposal(p, { value: usd(1000) });
    const a = await ada(h, expect);
    await lostRight(h, expect, { name: 'New deal', definition: manual([step]), recordId: a.id, module: 'opportunities', action: 'create', stepId: step.id }, async () => {
      expect.equal((await opportunitiesOf(h, expect, p, a.id)).length, 0, 'nothing is created');
    });
  },

  'workflows.action.opportunity.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const step = toProposal(p);
    const wf = await live(h, expect, 'New deal', manual([step]));
    const kept = p.stages.filter((s) => s.name !== 'Proposal').map((s) => ({ id: s.id, name: s.name }));
    await done(expect, rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: kept }, "removing Proposal from 'Sales'");
    const a = await ada(h, expect);
    skipped(expect, await run(h, expect, wf.id, a.id), step.id, ['stage'], "the step's stage was deleted");
  },

  'workflows.action.opportunity.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await ada(h, expect);
    const open = await opportunity(h, expect, p, 'New', { contactId: a.id, units: 300 });
    const wf = await live(h, expect, 'New deal', manual([toProposal(p)]));
    await run(h, expect, wf.id, a.id);
    const found = await opportunitiesOf(h, expect, p, a.id);
    expect.equal(found.map((o) => o.id), [open.id], 'no second Opportunity is created');
    expect.equal((await done(expect, rest(h, ADMIN), O.OpportunityGet, { id: open.id }, 'reading it')).stageId, stage(p, 'Proposal'), 'that Opportunity moves to Proposal');
  },

  'workflows.action.opportunity.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await ada(h, expect);
    const open = await opportunity(h, expect, p, 'Proposal', { contactId: a.id, units: 300 });
    const step: Step = { id: key('opp'), kind: 'opportunity', pipelineId: p.id, status: 'won' };
    const wf = await live(h, expect, 'Mark won', manual([step]));
    await run(h, expect, wf.id, a.id);
    expect.equal((await done(expect, rest(h, ADMIN), O.OpportunityGet, { id: open.id }, 'reading it')).status, 'won', 'her Opportunity is won');
  },

  'workflows.action.opportunity.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const a = await ada(h, expect);
    const open = await opportunity(h, expect, p, 'New', { contactId: a.id });
    const wf = await live(h, expect, 'New deal', manual([toProposal(p)]));
    await run(h, expect, wf.id, a.id);
    expect.equal((await done(expect, rest(h, ADMIN), O.OpportunityGet, { id: open.id }, 'reading it')).stageId, stage(p, 'Proposal'), 'the workflow moved it to Proposal');
    const undone = await undoWorkflowEntry(h, expect, [open.id], wf.id, 'undoing the move');
    expect.done(undone, 'the Admin undoes that entry');
    expect.equal((await done(expect, rest(h, ADMIN), O.OpportunityGet, { id: open.id }, 'reading it')).stageId, stage(p, 'New'), 'it returns to its old stage');
  },
} satisfies Bindings;
