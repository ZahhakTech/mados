// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, type RecordUndoTarget } from '@mados/record-core';
import { addMonths, dateOf, instantAt, offsetAt } from '@mados/shared/local-time';
import { ToolError, kept, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Id, Instant, TimeZone } from '../schemas.ts';
import { dbOf, findWorkflow, json, saveWorkflow, scopeOf } from '../store.ts';
import { ZONE_READ, timedNow } from '../timed.ts';
import { MODULE, workflowTool } from './common.ts';

export const PAUSE_KIND = 'workflow-scheduled-pause';
export const PAUSE_TOOL = 'workflows.scheduled-pauses.run';
const PAUSE_EVENT = 'workflows.scheduled-pause.due';
export const MOST_PAUSES = 15;
const YEAR_MS = 366 * 86_400_000;

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A scheduled pause names workflows of its own Sub-account by id.' } as const;

interface PauseRow {
  id: string;
  sub_account_id: string;
  account_id: string;
  name: string;
  starts_at: Date;
  ends_at: Date;
  yearly: boolean;
  time_zone: string;
  workflow_ids: string[];
  paused_ids: string[];
  version: string | number;
  deleted_at: Date | null;
}
const COLUMNS = 'id, sub_account_id, account_id, name, starts_at, ends_at, yearly, time_zone, workflow_ids, paused_ids, version, deleted_at';

export const ScheduledPause = z.object({
  id: Id,
  name: z.string(),
  from: Instant,
  to: Instant,
  yearly: z.boolean(),
  timeZone: z.string(),
  workflowIds: z.array(Id),
  active: z.boolean(),
  pausedWorkflowIds: z.array(Id),
});
type ScheduledPause = z.output<typeof ScheduledPause>;

function pauseOut(row: PauseRow, now: number): ScheduledPause {
  return {
    id: row.id,
    name: row.name,
    from: row.starts_at.toISOString(),
    to: row.ends_at.toISOString(),
    yearly: row.yearly,
    timeZone: row.time_zone,
    workflowIds: row.workflow_ids,
    active: row.starts_at.getTime() <= now && now < row.ends_at.getTime(),
    pausedWorkflowIds: row.paused_ids,
  };
}

const stateOf = (row: PauseRow) => json({ id: row.id, name: row.name, from: row.starts_at.toISOString(), to: row.ends_at.toISOString(), yearly: row.yearly, timeZone: row.time_zone, workflowIds: row.workflow_ids, deletedAt: row.deleted_at?.toISOString() ?? null });

function changedLabel(from: unknown, to: unknown) {
  if (!from || typeof from !== 'object' || !('name' in from) || typeof from.name !== 'string') return null;
  if (!to || typeof to !== 'object' || !('name' in to) || typeof to.name !== 'string') return null;
  const { name: before, ...previousRange } = from;
  const { name: after, ...nextRange } = to;
  return before !== after && isDeepStrictEqual(previousRange, nextRange) ? { before: { name: before }, after: { name: after } } : null;
}

async function renamePause(db: ClientBase, place: { subAccountId: string; accountId: string }, id: string, name: string): Promise<PauseRow> {
  const { rows } = await db.query<PauseRow>(`UPDATE workflow_scheduled_pauses SET name = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`, [place.subAccountId, place.accountId, id, name]);
  if (!rows[0]) throw new Error(`scheduled pause ${id} is gone`);
  return rows[0];
}

