// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import type { Driver, Harness } from '../src/index.ts';
import { OWNER, asAssigned, code, contact, email, must, ok, rest, said, type ContactOut } from './attack-contacts.ts';

export { OWNER, asAssigned, code, contact, email, must, ok, rest, said, type ContactOut };

export interface StageOut {
  id: string;
  name: string;
  probability: number | null;
}

export interface PipelineOut {
  id: string;
  version: number;
  name: string;
  stages: StageOut[];
  visibleTo: string[] | null;
  deletedAt: string | null;
}

export interface OpportunityOut {
  id: string;
  version: number;
  name: string;
  pipelineId: string;
  stageId: string;
  status: string;
  lostReason: string | null;
  value: { amountMicros: number; currency: string };
  ownerId: string | null;
  contactId: string | null;
  closedOn: string | null;
  tags: { name: string }[];
  deletedAt: string | null;
}

export interface TaskOut {
  id: string;
  version: number;
  title: string;
  assigneeIds: string[];
  statusId: string;
  done: boolean;
  projectId: string | null;
  parentId: string | null;
  waitsOn: string[];
  deletedAt: string | null;
}

export interface ProjectOut {
  id: string;
  version: number;
  name: string;
  ownerId: string | null;
  memberIds: string[];
  private: boolean;
  folderId: string | null;
  deletedAt: string | null;
}

const run = newId().slice(-6);
let made = 0;
export function fresh(word: string): string {
  return `${word} ${run}-${++made}`;
}

export const userId = (h: Harness, name: string) => h.world.user(name).id;

export async function pipeline(h: Harness, stages: string[] = ['New', 'Proposal', 'Won'], subAccount = 'Acme', name = fresh('Sales')): Promise<PipelineOut> {
  return ok<PipelineOut>(await rest(h, OWNER, subAccount).call('pipelines.create', { name, stages: stages.map((s) => ({ name: s })) }), `making the pipeline ${name}`);
}

export function stage(p: PipelineOut, name: string): string {
  const found = p.stages.find((s) => s.name === name);
  if (!found) throw new Error(`no stage ${name} in ${p.name}`);
  return found.id;
}

export async function opportunity(h: Harness, p: PipelineOut, input: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<OpportunityOut> {
  const contactId = (input['contactId'] as string | undefined) ?? (await contact(h, {}, d)).id;
  return ok<OpportunityOut>(
    await d.call('opportunities.create', { name: fresh('Deal'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId, ...input }),
    `adding an Opportunity ${JSON.stringify(input)}`,
  );
}

export async function getOpportunity(h: Harness, id: string, d: Driver = rest(h)): Promise<OpportunityOut> {
  return ok<OpportunityOut>(await d.call('opportunities.get', { id }), `reading ${id}`);
}

export interface StoredOpportunity {
  name: string;
  pipeline_id: string;
  stage_id: string;
  status: string;
  amount_micros: string;
  contact_id: string | null;
  deleted_at: Date | null;
  version: string;
}

export async function storedOpportunity(h: Harness, id: string): Promise<StoredOpportunity | undefined> {
  const { rows } = await h.pools.admin.query<StoredOpportunity>(
    `SELECT o.name, o.pipeline_id, o.stage_id, o.status, o.amount_micros::text AS amount_micros, o.contact_id, r.deleted_at, r.version::text AS version
     FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id WHERE o.id = $1`,
    [id],
  );
  return rows[0];
}

export async function openOf(h: Harness, contactId: string, pipelineId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT o.id FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
     WHERE o.contact_id = $1 AND o.pipeline_id = $2 AND o.status = 'open' AND r.deleted_at IS NULL ORDER BY o.id`,
    [contactId, pipelineId],
  );
  return rows.map((r) => r.id);
}

export async function task(h: Harness, input: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<TaskOut> {
  return ok<TaskOut>(await d.call('tasks.create', { title: fresh('Task'), ...input }), `adding a Task ${JSON.stringify(input)}`);
}

export async function getTask(h: Harness, id: string, d: Driver = rest(h)): Promise<TaskOut> {
  return ok<TaskOut>(await d.call('tasks.get', { id }), `reading the Task ${id}`);
}

export async function project(h: Harness, input: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<ProjectOut> {
  return ok<ProjectOut>(await d.call('projects.create', { name: fresh('Project'), ...input }), `adding a Project ${JSON.stringify(input)}`);
}

export async function folder(h: Harness, input: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<{ id: string; parentId: string | null }> {
  return ok(await d.call('projects.folders.create', { name: fresh('Folder'), ...input }), `adding a folder ${JSON.stringify(input)}`);
}

export async function entryAbout(h: Harness, action: string, recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, recordId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}

export async function eventTypes(h: Harness, entryId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ event_type: string | null }>("SELECT event_type FROM outbox_events WHERE activity_id = $1 AND kind = 'business' ORDER BY seq", [entryId]);
  return rows.map((r) => r.event_type ?? '');
}

export async function newestEntry(h: Harness, action: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE action = $1 ORDER BY at DESC, id DESC LIMIT 1', [action]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry`);
  return id;
}

export const undo = (d: Driver, entryId: string) => d.call('activity-log.undo', { entryId });

const entriesIn = async (h: Harness, subAccount: string) =>
  Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id])).rows[0]?.n);

