// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  CONFIGURATION,
  EXAMPLE_ID,
  Id,
  dbOf,
  findRecords,
  invalid,
  placeOf,
  recordLines,
  recordTool,
  requireStaff,
  rows,
  saveStates,
  stateOf,
  WORKFLOW_USAGE,
  workflowsUsing,
  type Place,
} from '@mados/record-core';
import { kept, NeedsPerson, notByAPerson, queryBoolean, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Pipeline, PipelineDeleteResult, StageInput } from '../schemas.ts';
import {
  MODULE,
  adminHere,
  insertPipeline,
  loadPipelines,
  logPipeline,
  pipelineOut,
  pipelineState,
  seesPipeline,
  visiblePipeline,
  writePipeline,
  type PipelineRow,
  type PipelineState,
  type StageRow,
} from '../store.ts';
import { moveToStages } from '../opportunity.ts';

const SETTINGS = { module: MODULE, action: 'manage-settings' } as const;
const AGENT_PIPELINE_LIMIT = 20;

type StageIn = z.output<typeof StageInput>;

function checkedStages(given: readonly StageIn[], current: readonly StageRow[]): StageRow[] {
  if (given.length === 0) throw invalid('stages', 'A pipeline needs at least one stage.');
  const seen = new Map<string, number>();
  const ids = new Set<string>();
  return given.map((s, i) => {
    const name = s.name.trim();
    const key = name.toLowerCase();
    if (seen.has(key)) throw invalid(`stages.${i}.name`, `Two stages are named "${name}"; stage names are unique within a pipeline.`);
    seen.set(key, i);
    if (s.probability !== undefined && s.probability !== null && (s.probability < 0 || s.probability > 100 || !Number.isFinite(s.probability))) {
      throw invalid(`stages.${i}.probability`, `A win probability runs from 0 to 100; ${s.probability} is outside it.`);
    }
    const existing = s.id === undefined ? undefined : current.find((c) => c.id === s.id);
    if (s.id !== undefined && !existing) throw invalid(`stages.${i}.id`, `There is no stage ${s.id} in this pipeline; leave the id out to add a stage.`);
    if (s.id !== undefined && ids.has(s.id)) throw invalid(`stages.${i}.id`, `The stage ${s.id} is given twice.`);
    if (s.id !== undefined) ids.add(s.id);
    return {
      id: s.id ?? uuidv7(),
      name,
      color: s.color === undefined ? (existing?.color ?? null) : s.color,
      probability: s.probability === undefined ? (existing?.probability ?? null) : s.probability,
      inReports: s.inReports ?? existing?.inReports ?? true,
    };
  });
}

async function heldByStage(db: ClientBase, place: Place, pipelineId: string): Promise<Map<string, string[]>> {
  const found = await rows<{ id: string; stage_id: string }>(
    db,
    'SELECT id, stage_id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND pipeline_id = $3 ORDER BY id',
    [place.subAccountId, place.accountId, pipelineId],
  );
  const out = new Map<string, string[]>();
  for (const row of found) out.set(row.stage_id, [...(out.get(row.stage_id) ?? []), row.id]);
  return out;
}

async function liveOpportunities(db: ClientBase, place: Place, pipelineId: string): Promise<string[]> {
  return (
    await rows<{ id: string }>(
      db,
      `SELECT o.id FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id
       WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.pipeline_id = $3 AND r.deleted_at IS NULL ORDER BY o.id`,
      [place.subAccountId, place.accountId, pipelineId],
    )
  ).map((r) => r.id);
}

function reordered(live: readonly PipelineRow[], id: string, place: number): { moved: boolean; positions: Map<string, number> } {
  const others = live.filter((p) => p.id !== id);
  const at = Math.min(place, others.length);
  const order = [...others.slice(0, at).map((p) => p.id), id, ...others.slice(at).map((p) => p.id)];
  const moved = order.some((pid, i) => live[i]?.id !== pid);
  return { moved, positions: new Map(order.map((pid, i) => [pid, i])) };
}

