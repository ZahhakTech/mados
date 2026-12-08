// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, takeDue } from '@mados/engine';
import { CONFIGURATION, EXAMPLE_ID, Id, dbOf, findRecords, invalid, kept, placeOf, recordTool, rows, stateOf, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SERIES, STATUS, insertObject, liveObject, loadObject, loadObjects, logObject, saveObject, stateOfObject, type ObjectRow } from '../objects.ts';
import { LocalDate, Recurrence, Series, StatusList } from '../schemas.ts';
import { materializeDefaults, statusList, statusOut } from '../statuses.ts';
import { TASK, loadTasks, saveRecord, taskTyped, visibleProject, visibleTask } from '../store.ts';
import { addTask, checkRecords, checkUsers, firstStatus, liveRecords, takeRecords } from '../task.ts';
import { OCCURRENCE_EVENT, SERIES_TOOL, keepReminders, keepSeries, nextOccurrence, readRule, seriesTimingChanged, type Clock } from '../due.ts';
import { databaseNow } from '@mados/db';

const MODULE = 'tasks';

type Rule = z.output<typeof Recurrence>;

export async function visibleSeries(context: ToolContext, place: Place, id: string): Promise<ObjectRow> {
  const found = await liveObject(dbOf(context), place, SERIES, id, true);
  const projectId = (found['projectId'] as string | null) ?? null;
  if (projectId !== null) await visibleProject(context, place, projectId, { trash: true });
  return found;
}

function seriesOut(s: ObjectRow): z.input<typeof Series> {
  return {
    id: s.id,
    title: s['title'] as string,
    description: s['description'] as string,
    assigneeIds: s['assigneeIds'] as string[],
    recordIds: s['recordIds'] as string[],
    projectId: (s['projectId'] as string | null) ?? null,
    recurrence: s['recurrence'] as Rule,
    endsOn: (s['endsOn'] as string | null) ?? null,
    active: s['active'] as boolean,
    nextAt: (s['nextAt'] as string | null) ?? null,
    deletedAt: s.deletedAt,
  };
}

function checkEnd(rule: Rule, endsOn: string | null): void {
  if (endsOn !== null && endsOn < rule.startsOn) throw invalid('endsOn', `The end date ${endsOn} is before the start ${rule.startsOn}.`);
}

function checkRule(rule: Rule, path: string): void {
  const read = readRule(rule);
  if (!read.ok) throw invalid(`${path}.rule`, `${read.problem.part}: ${read.problem.message}`);
}

async function moveTasks(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], to: { id: string; done: boolean }, now: Clock): Promise<void> {
  const records = await findRecords(db, place, ids, { lock: true });
  const typed = await loadTasks(db, place, ids, true);
  const changedCompletion: string[] = [];
  for (const id of ids) {
    const record = records.get(id);
    const row = typed.get(id);
    if (!record || !row) continue;
    const next = { ...taskTyped(row), statusId: to.id };
    if (next.done !== to.done) {
      changedCompletion.push(id);
      next.done = to.done;
      next.completedAt = to.done ? new Date(now()).toISOString() : null;
      next.completedBy = null;
    }
    await saveRecord(context, db, place, TASK, { record, row }, next, stateOf(record));
  }
  await keepReminders(db, place, changedCompletion, now);
}