function logPause(context: ToolContext, before: PauseRow | null, after: PauseRow): void {
  context.activity.change({
    recordKind: PAUSE_KIND,
    recordId: after.id,
    subAccountId: after.sub_account_id,
    before: before === null ? null : stateOf(before),
    after: stateOf(after),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export function yearOn(at: number, zone: string, years = 1): number {
  const wall = new Date(at + offsetAt(at, zone)).toISOString();
  return instantAt(addMonths(dateOf(at, zone), 12 * years), wall.slice(11, 19), zone);
}

function ahead(from: Date, to: Date, zone: string, now: number): [Date, Date] {
  let [f, t] = [from, to];
  for (let k = 1; k <= 50 && t.getTime() <= now; k++) [f, t] = [new Date(yearOn(from.getTime(), zone, k)), new Date(yearOn(to.getTime(), zone, k))];
  return [f, t];
}

type Range = { from: number; to: number; yearly: boolean; zone: string };

function overlap(a: Range, b: Range): boolean {
  const years = (r: Range, span: number): [number, number][] => {
    if (!r.yearly) return [[r.from, r.to]];
    const out: [number, number][] = [];
    for (let k = -span; k <= span; k++) out.push([yearOn(r.from, r.zone, k), yearOn(r.to, r.zone, k)]);
    return out;
  };
  const [wide, near] = a.yearly ? [a, b] : [b, a];
  const span = Math.ceil(Math.abs(a.from - b.from) / YEAR_MS) + 1;
  return years(wide, span).some(([af, at]) => years(near, 1).some(([bf, bt]) => af < bt && bf < at));
}

function ruleProblems(list: readonly (Range & { at: number; name: string; workflowIds: readonly string[] })[]): { path: string; message: string }[] {
  if (list.length > MOST_PAUSES) return [{ path: 'pauses', message: `A Sub-account keeps at most ${MOST_PAUSES} scheduled pauses.` }];
  for (const a of list) {
    for (const b of list) {
      if (b.at <= a.at) continue;
      const shared = a.workflowIds.filter((id) => b.workflowIds.includes(id));
      if (shared.length > 0 && overlap(a, b)) {
        return [{ path: `pauses.${b.at}.workflowIds`, message: `This pause overlaps pause ${a.at + 1}${a.name ? ` (${a.name})` : ''}, and ${shared.length === 1 ? 'a workflow is' : `${shared.length} workflows are`} in both; a workflow is in one pause at a time.` }];
      }
    }
  }
  return [];
}

const eventKey = (id: string, edge: 'start' | 'end') => `workflows.scheduled-pause:${id}:${edge}`;

async function plan(db: ClientBase, given: PauseRow): Promise<PauseRow> {
  await cancelEvents(db, `workflows.scheduled-pause:${given.id}:%`);
  const now = timedNow();
  if (given.deleted_at !== null) return given;
  let row = given;
  if (row.yearly && row.ends_at.getTime() <= now) {
    const [from, to] = ahead(row.starts_at, row.ends_at, row.time_zone, now);
    const { rows } = await db.query<PauseRow>(`UPDATE workflow_scheduled_pauses SET starts_at = $4, ends_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`, [row.sub_account_id, row.account_id, row.id, from, to]);
    row = rows[0] ?? row;
  }
  if (row.ends_at.getTime() <= now) return row;
  for (const edge of ['start', 'end'] as const) {
    const at = edge === 'start' ? Math.max(row.starts_at.getTime(), now) : row.ends_at.getTime();
    await scheduleEvent(db, { key: eventKey(row.id, edge), type: PAUSE_EVENT, at: new Date(at), now, tool: PAUSE_TOOL, data: { pauseId: row.id, edge } });
  }
  return row;
}

async function resumePaused(context: ToolContext, row: PauseRow): Promise<void> {
  const db = dbOf(context);
  for (const id of row.paused_ids) {
    const workflow = await findWorkflow(db, { accountId: row.account_id, subAccountId: row.sub_account_id }, id, { lock: true });
    if (workflow && workflow.status === 'paused') await saveWorkflow(context, workflow, { status: 'published' });
  }
}

async function pausesHere(db: ClientBase, place: { accountId: string; subAccountId: string | null }, lock = false): Promise<PauseRow[]> {
  const { rows } = await db.query<PauseRow>(
    `SELECT ${COLUMNS} FROM workflow_scheduled_pauses WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY starts_at, id ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId],
  );
  return rows;
}

export const scheduledPauseUndoTarget: RecordUndoTarget = {
  includes: ['settings.get'],
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_scheduled_pauses WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state, was) {
    const label = changedLabel(was, state);
    if (label) {
      const row = await renamePause(db, place, id, label.after.name);
      return { version: Number(row.version), put: label };
    }
    const s = state as ReturnType<typeof stateOf> | null;
    const values = [place.subAccountId, place.accountId, id];
    const { rows } = await db.query<PauseRow>(
      s === null
        ? `UPDATE workflow_scheduled_pauses SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`
        : `UPDATE workflow_scheduled_pauses SET name = $4, starts_at = $5, ends_at = $6, yearly = $7, time_zone = $8, workflow_ids = $9, deleted_at = $10, version = version + 1
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
      s === null ? values : [...values, s.name, s.from, s.to, s.yearly, s.timeZone, s.workflowIds, s.deletedAt],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
  async afterUndo(context, place, items) {
    const ranges = items.filter(({ was }) => !(was && typeof was === 'object' && 'name' in was && Object.keys(was).length === 1));
    if (ranges.length === 0) return;
    const db = dbOf(context);
    const live = await pausesHere(db, place, true);
    const [problem] = ruleProblems(live.map((row, at) => ({ at, name: row.name, from: row.starts_at.getTime(), to: row.ends_at.getTime(), yearly: row.yearly, zone: row.time_zone, workflowIds: row.workflow_ids })));
    if (problem) throw new ToolError({ code: 'invalid_input', message: problem.message, fields: [{ path: 'entryId', message: problem.message }] });
    for (const { recordId } of ranges) {
      const { rows } = await db.query<PauseRow>(`SELECT ${COLUMNS} FROM workflow_scheduled_pauses WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, recordId]);
      const row = rows[0];
      if (!row) continue;
      const { rows: cleared } = await db.query<PauseRow>(`UPDATE workflow_scheduled_pauses SET paused_ids = '{}' WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`, [place.subAccountId, place.accountId, recordId]);
      await resumePaused(context, row);
      await plan(db, cleared[0] ?? row);
    }
  },
};

export function pauseTools() {
  const list = workflowTool({
    name: 'workflows.scheduled-pauses.list',
    title: 'List scheduled pauses',
    description: "Use this to read the Sub-account's scheduled pauses: each date and time range (once or every year), the workflows it pauses, and whether it is running now.",
    input: z.object({}),
    output: z.object({ pauses: z.array(ScheduledPause), most: z.number().int() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (_input, context) => {
      const rows = await pausesHere(dbOf(context), context.tenant);
      return { pauses: rows.map((row) => pauseOut(row, timedNow())), most: MOST_PAUSES };
    },
  });

  const update = workflowTool({
    name: 'workflows.scheduled-pauses.update',
    title: 'Set the scheduled pauses',
    description:
      "Use this to set the Sub-account's scheduled pauses, all of them at once: up to 15 date and time ranges (from, to; yearly repeats one every year at the same local date and time in timeZone), each naming the workflows it pauses (ids from workflows.list). During a range its published workflows are paused as workflows.pause does, and they resume at its end. A range left out is removed; one with its id is changed; no workflow may be in two ranges that overlap.",
    input: z.object({
      pauses: z
        .array(
          z.object({
            id: Id.optional(),
            name: z.string().trim().max(200).optional(),
            from: Instant,
            to: Instant,
            yearly: z.boolean().optional(),
            timeZone: TimeZone.optional(),
            workflowIds: z.array(Id).min(1).max(500),
          }),
        )
        .max(MOST_PAUSES),
    }),
    output: z.object({ pauses: z.array(ScheduledPause), most: z.number().int() }),
    tables: ['workflow_scheduled_pauses', 'workflows', 'workflow_pauses'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    includes: ['settings.get'],
    copy: NOT_COPIED,
    examples: [{ pauses: [{ name: 'Christmas closing', from: '2026-12-24T17:00:00.000Z', to: '2026-12-27T08:00:00.000Z', yearly: true, timeZone: 'Europe/London', workflowIds: [EXAMPLE_ID] }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const sub = scope.subAccountId as string;
      const now = timedNow();
      const wanted = input.pauses.map((p, i) => ({ ...p, at: i, fromMs: Date.parse(p.from), toMs: Date.parse(p.to), yearly: p.yearly ?? false, zone: p.timeZone ?? 'UTC', workflowIds: [...new Set(p.workflowIds)] }));
      const problems: { path: string; message: string }[] = [];
      for (const p of wanted) {
        if (p.toMs <= p.fromMs) problems.push({ path: `pauses.${p.at}.to`, message: 'A pause ends after it starts.' });
        else if (p.yearly && p.toMs - p.fromMs >= 365 * 86_400_000) problems.push({ path: `pauses.${p.at}.to`, message: 'A yearly pause is shorter than a year.' });
        else if (!p.yearly && p.toMs <= now && p.id === undefined) problems.push({ path: `pauses.${p.at}.to`, message: 'This pause is already over; give it a time ahead, or make it yearly.' });
      }
      const ids = wanted.flatMap((p) => (p.id === undefined ? [] : [p.id]));
      if (new Set(ids).size !== ids.length) problems.push({ path: 'pauses', message: 'Two pauses carry the same id.' });
      const [rule] = problems.length === 0 ? ruleProblems(wanted.map((p) => ({ at: p.at, name: p.name ?? '', from: p.fromMs, to: p.toMs, yearly: p.yearly, zone: p.zone, workflowIds: p.workflowIds }))) : [];
      if (rule) problems.push(rule);
      const named = [...new Set(wanted.flatMap((p) => p.workflowIds))];
      const { rows: known } = await db.query<{ id: string }>('SELECT id FROM workflows WHERE account_id = $1 AND sub_account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL', [scope.accountId, sub, named]);
      const here = new Set(known.map((r) => r.id));
      for (const p of wanted) if (p.workflowIds.some((id) => !here.has(id))) problems.push({ path: `pauses.${p.at}.workflowIds`, message: 'One of these workflows is not found in this Sub-account.' });
      const old = await pausesHere(db, context.tenant, true);
      for (const p of wanted) if (p.id !== undefined && !old.some((row) => row.id === p.id)) problems.push({ path: `pauses.${p.at}.id`, message: 'This pause is not found; leave its id out to add it.' });
      if (problems.length > 0) throw new ToolError({ code: 'invalid_input', message: problems[0]?.message ?? 'The scheduled pauses cannot be saved.', fields: problems });

      let changed = false;
      for (const row of old) {
        if (wanted.some((p) => p.id === row.id)) continue;
        const { rows } = await db.query<PauseRow>(
          `UPDATE workflow_scheduled_pauses SET deleted_at = now(), paused_ids = '{}', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
          [sub, scope.accountId, row.id],
        );
        await resumePaused(context, row);
        if (rows[0]) {
          logPause(context, row, await plan(db, rows[0]));
          changed = true;
        }
      }
      for (const p of wanted) {
        const was = p.id === undefined ? undefined : old.find((row) => row.id === p.id);
        const sameRange =
          was !== undefined &&
          was.starts_at.getTime() === p.fromMs &&
          was.ends_at.getTime() === p.toMs &&
          was.yearly === p.yearly &&
          was.time_zone === p.zone &&
          was.workflow_ids.length === p.workflowIds.length &&
          was.workflow_ids.every((id) => p.workflowIds.includes(id));
        if (was && sameRange) {
          const name = p.name ?? '';
          if (was.name !== name) {
            logPause(context, was, await renamePause(db, { subAccountId: sub, accountId: scope.accountId }, was.id, name));
            changed = true;
          }
          continue;
        }
        const values = [sub, scope.accountId, was?.id ?? uuidv7(), p.name ?? '', new Date(p.fromMs), new Date(p.toMs), p.yearly, p.zone, p.workflowIds];
        const { rows } = await db.query<PauseRow>(
          was
            ? `UPDATE workflow_scheduled_pauses SET name = $4, starts_at = $5, ends_at = $6, yearly = $7, time_zone = $8, workflow_ids = $9, paused_ids = '{}', version = version + 1
                WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`
            : `INSERT INTO workflow_scheduled_pauses (sub_account_id, account_id, id, name, starts_at, ends_at, yearly, time_zone, workflow_ids) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLUMNS}`,
          values,
        );
        const next = rows[0];
        if (!next) continue;
        if (was) await resumePaused(context, was);
        logPause(context, was ?? null, await plan(db, next));
        changed = true;
      }
      const out = { pauses: (await pausesHere(db, context.tenant)).map((row) => pauseOut(row, now)), most: MOST_PAUSES };
      return changed ? out : kept(context, out);
    },
  });

  const run = workflowTool({
    name: PAUSE_TOOL,
    title: 'Start or end a scheduled pause',
    description: "Pauses the workflows of a scheduled pause at its start, and resumes the ones it paused at its end; a yearly pause then moves a year on. The engine hands it each due event; only the platform calls it.",
    input: DueEvent,
    output: z.object({ paused: z.array(Id), resumed: z.array(Id) }),
    tables: ['workflow_scheduled_pauses', 'workflows', 'workflow_pauses'],
    actionClass: 'compensatable',
    undo: { none: 'A workflow a scheduled pause paused is resumed with workflows.resume; one it resumed is paused with workflows.pause.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    platformCalls: [ZONE_READ],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: PAUSE_EVENT, recordKind: null, recordId: null, data: { pauseId: EXAMPLE_ID, edge: 'start' }, activityId: null, occurredAt: '2026-12-24T17:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const none = () => kept(context, { paused: [], resumed: [] });
      if (!(await takeDue(db, input.eventId))) return none();
      const pauseId = typeof input.data['pauseId'] === 'string' ? input.data['pauseId'] : null;
      const edge = input.data['edge'];
      const sub = context.tenant.subAccountId;
      if (sub === null || pauseId === null) return none();
      const { rows } = await db.query<PauseRow>(`SELECT ${COLUMNS} FROM workflow_scheduled_pauses WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE`, [sub, context.tenant.accountId, pauseId]);
      const row = rows[0];
      if (!row) return none();
      const now = timedNow();
      const LEEWAY_MS = 60_000;
      if (edge === 'start') {
        if (now + LEEWAY_MS < row.starts_at.getTime() || now >= row.ends_at.getTime()) return none();
        const paused: string[] = [];
        for (const id of row.workflow_ids) {
          const workflow = await findWorkflow(db, { accountId: row.account_id, subAccountId: row.sub_account_id }, id, { lock: true });
          if (!workflow || workflow.status !== 'published') continue;
          await saveWorkflow(context, workflow, { status: 'paused', why: { cause: 'schedule', rangeId: row.id } });
          paused.push(id);
        }
        if (paused.length === 0) return none();
        await db.query('UPDATE workflow_scheduled_pauses SET paused_ids = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [sub, row.account_id, row.id, [...new Set([...row.paused_ids, ...paused])]]);
        return { paused, resumed: [] };
      }
      if (now + LEEWAY_MS < row.ends_at.getTime()) {
        await plan(db, row);
        return none();
      }
      const [from, to]: [Date, Date] = row.yearly ? ahead(row.starts_at, row.ends_at, row.time_zone, now + LEEWAY_MS) : [row.starts_at, new Date(Math.max(row.starts_at.getTime() + 1, Math.min(row.ends_at.getTime(), now)))];
      const { rows: next } = await db.query<PauseRow>(
        `UPDATE workflow_scheduled_pauses SET paused_ids = '{}', starts_at = $4, ends_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [sub, row.account_id, row.id, from, to],
      );
      const resumed: string[] = [];
      for (const id of row.paused_ids) {
        const workflow = await findWorkflow(db, { accountId: row.account_id, subAccountId: row.sub_account_id }, id, { lock: true });
        if (!workflow || workflow.status !== 'paused') continue;
        await saveWorkflow(context, workflow, { status: 'published', why: { cause: 'schedule', rangeId: row.id } });
        resumed.push(id);
      }
      if (next[0]) await plan(db, next[0]);
      return resumed.length === 0 && !row.yearly ? none() : { paused: [], resumed };
    },
  });

  return [list, update, run];
}
