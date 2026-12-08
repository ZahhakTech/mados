// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, BIRCH_ADMIN, C, MISSING, O, OWNER, R, ada, approvalOf, call, deals, done, forbidden, fresh, loggedBy, loggedByAssistant, mentions,
  oneEntryFor, opportunity, pipeline, refused, rest, sameRefusal, stage, undoLast, userId,
} from '../_support/crm.ts';
import { W, enrolled, trigger } from '../_support/workflows.ts';
import { listening } from '../workflows/helpers-triggers.ts';
import { inPipeline, stagesOf } from './helpers.ts';
import { account } from '../_support/platform.ts';
import { S, copyIn, salesItem } from '../_support/setup.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

const LISTEN = ['workflows.create', 'workflows.publish', 'workflows.enrollments.list'];
const THREE = [{ name: 'New' }, { name: 'Proposal' }, { name: 'Negotiation' }];

async function pipelines(h: Harness, expect: Expect, trash = false) {
  return (await done(expect, rest(h, ADMIN), O.PipelineList, trash ? { trash: true } : {}, 'listing pipelines')).pipelines;
}

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.pipeline.edit.ac7': [...MADE, ...LISTEN, 'opportunities.move'],
  'opportunities.pipeline.delete.ac3': [...LISTEN],
  'opportunities.pipeline.create.ac1': ['opportunities.list'],
  'opportunities.pipeline.create.ac2': ['pipelines.list'],
  'opportunities.pipeline.create.ac3': ['pipelines.list'],
  'opportunities.pipeline.create.ac6': ['activity-log.undo', 'pipelines.get', 'pipelines.list'],
  'opportunities.pipeline.create.ac7': ['pipelines.get'],
  'opportunities.pipeline.edit.ac1': [...MADE, 'records.smart-lists.save', 'opportunities.list', 'pipelines.get'],
  'opportunities.pipeline.edit.ac2': [...MADE, 'opportunities.list'],
  'opportunities.pipeline.edit.ac3': ['pipelines.create'],
  'opportunities.pipeline.edit.ac4': [...MADE, 'opportunities.list', 'pipelines.get'],
  'opportunities.pipeline.edit.ac5': ['pipelines.create', 'pipelines.get'],
  'opportunities.pipeline.edit.ac6': [...MADE, 'opportunities.list', 'pipelines.get', 'activity-log.undo'],
  'opportunities.pipeline.delete.ac1': [...MADE, 'opportunities.list', 'search.query', 'pipelines.get', 'pipelines.list'],
  'opportunities.pipeline.delete.ac2': [...MADE, 'opportunities.list', 'opportunities.get', 'pipelines.get'],
  'opportunities.pipeline.delete.ac4': ['shared-items.create', 'shared-items.link', 'shared-items.lock', 'pipelines.get'],
  'opportunities.pipeline.delete.ac5': ['pipelines.create', 'pipelines.get'],
  'opportunities.pipeline.delete.ac6': [...MADE, 'approvals.get', 'pipelines.get'],
  'opportunities.pipeline.visibility.ac1': [...MADE, 'pipelines.get', 'pipelines.list', 'opportunities.list', 'search.query'],
  'opportunities.pipeline.visibility.ac2': [...MADE, 'opportunities.get'],
  'opportunities.pipeline.visibility.ac3': [...MADE, 'opportunities.list'],
  'opportunities.pipeline.visibility.ac4': ['pipelines.create', 'pipelines.get'],
  'opportunities.pipeline.visibility.ac5': ['pipelines.create', 'pipelines.get'],
  'opportunities.pipeline.visibility.ac6': ['pipelines.create', 'pipelines.get', 'activity-log.undo'],
  'opportunities.pipeline.create.ac5': [...ASK_TOOLS, 'pipelines.list'],
};


async function hits(h: Harness, expect: Expect, who: string, q: string): Promise<string[]> {
  return (await done(expect, rest(h, who), C.SearchQuery, { q }, `${who} searches ${q}`)).hits.map((hit) => hit.id);
}

