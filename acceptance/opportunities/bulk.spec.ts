// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, O, OWNER, R, call, deals, done, forbidden, lastEntry, loggedByAssistant, oneEntryFor, only, pipeline, refused, rest, runBulk, stage, undoLast, waitJob,
  withRole,
} from '../_support/crm.ts';
import { inPipeline, isToday, lostReasons, stagesOf } from './helpers.ts';

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create', 'records.bulk.get', 'opportunities.list'];

export const uses: BindingFile['uses'] = {
  'opportunities.bulk.move.ac1': MADE,
  'opportunities.bulk.move.ac2': [...MADE, 'opportunities.lost-reasons.update'],
  'opportunities.bulk.move.ac3': MADE,
  'opportunities.bulk.move.ac4': [...MADE, 'pipelines.update'],
  'opportunities.bulk.move.ac5': [...MADE, 'activity-log.undo'],
  'opportunities.bulk.move.ac6': MADE,
};

const toStage = (stageId: string) => ({ type: 'update' as const, field: 'stageId', value: stageId });

export default {
  'opportunities.bulk.move.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const ids = (await deals(h, expect, p, 'New', 40)).map((o) => o.id);
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: 'opportunity', selection: { ids }, action: toStage(stage(p, 'Proposal')) }, 'moving 40 to Proposal');
    expect.equal(job.done, 40, 'the job moves all 40');
    expect.equal((await inPipeline(h, expect, p, stage(p, 'Proposal'))).sort(), [...ids].sort(), 'all 40 are in Proposal');
    await oneEntryFor(h, expect, ids, 'the move');
  },
  'opportunities.bulk.move.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await lostReasons(h, expect, ['Price', 'Timing']);
    const ids = (await deals(h, expect, p, 'New', 40)).map((o) => o.id);
    await runBulk(expect, rest(h, 'Sam'), { kind: 'opportunity', selection: { ids }, action: { type: 'update', field: 'status', value: { status: 'lost', lostReason: 'Timing' } } }, 'marking 40 lost');
    const page = await done(expect, rest(h, OWNER), O.OpportunityList, { filter: { field: 'pipelineId', op: 'is', value: p.id }, limit: 500 }, 'the 40');
    expect.equal(page.opportunities.length, 40, 'the 40 are listed');
    for (const o of page.opportunities) {
      expect.ok(o.status === 'lost' && o.lostReason === 'Timing' && isToday(o.closedOn), `lost with the reason 'Timing' and today's close date: ${JSON.stringify([o.status, o.lostReason, o.closedOn])}`);
    }
  },
  'opportunities.bulk.move.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const ids = (await deals(h, expect, p, 'New', 40)).map((o) => o.id);
    await withRole(h, 'Kim', only('opportunities', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, R.BulkStart, { kind: 'opportunity', selection: { ids }, action: toStage(stage(p, 'Proposal')) }), `over ${d.surface}`);
      }
    });
    expect.equal((await inPipeline(h, expect, p, stage(p, 'New'))).length, 40, 'nothing changes');
  },
  'opportunities.bulk.move.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const ids = (await deals(h, expect, p, 'New', 40)).map((o) => o.id);
    await done(expect, rest(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: stagesOf(p, {}, ['Negotiation']) }, "removing 'Negotiation' a moment before");
    refused(expect, await call(rest(h, 'Sam'), R.BulkStart, { kind: 'opportunity', selection: { ids }, action: toStage(stage(p, 'Negotiation')) }), 'invalid_input', 'moving them to the deleted stage', 'action.value');
    expect.equal((await inPipeline(h, expect, p, stage(p, 'New'))).length, 40, 'refused before the job starts; nothing changes');
  },
  'opportunities.bulk.move.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const ids = (await deals(h, expect, p, 'New', 40)).map((o) => o.id);
    const sam = rest(h, 'Sam');
    await runBulk(expect, sam, { kind: 'opportunity', selection: { ids }, action: toStage(stage(p, 'Proposal')) }, 'moving 40 to Proposal');
    const entry = await lastEntry(h, ids[0] ?? '');
    expect.ok(ids.every((id) => entry.lines.some((l) => l.recordId === id)), 'the move is one entry');
    await undoLast(h, expect, sam, ids[0] ?? '', 'undoing');
    expect.equal((await inPipeline(h, expect, p, stage(p, 'New'))).sort(), [...ids].sort(), "all 40 are back in 'New' in one step");
  },
  'opportunities.bulk.move.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const ids = (await deals(h, expect, p, 'New', 40)).map((o) => o.id);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const d = assistant.driver('mcp');
    const job = await done(expect, d, R.BulkStart, { kind: 'opportunity', selection: { ids }, action: toStage(stage(p, 'Proposal')) }, 'the assistant moves them, with no approval');
    await waitJob(expect, d, job.id);
    expect.equal((await inPipeline(h, expect, p, stage(p, 'Proposal'))).length, 40, 'they move');
    await loggedByAssistant(h, expect, ids[0] ?? '', assistant.grant.id, 'Sam', 'the move');
  },
} satisfies Bindings;