export function settingsTools(now: Clock): AnyTool[] {
  const statusesGet = recordTool({
    name: 'tasks.statuses.get',
    title: 'Read Task statuses',
    description: "A Project's list of Task statuses, or the Sub-account's default list (for Tasks outside Projects) without projectId, in order, each counting as open or done.",
    input: z.object({ projectId: Id.optional() }),
    output: StatusList,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.projectId !== undefined) await visibleProject(context, place, input.projectId);
      return { projectId: input.projectId ?? null, statuses: (await statusList(db, place, input.projectId ?? null)).map(statusOut) };
    },
  });

  const statusesUpdate = recordTool({
    name: 'tasks.statuses.update',
    title: 'Set Task statuses',
    description:
      "Replaces a Project's list of Task statuses, or the default list, with this one in order: give an existing status's id to keep it (renaming keeps its Tasks), leave the id out to add one, leave one out to remove it. A list keeps at least one open and one done status. A removed status's Tasks move to the kept status moveTo names for it, or else to the list's first status that is open or done as it was.",
    input: z.object({
      projectId: Id.optional(),
      statuses: z.array(z.object({ id: Id.optional(), name: z.string().trim().min(1).max(100), done: z.boolean() })).max(30),
      moveTo: z.record(z.string(), Id).optional(),
    }),
    output: StatusList,
    tables: ['task_statuses', 'tasks', 'records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ statuses: [{ name: 'To do', done: false }, { name: 'Doing', done: false }, { name: 'Done', done: true }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const projectId = input.projectId ?? null;
      if (projectId !== null) await visibleProject(context, place, projectId);
      if (!input.statuses.some((s) => !s.done) || !input.statuses.some((s) => s.done)) {
        throw invalid('statuses', `A list needs at least one open status and one done status; this one has no ${input.statuses.some((s) => s.done) ? 'open' : 'done'} status.`);
      }
      if (projectId === null) await materializeDefaults(db, place);
      const current = await statusList(db, place, projectId, true);
      const rowsById = new Map((await loadObjects(db, place, STATUS, 'id = ANY ($3::uuid[])', [current.map((s) => s.id)], true)).map((r) => [r.id, r]));
      const keptIds = new Set<string>();
      input.statuses.forEach((s, i) => {
        if (s.id === undefined) return;
        if (!current.some((c) => c.id === s.id)) throw invalid(`statuses.${i}.id`, `There is no status ${s.id} in this list; leave the id out to add one.`);
        if (keptIds.has(s.id)) throw invalid(`statuses.${i}.id`, `The status ${s.id} is given twice.`);
        keptIds.add(s.id);
      });
      const removed = current.filter((s) => !keptIds.has(s.id));
      const scope = projectId === null ? 't.project_id IS NULL' : 't.project_id = $4';
      const moves: { from: string; ids: string[]; to: string | undefined; done: boolean }[] = [];
      for (const [from, to] of Object.entries(input.moveTo ?? {})) {
        if (!removed.some((s) => s.id === from)) throw invalid(`moveTo.${from}`, `${from} is not a status this change removes.`);
        if (!keptIds.has(to)) throw invalid(`moveTo.${from}`, `${to} is not a status the list keeps.`);
      }
      for (const status of removed) {
        const held = (
          await rows<{ id: string }>(
            db,
            `SELECT t.id FROM tasks t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.status_id = $3 AND ${scope} ORDER BY t.id`,
            projectId === null ? [place.subAccountId, place.accountId, status.id] : [place.subAccountId, place.accountId, status.id, projectId],
          )
        ).map((r) => r.id);
        if (held.length === 0) continue;
        moves.push({ from: status.id, ids: held, to: input.moveTo?.[status.id], done: status.done });
      }
      let changes = 0;
      const outIds: string[] = [];
      for (const [i, s] of input.statuses.entries()) {
        const next = { projectId, name: s.name, done: s.done, position: i, deletedAt: null };
        const row = s.id === undefined ? undefined : rowsById.get(s.id);
        if (row) {
          if ((await saveObject(context, db, place, STATUS, row, next)) !== null) changes++;
          outIds.push(row.id);
        } else {
          const id = uuidv7();
          const version = await insertObject(db, place, STATUS, id, next);
          logObject(context, STATUS, id, null, { state: next, version });
          outIds.push(id);
          changes++;
        }
      }
      for (const status of removed) {
        const row = rowsById.get(status.id);
        if (row && (await saveObject(context, db, place, STATUS, row, { ...stateOfObject(STATUS, row), deletedAt: (await databaseNow(db)).toISOString() })) !== null) changes++;
      }
      for (const move of moves) {
        const index = move.to === undefined ? Math.max(0, input.statuses.findIndex((s) => s.done === move.done)) : outIds.indexOf(move.to);
        const id = outIds[index];
        const to = input.statuses[index];
        if (id === undefined || to === undefined) throw new Error('a status list kept no status');
        await moveTasks(context, db, place, move.ids, { id, done: to.done }, now);
      }
      if (changes === 0) return kept(context, { projectId, statuses: (await statusList(db, place, projectId)).map(statusOut) });
      context.activity.event({ type: 'tasks.statuses-changed', schemaVersion: 1, data: { projectId, moved: moves.reduce((n, m) => n + m.ids.length, 0) } });
      return { projectId, statuses: (await statusList(db, place, projectId)).map(statusOut) };
    },
  });

  const seriesCreate = recordTool({
    name: 'tasks.recurrences.create',
    title: 'Repeat a Task',
    description:
      'Makes a Task repeat daily, on chosen weekdays, monthly or yearly (an RFC 5545 rule read in a named time zone), with an optional end date. Each occurrence is created at its time as its own Task with the same title, description, assignees and links. Give taskId to repeat an existing Task.',
    input: z.object({
      taskId: Id.optional(),
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(100_000).optional(),
      assigneeIds: z.array(Id).max(50).optional(),
      recordIds: z.array(Id).max(100).optional(),
      projectId: Id.optional(),
      recurrence: Recurrence,
      endsOn: LocalDate.optional(),
    }),
    output: Series,
    tables: ['task_series'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ title: 'Weekly report', recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: '2027-01-04' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const from = input.taskId === undefined ? null : (await visibleTask(context, place, input.taskId)).row;
      const title = input.title ?? from?.title;
      if (title === undefined) throw invalid('title', 'A repeating Task needs a title, or a taskId to repeat.');
      checkRule(input.recurrence, 'recurrence');
      checkEnd(input.recurrence, input.endsOn ?? null);
      const assigneeIds = input.assigneeIds === undefined ? (from?.assigneeIds ?? []) : await checkUsers(db, place, input.assigneeIds, 'assigneeIds');
      const recordIds = await checkRecords(context, place, input.recordIds ?? from?.recordIds ?? []);
      const projectId = input.projectId ?? from?.projectId ?? null;
      if (input.projectId !== undefined) await visibleProject(context, place, input.projectId);
      const id = uuidv7();
      const state = {
        title,
        description: input.description ?? from?.description ?? '',
        assigneeIds,
        recordIds,
        projectId,
        recurrence: input.recurrence,
        endsOn: input.endsOn ?? null,
        active: true,
        nextAt: nextOccurrence(input.recurrence, input.endsOn ?? null, now()),
        deletedAt: null,
      };
      const version = await insertObject(db, place, SERIES, id, state);
      logObject(context, SERIES, id, null, { state, version });
      await keepSeries(db, id, state.nextAt, now);
      return seriesOut({ id, version, ...state });
    },
  });

  const seriesUpdate = recordTool({
    name: 'tasks.recurrences.update',
    title: 'Change a repeating Task',
    description: 'Changes a series for future occurrences only; past ones stay. active: false stops it, and starting it again catches nothing up.',
    input: z.object({
      id: Id,
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(100_000).optional(),
      assigneeIds: z.array(Id).max(50).optional(),
      recurrence: Recurrence.optional(),
      endsOn: LocalDate.nullable().optional(),
      active: z.boolean().optional(),
    }),
    output: Series,
    tables: ['task_series'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, active: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleSeries(context, place, input.id);
      const next = stateOfObject(SERIES, current);
      if (input.title !== undefined) next['title'] = input.title;
      if (input.description !== undefined) next['description'] = input.description;
      if (input.assigneeIds !== undefined) next['assigneeIds'] = await checkUsers(db, place, input.assigneeIds, 'assigneeIds');
      if (input.recurrence !== undefined) {
        checkRule(input.recurrence, 'recurrence');
        next['recurrence'] = input.recurrence;
      }
      if (input.endsOn !== undefined) next['endsOn'] = input.endsOn;
      if (input.active !== undefined) next['active'] = input.active;
      checkEnd(next['recurrence'] as Rule, (next['endsOn'] as string | null) ?? null);
      const reschedule = seriesTimingChanged(current, next);
      if (reschedule) next['nextAt'] = next['active'] ? nextOccurrence(next['recurrence'] as Rule, (next['endsOn'] as string | null) ?? null, now()) : null;
      if ((await saveObject(context, db, place, SERIES, current, next)) === null) return kept(context, seriesOut(current));
      if (reschedule) await keepSeries(db, input.id, (next['nextAt'] as string | null) ?? null, now);
      return seriesOut((await liveObject(db, place, SERIES, input.id)) ?? current);
    },
  });

  const seriesDelete = recordTool({
    name: 'tasks.recurrences.delete',
    title: 'Stop a Task repeating',
    description: 'Deletes a series: no more occurrences are created, and past ones stay.',
    input: z.object({ id: Id }),
    output: Series,
    tables: ['task_series'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleSeries(context, place, input.id);
      const next = { ...stateOfObject(SERIES, current), active: false, nextAt: null, deletedAt: new Date(now()).toISOString() };
      await saveObject(context, db, place, SERIES, current, next);
      await keepSeries(db, input.id, null, now);
      return seriesOut({ ...current, ...next });
    },
  });

  const seriesFire = recordTool({
    name: SERIES_TOOL,
    title: "Make a repeating Task's occurrence",
    description:
      "For the platform's timers only: at a series' next time, makes that occurrence's Task (its title, description, assignees, links and Project, due then), and keeps the time after it. A series stopped, deleted or changed since makes nothing.",
    input: DueEvent,
    output: z.object({ taskId: Id.nullable(), nextAt: z.string().nullable() }),
    tables: ['records', 'tasks', 'task_series'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: MODULE, action: 'create' },
    examples: [{ eventId: EXAMPLE_ID, type: OCCURRENCE_EVENT, recordKind: 'task-series', recordId: EXAMPLE_ID, data: { seriesId: EXAMPLE_ID, at: '2027-01-04T09:00:00.000Z' }, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const seriesId = typeof input.data['seriesId'] === 'string' ? input.data['seriesId'] : null;
      const at = typeof input.data['at'] === 'string' ? input.data['at'] : null;
      const none = (nextAt: string | null = null) => kept(context, { taskId: null, nextAt });
      if (!(await takeDue(db, input.eventId))) return none();
      if (seriesId === null || at === null || Number.isNaN(Date.parse(at))) return none();
      const linked = (row: ObjectRow | null): string[] => (row?.['recordIds'] as string[] | null | undefined) ?? [];
      const seen = linked(await loadObject(db, place, SERIES, seriesId));
      await takeRecords(db, place, seen);
      const series = await loadObject(db, place, SERIES, seriesId, true);
      if (!series || series.deletedAt !== null || series['active'] !== true) return none();
      await takeRecords(db, place, linked(series).filter((id) => !seen.includes(id)));
      const rule = series['recurrence'] as Rule;
      const endsOn = (series['endsOn'] as string | null) ?? null;
      const when = new Date(at).toISOString();
      if (nextOccurrence(rule, endsOn, Date.parse(when)) !== when) return none();
      const nextAt = nextOccurrence(rule, endsOn, Math.max(Date.parse(when) + 1, now()));
      const made = await rows<{ id: string }>(db, 'SELECT id FROM tasks WHERE sub_account_id = $1 AND account_id = $2 AND series_id = $3 AND due_at = $4 LIMIT 1', [
        place.subAccountId,
        place.accountId,
        seriesId,
        when,
      ]);
      let taskId: string | null = null;
      if (made.length === 0) {
        const projectId = (series['projectId'] as string | null) ?? null;
        const status = await firstStatus(db, place, projectId, false);
        taskId = await addTask(context, db, place, {
          title: series['title'] as string,
          description: (series['description'] as string | null) ?? '',
          assigneeIds: (series['assigneeIds'] as string[] | null) ?? [],
          dueAt: when,
          priority: 'normal',
          statusId: status.id,
          done: false,
          completedAt: null,
          completedBy: null,
          projectId,
          parentId: null,
          recordIds: await liveRecords(db, place, linked(series)),
          reminders: [],
          seriesId,
          waitsOn: [],
        });
      }
      const saved = await saveObject(context, db, place, SERIES, series, { ...stateOfObject(SERIES, series), nextAt });
      await keepSeries(db, seriesId, nextAt, now);
      if (taskId === null && saved === null) return none(nextAt);
      return { taskId, nextAt };
    },
  });

  return [statusesGet, statusesUpdate, seriesCreate, seriesUpdate, seriesDelete, seriesFire];
}