export async function otherTenantsSeeNothing(h: Harness): Promise<void> {
  const p = await pipeline(h);
  const deal = await opportunity(h, p, { value: { amountMicros: 5_000_000 } });
  const t = await task(h);
  const other = await task(h);
  const pr = await project(h);
  const calls: [string, Record<string, unknown>][] = [
    ['pipelines.get', { id: p.id }],
    ['pipelines.update', { id: p.id, name: 'Taken' }],
    ['pipelines.visibility.set', { id: p.id, userIds: null }],
    ['pipelines.delete', { id: p.id }],
    ['opportunities.get', { id: deal.id }],
    ['opportunities.update', { id: deal.id, name: 'Taken' }],
    ['opportunities.move', { id: deal.id, stageId: p.stages[1]?.id }],
    ['opportunities.status.set', { id: deal.id, status: 'won' }],
    ['opportunities.delete', { id: deal.id }],
    ['opportunities.forecast', { pipelineId: p.id }],
    ['opportunities.list', { pipelineId: p.id }],
    ['tasks.get', { id: t.id }],
    ['tasks.update', { id: t.id, title: 'Taken' }],
    ['tasks.complete', { id: t.id }],
    ['tasks.delete', { id: t.id }],
    ['tasks.dependencies.add', { taskId: t.id, waitsOnId: other.id }],
    ['projects.get', { id: pr.id }],
    ['projects.update', { id: pr.id, name: 'Taken' }],
    ['projects.delete', { id: pr.id }],
  ];
  const before = await entriesIn(h, 'Acme');
  for (const who of [h.as('Birch Admin', { subAccount: 'Birch' }), h.as('Owner of Juniper', { subAccount: 'Juniper' }), h.assistant('Birch Admin', { subAccount: 'Birch' })]) {
    for (const d of who.drivers) {
      for (const [tool, input] of calls) {
        const outcome = await d.call(tool, input);
        must(code(outcome) === 'not_found', `${who.label} over ${d.surface}: ${tool} on Acme's object: ${said(outcome)}`);
      }
      const mine = await d.call('tasks.create', { title: 'Mine', parentId: t.id });
      must(code(mine) === 'not_found', `${who.label} over ${d.surface}: a subtask of Acme's Task: ${said(mine)}`);
    }
  }
  must((await entriesIn(h, 'Acme')) === before, 'an entry was written in Acme');
  const now = await storedOpportunity(h, deal.id);
  must(now?.name === deal.name && now.status === 'open' && now.deleted_at === null, `Acme's Opportunity changed: ${JSON.stringify(now)}`);
}