function event(context: ToolContext, type: string, pipelineId: string, data: Record<string, unknown> = {}): void {
  context.activity.event({ type, schemaVersion: 1, data: { pipelineId, ...data } });
}

export function pipelineTools(): AnyTool[] {
  const create = recordTool({
    name: 'pipelines.create',
    title: 'Create a pipeline',
    description:
      'Creates a pipeline, last in the list of pipelines, with a name and its stages in board order, each with a name, an optional colour name, an optional win probability (0 to 100) the forecast weights by, and whether it counts in the conversion report (inReports, true unless given). Stage names are unique within a pipeline; stages are kept by id.',
    input: z.object({ name: z.string().trim().min(1).max(200), stages: z.array(StageInput).max(50) }),
    output: Pipeline,
    tables: ['pipelines'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ name: 'Sales', stages: [{ name: 'New' }, { name: 'Proposal', probability: 50 }, { name: 'Negotiation' }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const stages = checkedStages(input.stages, []);
      const [last] = await rows<{ n: number | null }>(db, 'SELECT max(position) AS n FROM pipelines WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
      ]);
      const id = uuidv7();
      const state: PipelineState = { name: input.name, position: (last?.n ?? -1) + 1, stages, visibleTo: null, addPanel: null, ownProbability: false, deletedAt: null };
      const version = await insertPipeline(db, place, id, state);
      logPipeline(context, id, null, { state, version });
      event(context, 'pipelines.created', id);
      return pipelineOut({ id, version, ...state });
    },
  });

  const update = recordTool({
    name: 'pipelines.update',
    title: 'Change a pipeline',
    description:
      'Renames a pipeline, moves it to another place in the list of pipelines (position, 0 for first; the others close up around it in the same change), chooses whether its forecast weights by each Opportunity\'s own win probability (ownProbability), or replaces its stages with a new list in order: give an existing stage\'s id to keep it (renamed, recoloured, reordered, a new win probability, in or out of reports), leave the id out to add one, and leave a stage out to remove it. A removed stage that holds Opportunities needs a kept stage for them in moveTo; the move is part of the same change.',
    input: z.object({
      id: Id,
      version: z.number().int().optional().describe('The version you saw; a newer stored version refuses the save.'),
      name: z.string().trim().min(1).max(200).optional(),
      position: z.number().int().min(0).optional().describe('Its place in the list of pipelines, 0 for first; a number past the end puts it last.'),
      stages: z.array(StageInput).max(50).optional(),
      moveTo: z.record(z.string(), Id).optional().describe('For each removed stage that holds Opportunities: the kept stage they move to.'),
      ownProbability: z
        .boolean()
        .optional()
        .describe("True: the forecast weights each Opportunity by its own win probability (opportunities_update's probability), and by its stage's where it has none. False: by its stage's."),
    }),
    output: Pipeline,
    tables: ['pipelines', 'opportunities', 'records'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Sales 2027' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.position !== undefined) await db.query('SELECT id FROM pipelines WHERE sub_account_id = $1 AND account_id = $2 ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId]);
      const all = input.position === undefined ? [] : await loadPipelines(db, place, null);
      const p = await visiblePipeline(context, place, input.id, { lock: true });
      if (input.version !== undefined && input.version !== p.version) {
        throw invalid('version', `"${p.name}" was changed since version ${input.version}: it is now version ${p.version}, with the stages ${p.stages.map((s) => s.name).join(', ')}.`);
      }
      const next = pipelineState(p);
      if (input.name !== undefined) next.name = input.name;
      const order = input.position === undefined ? null : reordered(all.filter((x) => x.deletedAt === null), p.id, input.position);
      const shifted = order?.moved ? all.filter((x) => x.id !== p.id && x.deletedAt === null && order.positions.get(x.id) !== x.position) : [];
      if (order?.moved) next.position = order.positions.get(p.id) ?? p.position;
      if (input.ownProbability !== undefined) next.ownProbability = input.ownProbability;
      const moves = new Map<string, string>();
      if (input.stages !== undefined) {
        next.stages = checkedStages(input.stages, p.stages);
        const kept = new Set(next.stages.map((s) => s.id));
        const removed = p.stages.filter((s) => !kept.has(s.id));
        const held = await heldByStage(db, place, p.id);
        for (const [from, to] of Object.entries(input.moveTo ?? {})) {
          if (!removed.some((s) => s.id === from)) throw invalid(`moveTo.${from}`, `${from} is not a stage this change removes.`);
          if (!kept.has(to)) throw invalid(`moveTo.${from}`, `${to} is not a stage the pipeline keeps; choose one of ${next.stages.map((s) => s.name).join(', ')}.`);
        }
        for (const stage of removed) {
          const ids = held.get(stage.id) ?? [];
          if (ids.length === 0) continue;
          const to = input.moveTo?.[stage.id];
          if (to === undefined) {
            throw invalid('moveTo', `The stage "${stage.name}" holds ${ids.length} Opportunit${ids.length === 1 ? 'y' : 'ies'}; name a kept stage for them in moveTo.`);
          }
          for (const id of ids) moves.set(id, to);
        }
      }
      const changed = !sameValue(next, pipelineState(p));
      if (!changed && shifted.length === 0) return kept(context, pipelineOut(p));
      if (moves.size > 0) await moveToStages(context, db, place, moves);
      const version = changed ? await writePipeline(db, place, p.id, next) : p.version;
      if (changed) logPipeline(context, p.id, { state: pipelineState(p), version: p.version }, { state: next, version });
      for (const other of shifted) {
        const after = { ...pipelineState(other), position: order?.positions.get(other.id) ?? other.position };
        logPipeline(context, other.id, { state: pipelineState(other), version: other.version }, { state: after, version: await writePipeline(db, place, other.id, after) });
      }
      event(context, 'pipelines.updated', p.id, { moved: moves.size, ...(shifted.length > 0 ? { renumbered: shifted.length } : {}) });
      return pipelineOut({ id: p.id, version, ...next });
    },
  });

  const remove = recordTool({
    name: 'pipelines.delete',
    title: 'Delete a pipeline',
    description:
      'Moves a pipeline and its Opportunities to the trash for 30 days, where they can be restored together. preview: true answers what the delete would do (how many Opportunities, and the workflows, forms and Shared items that use it) and changes nothing. For an agent, a pipeline holding more than 20 Opportunities needs a person\'s approval.',
    input: z.object({ id: Id, preview: z.boolean().default(false) }),
    output: PipelineDeleteResult,
    tables: ['pipelines', 'records'],
    actionClass: 'reversible',
    permission: SETTINGS,
    includes: [WORKFLOW_USAGE],
    sensitive: { kind: 'bulk-delete', appliesTo: () => false },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, preview: true }, { id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.id, { lock: true });
      const ids = await liveOpportunities(db, place, p.id);
      if (input.preview) {
        event(context, 'pipelines.delete-previewed', p.id, { opportunities: ids.length });
        return { pipeline: pipelineOut(p), opportunities: ids.length, usedBy: await workflowsUsing(context, 'pipeline', p.id), deleted: false };
      }
      if (ids.length > AGENT_PIPELINE_LIMIT && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-delete', `"${p.name}" holds ${ids.length} Opportunities, more than ${AGENT_PIPELINE_LIMIT}, so a person must approve deleting it.`);
      }
      const at = new Date(context.now()).toISOString();
      const records = await findRecords(db, place, ids, { lock: true });
      const lines = await saveStates(db, place, [...records.values()].map((record) => ({ record, next: { ...stateOf(record), deletedAt: at } })), () => Promise.resolve([]));
      recordLines(context, lines);
      const next = { ...pipelineState(p), deletedAt: at };
      const version = await writePipeline(db, place, p.id, next);
      logPipeline(context, p.id, { state: pipelineState(p), version: p.version }, { state: next, version });
      event(context, 'pipelines.deleted', p.id, { opportunities: ids.length });
      return { pipeline: pipelineOut({ id: p.id, version, ...next }), opportunities: ids.length, usedBy: [], deleted: true };
    },
  });

  const restore = recordTool({
    name: 'pipelines.restore',
    title: 'Restore a pipeline',
    description: 'Brings a pipeline back from the trash with the Opportunities that went there with it, in the stages they were in.',
    input: z.object({ id: Id }),
    output: Pipeline,
    tables: ['pipelines', 'records'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.id, { lock: true, trash: true });
      const ids = (
        await rows<{ id: string }>(
          db,
          `SELECT o.id FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id
           WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.pipeline_id = $3 AND r.deleted_at = $4 ORDER BY o.id`,
          [place.subAccountId, place.accountId, p.id, p.deletedAt],
        )
      ).map((r) => r.id);
      const records = await findRecords(db, place, ids, { lock: true });
      recordLines(context, await saveStates(db, place, [...records.values()].map((record) => ({ record, next: { ...stateOf(record), deletedAt: null } })), () => Promise.resolve([])));
      const next = { ...pipelineState(p), deletedAt: null };
      const version = await writePipeline(db, place, p.id, next);
      logPipeline(context, p.id, { state: pipelineState(p), version: p.version }, { state: next, version });
      event(context, 'pipelines.restored', p.id, { opportunities: ids.length });
      return pipelineOut({ id: p.id, version, ...next });
    },
  });

  const get = recordTool({
    name: 'pipelines.get',
    title: 'Read a pipeline',
    description: 'A pipeline and its stages in board order. One that is deleted, or limited to other Users, is not found.',
    input: z.object({ id: Id }),
    output: Pipeline,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => pipelineOut(await visiblePipeline(context, placeOf(context.tenant), input.id)),
  });

  const list = recordTool({
    name: 'pipelines.list',
    title: 'List pipelines',
    description: 'Use this to see the pipelines and their stages in order, with the ids opportunities_create, opportunities_list and opportunities_move take. trash: true lists deleted ones instead.',
    input: z.object({ trash: queryBoolean().optional() }),
    output: z.object({ pipelines: z.array(Pipeline) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { trash: true }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const admin = await adminHere(context, place);
      const all = await loadPipelines(db, place, null);
      const trash = input.trash === true;
      return { pipelines: all.filter((p) => (p.deletedAt !== null) === trash && seesPipeline(p, context.visibility.viewerId, admin)).map(pipelineOut) };
    },
  });

  const visibility = recordTool({
    name: 'pipelines.visibility.set',
    title: 'Limit who sees a pipeline',
    description:
      'Limits a pipeline to chosen Users, or opens it to every User again with null. Others then see neither the pipeline nor its Opportunities anywhere, except Opportunities they own. Admins always see every pipeline.',
    input: z.object({ id: Id, userIds: z.array(Id).max(500).nullable() }),
    output: Pipeline,
    tables: ['pipelines'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, userIds: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.id, { lock: true });
      const users = input.userIds === null ? null : [...new Set(input.userIds)].sort();
      if (users) for (const [i, userId] of users.entries()) await requireStaff(db, place, userId, `userIds.${input.userIds?.indexOf(userId) ?? i}`);
      const before = pipelineState(p);
      const next = { ...before, visibleTo: users };
      if (sameValue(before.visibleTo === null ? null : [...before.visibleTo].sort(), users)) {
        return kept(context, pipelineOut(p));
      }
      const version = await writePipeline(db, place, p.id, next);
      logPipeline(context, p.id, { state: before, version: p.version }, { state: next, version });
      event(context, 'pipelines.visibility-changed', p.id);
      return pipelineOut({ id: p.id, version, ...next });
    },
  });

  return [create, update, remove, restore, get, list, visibility];
}