export default {
  'opportunities.pipeline.create.ac1': async ({ h, expect }) => {
    for (const d of h.as(ADMIN, { subAccount: 'Acme' }).drivers) {
      const p = await done(expect, d, O.PipelineCreate, { name: 'Sales', stages: THREE }, `creating Sales over ${d.surface}`);
      expect.equal(p.stages.map((s) => s.name), ['New', 'Proposal', 'Negotiation'], 'three stages in that order');
      const board = await done(expect, rest(h, 'Sam'), O.OpportunityList, { pipelineId: p.id, limit: 1 }, 'the Sales board');
      expect.equal((board.stages ?? []).map((s) => s.stageId), p.stages.map((s) => s.id), "'Sales' shows on the board with three columns in that order");
      await loggedBy(h, expect, p.id, ADMIN, 'creating Sales');
    }
  },
  'opportunities.pipeline.create.ac2': async ({ h, expect }) => {
    const before = (await pipelines(h, expect)).length;
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.PipelineCreate, { name: 'Sales', stages: THREE }), `over ${d.surface}`);
    expect.equal((await pipelines(h, expect)).length, before, 'nothing is created');
  },
  'opportunities.pipeline.create.ac3': async ({ h, expect }) => {
    const before = (await pipelines(h, expect)).length;
    const admin = rest(h, ADMIN);
    const none = refused(expect, await call(admin, O.PipelineCreate, { name: 'Sales', stages: [] }), 'invalid_input', 'a pipeline with no stages', 'stages');
    mentions(expect, none, ['stage'], 'the error says a pipeline needs a stage');
    const twice = refused(expect, await call(admin, O.PipelineCreate, { name: 'Sales', stages: [{ name: 'Proposal' }, { name: 'Proposal' }] }), 'invalid_input', 'two stages named Proposal', 'stages');
    mentions(expect, twice, ['Proposal'], 'the error names the stage');
    expect.equal((await pipelines(h, expect)).length, before, 'nothing is created');
  },
  'opportunities.pipeline.create.ac4': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const p = await done(expect, assistant.driver('mcp'), O.PipelineCreate, { name: 'Sales', stages: THREE }, 'the assistant creates Sales');
    expect.equal(p.stages.length, 3, "'Sales' exists with three stages");
    await loggedByAssistant(h, expect, p.id, assistant.grant.id, ADMIN, 'creating Sales');
  },
  'opportunities.pipeline.create.ac6': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const p = await done(expect, admin, O.PipelineCreate, { name: 'Sales', stages: THREE }, 'creating Sales');
    await undoLast(h, expect, admin, p.id, 'undoing');
    expect.refused(await call(admin, O.PipelineGet, { id: p.id }), 'not_found', "'Sales' is no longer live");
    expect.ok((await pipelines(h, expect, true)).some((x) => x.id === p.id), "'Sales' moves to the trash");
  },
  'opportunities.pipeline.create.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, O.PipelineGet, { id: p.id }), await call(birch, O.PipelineGet, { id: MISSING }), "the Admin of Birch reads 'Sales'");
  },
  'opportunities.pipeline.edit.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const proposal = stage(p, 'Proposal');
    const held = (await deals(h, expect, p, 'Proposal', 2)).map((o) => o.id).sort();
    const admin = rest(h, ADMIN);
    const list = await done(expect, admin, R.SmartListSave, { name: fresh('In Proposal'), kind: 'opportunity', filter: { field: 'stageId', op: 'is', value: proposal } }, 'a smart list of Proposal');
    await done(expect, admin, O.PipelineUpdate, { id: p.id, stages: stagesOf(p, { Proposal: 'Quote' }) }, "renaming Proposal to 'Quote'");
    const page = await done(expect, admin, O.OpportunityList, { smartListId: list.id, limit: 500 }, 'the smart list');
    expect.equal(page.opportunities.map((o) => o.id).sort(), held, 'the smart list returns the same Opportunities');
    const after = await done(expect, admin, O.PipelineGet, { id: p.id }, 'the pipeline');
    expect.equal(after.stages.find((s) => s.id === proposal)?.name, 'Quote', "now shown under 'Quote', the same stage");
  },
  'opportunities.pipeline.edit.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const moved = (await deals(h, expect, p, 'Proposal', 12)).map((o) => o.id);
    await done(expect, rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: stagesOf(p, {}, ['Proposal']), moveTo: { [stage(p, 'Proposal')]: stage(p, 'Negotiation') } }, 'removing Proposal');
    expect.equal((await inPipeline(h, expect, p, stage(p, 'Negotiation'))).sort(), [...moved].sort(), "all 12 are in 'Negotiation'");
    await oneEntryFor(h, expect, moved, 'the move');
  },
  'opportunities.pipeline.edit.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales', ['Proposal']);
    const message = refused(expect, await call(rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: [] }), 'invalid_input', 'removing the only stage', 'stages');
    mentions(expect, message, ['stage'], 'the error says a pipeline needs at least one stage');
  },
  'opportunities.pipeline.edit.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const held = await deals(h, expect, p, 'Proposal', 12);
    const message = refused(expect, await call(rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: stagesOf(p, {}, ['Proposal']) }), 'invalid_input', 'removing Proposal with no stage for its Opportunities', 'moveTo');
    mentions(expect, message, ['12'], 'the error says the 12 Opportunities need a stage');
    const after = await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline');
    expect.ok(after.stages.some((s) => s.id === stage(p, 'Proposal')), 'Proposal stays');
    expect.equal((await inPipeline(h, expect, p, stage(p, 'Proposal'))).length, held.length, 'and keeps its 12');
  },
  'opportunities.pipeline.edit.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.PipelineUpdate, { id: p.id, stages: stagesOf(p, { Proposal: 'Quote' }) }), `over ${d.surface}`);
    const after = await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline');
    expect.equal(after.stages.map((s) => s.name), ['New', 'Proposal', 'Negotiation'], 'nothing changes');
  },
  'opportunities.pipeline.edit.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const held = (await deals(h, expect, p, 'Proposal', 12)).map((o) => o.id).sort();
    const admin = rest(h, ADMIN);
    await done(expect, admin, O.PipelineUpdate, { id: p.id, stages: stagesOf(p, {}, ['Proposal']), moveTo: { [stage(p, 'Proposal')]: stage(p, 'Negotiation') } }, 'removing Proposal');
    await undoLast(h, expect, admin, p.id, 'undoing');
    const after = await done(expect, admin, O.PipelineGet, { id: p.id }, 'the pipeline');
    expect.ok(after.stages.some((s) => s.id === stage(p, 'Proposal') && s.name === 'Proposal'), 'Proposal is back');
    expect.equal((await inPipeline(h, expect, p, stage(p, 'Proposal'))).sort(), held, 'with the same 12 Opportunities');
  },
  'opportunities.pipeline.delete.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const held = await deals(h, expect, p, 'New', 12);
    const admin = rest(h, ADMIN);
    const result = await done(expect, admin, O.PipelineDelete, { id: p.id }, "deleting 'Sales'");
    expect.equal([result.deleted, result.opportunities], [true, 12], 'deleted with its 12 Opportunities');
    expect.refused(await call(rest(h, 'Sam'), O.OpportunityList, { pipelineId: p.id }), 'not_found', 'the board is gone');
    expect.equal((await inPipeline(h, expect, p)).length, 0, 'they leave the lists');
    expect.ok(!(await hits(h, expect, 'Sam', held[0]?.name ?? '')).includes(held[0]?.id ?? ''), 'and search');
    expect.ok((await pipelines(h, expect, true)).some((x) => x.id === p.id), 'the pipeline shows in the trash');
    expect.equal((await inPipeline(h, expect, p, undefined, OWNER, true)).sort(), held.map((o) => o.id).sort(), 'with its 12 Opportunities');
  },
  'opportunities.pipeline.delete.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const held = [...(await deals(h, expect, p, 'New', 6)), ...(await deals(h, expect, p, 'Proposal', 6))];
    const admin = rest(h, ADMIN);
    await done(expect, admin, O.PipelineDelete, { id: p.id }, "deleting 'Sales'");
    await done(expect, admin, O.PipelineRestore, { id: p.id }, "restoring 'Sales'");
    await done(expect, admin, O.PipelineGet, { id: p.id }, "'Sales' is back");
    expect.equal((await inPipeline(h, expect, p)).sort(), held.map((o) => o.id).sort(), 'with the same 12 Opportunities');
    for (const o of held) expect.equal((await done(expect, admin, O.OpportunityGet, { id: o.id }, 'one of them')).stageId, o.stageId, 'in the same stage');
  },
  'opportunities.pipeline.delete.ac4': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme'], ['New', 'Proposal'], `Sales ${Date.now()}`);
    await done(expect, account(h, OWNER), S.SharedItemLock, { id: sales.id, locked: true }, "Harbor locks 'Sales'");
    const copy = copyIn(h, sales, 'Acme').objectId;
    const before = await done(expect, rest(h, ADMIN), O.PipelineGet, { id: copy }, "Acme's copy of 'Sales'");
    const outcome = await call(rest(h, ADMIN), O.PipelineDelete, { id: copy });
    expect.ok(!outcome.ok, `deleting the locked 'Sales' in Acme is refused, got ${JSON.stringify(outcome).slice(0, 300)}`);
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['Harbor', 'lock'], 'saying Harbor locked it');
    expect.equal(await done(expect, rest(h, ADMIN), O.PipelineGet, { id: copy }, 'the pipeline'), before, 'nothing changes');
  },
  'opportunities.pipeline.delete.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.PipelineDelete, { id: p.id }), `over ${d.surface}`);
    expect.equal((await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline')).deletedAt, null, 'nothing changes');
  },
  'opportunities.pipeline.delete.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await deals(h, expect, p, 'New', 21);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, O.PipelineDelete, { id: p.id }), "the assistant deletes 'Sales' with 21 Opportunities");
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline')).deletedAt, null, "'Sales' stays until someone approves");
  },
  'opportunities.pipeline.visibility.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Enterprise');
    const a = await ada(h, expect);
    const forAda = await opportunity(h, expect, p, 'New', { name: fresh('Ada enterprise'), contactId: a.id });
    const held = [forAda, ...(await deals(h, expect, p, 'New', 4))];
    await done(expect, rest(h, ADMIN), O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Sam')] }, "limiting 'Enterprise' to Sam");
    await done(expect, rest(h, 'Sam'), O.PipelineGet, { id: p.id }, 'Sam still sees it');
    expect.equal((await inPipeline(h, expect, p, undefined, 'Sam')).length, 5, 'with its 5 Opportunities');
    const kim = rest(h, 'Kim');
    expect.refused(await call(kim, O.PipelineGet, { id: p.id }), 'not_found', 'Kim does not see the pipeline');
    expect.refused(await call(kim, O.OpportunityList, { pipelineId: p.id }), 'not_found', "nor its board");
    expect.ok(!(await done(expect, kim, O.PipelineList, {}, "Kim's pipelines")).pipelines.some((x) => x.id === p.id), 'nor among her pipelines');
    expect.equal((await inPipeline(h, expect, p, undefined, 'Kim')).length, 0, 'nor its Opportunities in her lists');
    expect.ok(!(await hits(h, expect, 'Kim', forAda.name)).includes(forAda.id), 'nor in search');
    const adaPage = await done(expect, kim, O.OpportunityList, { filter: { field: 'contactId', op: 'is', value: a.id } }, "Ada's page");
    expect.ok(!adaPage.opportunities.some((o) => held.some((x) => x.id === o.id)), "nor on Ada's page");
  },
  'opportunities.pipeline.visibility.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Enterprise');
    const [one] = await deals(h, expect, p, 'New', 1);
    await done(expect, rest(h, ADMIN), O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Sam')] }, "limiting 'Enterprise' to Sam");
    const kim = rest(h, 'Kim');
    sameRefusal(expect, await call(kim, O.OpportunityGet, { id: one?.id ?? MISSING }), await call(kim, O.OpportunityGet, { id: MISSING }), 'Kim opens one by id');
  },
  'opportunities.pipeline.visibility.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Enterprise');
    const kim = userId(h, 'Kim');
    const [hers] = await deals(h, expect, p, 'New', 1, () => ({ ownerId: kim }));
    await deals(h, expect, p, 'New', 3);
    await done(expect, rest(h, ADMIN), O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Sam')] }, "limiting 'Enterprise' to Sam");
    expect.equal(await inPipeline(h, expect, p, undefined, 'Kim'), [hers?.id], 'Kim sees her one Opportunity and no others');
    const mine = await done(expect, rest(h, 'Kim'), O.OpportunityList, { filter: { field: 'ownerId', op: 'is', value: kim }, limit: 500 }, 'her Opportunities list');
    expect.ok(mine.opportunities.some((o) => o.id === hers?.id), 'it is in her list');
  },
  'opportunities.pipeline.visibility.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Enterprise');
    const message = refused(expect, await call(rest(h, ADMIN), O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Lee')] }), 'invalid_input', 'limiting it to Lee', 'userIds');
    mentions(expect, message, ['Lee'], 'the error names Lee');
    expect.equal((await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline')).visibleTo, null, 'nothing changes');
  },
  'opportunities.pipeline.visibility.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Enterprise');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Sam')] }), `over ${d.surface}`);
    expect.equal((await done(expect, rest(h, ADMIN), O.PipelineGet, { id: p.id }, 'the pipeline')).visibleTo, null, 'nothing changes');
  },
  'opportunities.pipeline.visibility.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Enterprise');
    const admin = rest(h, ADMIN);
    await done(expect, admin, O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Sam')] }, "limiting 'Enterprise' to Sam");
    expect.refused(await call(rest(h, 'Kim'), O.PipelineGet, { id: p.id }), 'not_found', 'Kim no longer sees it');
    await undoLast(h, expect, admin, p.id, 'undoing');
    const back = await done(expect, rest(h, 'Kim'), O.PipelineGet, { id: p.id }, "Kim sees 'Enterprise' again");
    expect.equal(back.visibleTo, null, 'every User who could see it before sees it again');
  },
  'opportunities.pipeline.edit.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const wf = await listening(h, expect, 'Quote follow-up', trigger(W.TRIGGERS.opportunityStage, { pipelineId: p.id, stageId: stage(p, 'Proposal') }));
    const stages = p.stages.map((s) => ({ id: s.id, name: s.name === 'Proposal' ? 'Quote' : s.name }));
    const renamed = await done(expect, rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages }, "renaming Proposal to 'Quote'");
    expect.equal(stage(renamed, 'Quote'), stage(p, 'Proposal'), 'the stage keeps its id');
    const a = await ada(h, expect);
    const o = await opportunity(h, expect, p, 'New', { name: 'Ada website', contactId: a.id });
    await done(expect, rest(h, 'Sam'), O.OpportunityMove, { id: o.id, stageId: stage(renamed, 'Quote') }, "a User moves an Opportunity into 'Quote'");
    await enrolled(h, expect, wf.id, o.id, 'the workflow still starts');
  },
  'opportunities.pipeline.delete.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const wf = await listening(h, expect, 'Sales follow-up', trigger(W.TRIGGERS.opportunityStage, { pipelineId: p.id, stageId: stage(p, 'Negotiation') }));
    const preview = await done(expect, rest(h, ADMIN), O.PipelineDelete, { id: p.id, preview: true }, "asking to delete 'Sales'");
    expect.ok(preview.usedBy.some((u) => u.id === wf.id), `the preview names that workflow, got ${JSON.stringify(preview.usedBy)}`);
    expect.equal(preview.deleted, false, 'before they confirm');
  },
  'opportunities.pipeline.create.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const name = `Sales ${Date.now().toString(36)}`;
    const asked = await askFor(h, expect, ADMIN, 'Set up a sales pipeline for us', [{ tool: 'pipelines.create', input: { name, stages: [{ name: 'New' }, { name: 'Proposal' }, { name: 'Won' }] } }]);
    const card = cardOf(expect, asked, 'pipelines.create', 'the new pipeline');
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, [name, 'New', 'Proposal', 'Won'], 'the card shows the pipeline and its stages');
    expect.equal((await pipelines(h, expect)).filter((p) => p.name === name).length, 0, 'nothing is created until the Admin confirms the card');
  },
} satisfies Bindings;