export async function limitedPipelineHidden(h: Harness): Promise<void> {
  const sam = rest(h, 'Sam');
  const p = await pipeline(h);
  const open = await pipeline(h);
  const hidden = await opportunity(h, p, { value: { amountMicros: 7_000_000 } });
  const samOwns = await opportunity(h, p, { ownerId: userId(h, 'Sam'), value: { amountMicros: 3_000_000 } });
  const movable = await opportunity(h, open, { ownerId: userId(h, 'Sam') });
  const limited = ok<PipelineOut>(await rest(h).call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting the pipeline to Kim');
  must(JSON.stringify(limited.visibleTo) === JSON.stringify([userId(h, 'Kim')]), `the pipeline is limited to ${JSON.stringify(limited.visibleTo)}`);
  for (const [tool, input] of [
    ['pipelines.get', { id: p.id }],
    ['opportunities.get', { id: hidden.id }],
    ['opportunities.forecast', { pipelineId: p.id }],
    ['opportunities.list', { pipelineId: p.id }],
    ['opportunities.add-panel.get', { pipelineId: p.id }],
  ] as const) {
    const outcome = await sam.call(tool, input);
    must(code(outcome) === 'not_found', `Sam: ${tool} on the limited pipeline: ${said(outcome)}`);
  }
  const listed = ok<{ pipelines: { id: string }[] }>(await sam.call('pipelines.list', {}), 'Sam listing pipelines');
  must(!listed.pipelines.some((x) => x.id === p.id), 'pipelines.list shows Sam the limited pipeline');
  const all = ok<{ opportunities: { id: string }[]; count: number }>(await sam.call('opportunities.list', { filter: { field: 'pipelineId', op: 'is', value: p.id } }), 'Sam listing');
  must(!all.opportunities.some((o) => o.id === hidden.id), 'opportunities.list shows Sam an Opportunity of the limited pipeline');
  must(all.opportunities.some((o) => o.id === samOwns.id) && all.count === 1, `Sam's own Opportunity of the limited pipeline: ${JSON.stringify(all)}`);
  const added = await sam.call('opportunities.create', { name: 'Sneak', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: (await contact(h)).id });
  must(code(added) === 'not_found', `Sam adding into the limited pipeline: ${said(added)}`);
  const into = await sam.call('opportunities.move', { id: movable.id, pipelineId: p.id, stageId: p.stages[1]?.id });
  must(code(into) === 'not_found', `Sam moving into the limited pipeline: ${said(into)}`);
  ok(await rest(h, 'Kim').call('opportunities.get', { id: hidden.id }), 'Kim reading it');
  ok(await rest(h, 'Acme Admin').call('opportunities.get', { id: hidden.id }), 'the Admin reading it');
}

export async function assignedOnlyHolds(h: Harness): Promise<void> {
  const kim = userId(h, 'Kim');
  const p = await pipeline(h);
  const hers = await opportunity(h, p, { ownerId: kim });
  const theirs = await opportunity(h, p);
  const mine = await task(h, { assigneeIds: [kim] });
  const notMine = await task(h, { assigneeIds: [userId(h, 'Sam')] });
  await asAssigned(h, 'Kim', async () => {
    for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
      ok(await d.call('opportunities.get', { id: hers.id }), `Kim reading her Opportunity over ${d.surface}`);
      ok(await d.call('tasks.get', { id: mine.id }), `Kim reading her Task over ${d.surface}`);
      for (const [tool, input] of [
        ['opportunities.get', { id: theirs.id }],
        ['opportunities.status.set', { id: theirs.id, status: 'won' }],
        ['tasks.get', { id: notMine.id }],
        ['tasks.complete', { id: notMine.id }],
      ] as const) {
        const outcome = await d.call(tool, input);
        must(code(outcome) === 'not_found', `Kim: ${tool} on another's over ${d.surface}: ${said(outcome)}`);
      }
      const board = ok<{ count: number; stages: { count: number }[] }>(await d.call('opportunities.list', { pipelineId: p.id }), 'the board');
      must(board.count === 1 && board.stages.reduce((n, s) => n + s.count, 0) === 1, `Kim's board counts ${JSON.stringify(board)}`);
      const tasks = ok<{ tasks: { id: string }[] }>(await d.call('tasks.list', { filter: { field: 'title', op: 'is', value: [mine.title, notMine.title] } }), 'Kim listing Tasks');
      must(tasks.tasks.map((t) => t.id).join() === mine.id, `Kim's Tasks: ${JSON.stringify(tasks.tasks.map((t) => t.id))}`);
    }
  });
}

export async function privateProjectHidden(h: Harness): Promise<void> {
  const pr = await project(h, { private: true, memberIds: [userId(h, 'Kim')] });
  const t = await task(h, { projectId: pr.id });
  const sam = rest(h, 'Sam');
  for (const [tool, input] of [
    ['projects.get', { id: pr.id }],
    ['tasks.get', { id: t.id }],
    ['tasks.update', { id: t.id, title: 'Seen' }],
    ['tasks.list', { projectId: pr.id }],
  ] as const) {
    const outcome = await sam.call(tool, input);
    must(code(outcome) === 'not_found', `Sam: ${tool} in the private Project: ${said(outcome)}`);
  }
  const listed = ok<{ projects: { id: string }[] }>(await sam.call('projects.list', {}), 'Sam listing Projects');
  must(!listed.projects.some((x) => x.id === pr.id), 'projects.list shows Sam the private Project');
  const tasks = ok<{ tasks: { id: string }[] }>(await sam.call('tasks.list', { filter: { field: 'title', op: 'is', value: t.title } }), 'Sam listing Tasks');
  must(tasks.tasks.length === 0, 'tasks.list shows Sam a Task of the private Project');
  ok(await rest(h, 'Kim').call('tasks.get', { id: t.id }), 'Kim, a member, reading the Task');
}

export async function waitsHold(h: Harness): Promise<void> {
  const first = await task(h);
  const second = await task(h);
  ok(await rest(h).call('tasks.dependencies.add', { taskId: second.id, waitsOnId: first.id }), 'making the second wait on the first');
  const early = await rest(h).call('tasks.complete', { id: second.id });
  const after = await getTask(h, second.id);
  must(early.ok && after.done && after.waitsOn.includes(first.id), `completing a Task that waits on an open one left the wait: ${said(early)}`);
  ok(await rest(h).call('tasks.complete', { id: first.id }), 'completing the first');
  ok(await rest(h).call('tasks.complete', { id: second.id }), 'completing the second once the first is done');
}

export async function moveUndoRoundTrips(h: Harness): Promise<void> {
  const p = await pipeline(h);
  const deal = await opportunity(h, p);
  ok(await rest(h).call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }), 'moving');
  const undone = ok<{ conflicts: unknown[] }>(await undo(rest(h), await entryAbout(h, 'opportunities.move', deal.id)), 'undoing the move');
  must(undone.conflicts.length === 0, `the undo had conflicts: ${JSON.stringify(undone)}`);
  must((await getOpportunity(h, deal.id)).stageId === stage(p, 'New'), 'the undo left the Opportunity in Proposal');
  ok(await rest(h).call('opportunities.move', { id: deal.id, stageId: stage(p, 'Won') }), 'moving again');
  ok(await rest(h).call('opportunities.update', { id: deal.id, name: 'Renamed' }), 'a later edit');
  const late = await undo(rest(h), await entryAbout(h, 'opportunities.move', deal.id));
  must(code(late) === 'invalid_input' || (late.ok && (late.data as { conflicts: unknown[] }).conflicts.length === 1), `undoing a move edited since: ${said(late)}`);
  const after = await getOpportunity(h, deal.id);
  must(after.stageId === stage(p, 'Won') && after.name === 'Renamed', `the later edit was undone: ${JSON.stringify(after)}`);
}

export async function wonRevenueRaised(h: Harness): Promise<void> {
  const p = await pipeline(h);
  const deal = await opportunity(h, p, { value: { amountMicros: 9_000_000 } });
  ok(await rest(h).call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning');
  const won = await eventTypes(h, await entryAbout(h, 'opportunities.status.set', deal.id));
  must(won.includes('opportunities.won-revenue'), `winning raised ${JSON.stringify(won)}`);
  ok(await rest(h).call('opportunities.status.set', { id: deal.id, status: 'open' }), 'reopening');
  const reopened = await eventTypes(h, await entryAbout(h, 'opportunities.status.set', deal.id));
  must(reopened.includes('opportunities.won-revenue'), `reopening raised ${JSON.stringify(reopened)}`);
}
