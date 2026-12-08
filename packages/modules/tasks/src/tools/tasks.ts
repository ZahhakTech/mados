// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Filter,
  Id,
  ListCount,
  Sort,
  actingUser,
  applyValues,
  checkFields,
  checkOperators,
  checkRequired,
  dbOf,
  filterEnv,
  findRecords,
  forbidden,
  hiddenKeys,
  holdRecords,
  invalid,
  json,
  jsonParam,
  listParam,
  loadFields,
  lockRecords,
  mayDo,
  notFound,
  placeOf,
  queryRecords,
  recordLines,
  recordTool,
  listViewer,
  resolveSmartList,
  rows,
  saveStates,
  kept,
  stateOf,
  listCounting,
  listKey,
  readPosition,
  writePosition,
  type Place,
  type RecordInfo,
} from '@mados/record-core';
import { DueEvent, takeDue } from '@mados/engine';
import { actingUserOf, INTERNAL_AGENTS, NeedsPerson, notByAPerson, queryBoolean, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Instant, Priority, Reminder, Task } from '../schemas.ts';
import { statusList, statusesById } from '../statuses.ts';
import {
  PROJECT,
  TASK,
  TASK_OWNED,
  describeTask,
  loadProjects,
  loadTasks,
  saveRecord,
  taskPrivacy,
  taskTyped,
  tasksAdmin,
  visibleProject,
  visibleTask,
  type TaskTyped,
} from '../store.ts';
import { addTask, checkRecords, checkStatus, checkTaken, checkUsers, firstStatus, hiddenOwn, joinPrivateProject, notifyAssigned, readTask, readTasks, takeRecords } from '../task.ts';
import { REMINDER_EVENT, REMINDER_TOOL, keepReminders, reminderTimingChanged, type Clock } from '../due.ts';

const MODULE = 'tasks';
const AGENT_DELETE_LIMIT = 100;
const DEFAULT_LIMIT = 50;

async function liveTasks(db: ClientBase, place: Place, where: string, values: unknown[]): Promise<string[]> {
  return (
    await rows<{ id: string }>(
      db,
      `SELECT t.id FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
       WHERE t.sub_account_id = $1 AND t.account_id = $2 AND r.deleted_at IS NULL AND (${where}) ORDER BY r.created_at, t.id`,
      [place.subAccountId, place.accountId, ...values],
    )
  ).map((r) => r.id);
}

function doneFields(t: TaskTyped, done: boolean, by: string | null, now: number): TaskTyped {
  if (t.done === done) return t;
  return { ...t, done, completedAt: done ? new Date(now).toISOString() : null, completedBy: done ? by : null };
}

async function updateMany(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], change: (t: TaskTyped) => TaskTyped): Promise<void> {
  if (ids.length === 0) return;
  const records = await findRecords(db, place, ids, { lock: true });
  const typed = await loadTasks(db, place, ids, true);
  for (const id of ids) {
    const record = records.get(id);
    const row = typed.get(id);
    if (!record || !row) continue;
    await saveRecord(context, db, place, TASK, { record, row }, change(taskTyped(row)), stateOf(record));
  }
}

async function notifyUnblocked(context: ToolContext, db: ClientBase, place: Place, doneId: string): Promise<void> {
  const waiting = await liveTasks(db, place, 't.waits_on @> ARRAY[$3]::uuid[] AND NOT t.done', [doneId]);
  if (waiting.length === 0) return;
  const typed = await loadTasks(db, place, waiting);
  for (const t of typed.values()) {
    const open = await liveTasks(db, place, 't.id = ANY ($3::uuid[]) AND NOT t.done AND t.id <> $4', [t.waitsOn, doneId]);
    if (open.length > 0 || t.assigneeIds.length === 0) continue;
    context.activity.event({ type: 'tasks.can-start', schemaVersion: 1, recordKind: TASK, recordId: t.id, data: json({ taskId: t.id, userIds: t.assigneeIds, title: t.title }) });
  }
}

async function requireEditOrAssignee(context: ToolContext, place: Place, t: TaskTyped): Promise<void> {
  const user = actingUser(context.tenant);
  if (user !== null && t.assigneeIds.includes(user)) return;
  if (user === null || !(await mayDo(context, place, MODULE, 'edit'))) throw forbidden('Only an assignee, or a User who may edit Tasks, may complete or reopen this Task.');
}

function withStatusIds(filter: Filter | null, byName: Map<string, string[]>, path = 'filter'): Filter | null {
  if (filter === null) return null;
  if ('all' in filter) return { all: filter.all.map((f, i) => withStatusIds(f, byName, `${path}.all.${i}`) ?? { all: [] }) };
  if ('any' in filter) return { any: filter.any.map((f, i) => withStatusIds(f, byName, `${path}.any.${i}`) ?? { any: [] }) };
  if (filter.field !== 'status') return filter;
  if (filter.op === 'empty' || filter.op === 'not_empty') return { ...filter, field: 'statusId' };
  if (filter.op !== 'is' && filter.op !== 'is_not') throw invalid(`${path}.op`, 'A status is matched with "is" or "is_not".');
  const names = Array.isArray(filter.value) ? filter.value : [filter.value];
  const ids: string[] = [];
  for (const name of names) {
    const found = byName.get(String(name).toLowerCase());
    if (!found) throw invalid(`${path}.value`, `There is no status "${String(name)}" in the list in scope.`);
    for (const item of found) ids.push(item);
  }
  return { field: 'statusId', op: filter.op, value: ids };
}

export function taskTools(now: Clock): AnyTool[] {
  const create = recordTool({
    name: 'tasks.create',
    title: 'Add a Task',
    description:
      'Use this to add a Task with a title, a due date, assignees (ids from users_list) and the Records it is about, such as a Contact. Each assignee gets a Notification.',
    input: z.object({
      title: z.string().trim().min(1).max(500),
      description: z.string().max(100_000).optional(),
      recordIds: z.array(Id).max(100).default([]),
      assigneeIds: z.array(Id).max(50).default([]),
      dueAt: Instant.optional(),
      priority: Priority.optional(),
      statusId: Id.optional(),
      projectId: Id.optional(),
      parentId: Id.optional().describe('Makes it a subtask of this Task.'),
      tags: z.array(z.string()).optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: Task,
    tables: ['records', 'tasks', 'record_state', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    needs: [{ action: 'edit', for: 'adding a subtask', when: (input) => input.parentId !== undefined }],
    examples: [{ title: 'Call back', dueAt: '2027-01-15T10:00:00.000Z', priority: 'high' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let projectId = input.projectId ?? null;
      if (input.parentId !== undefined) {
        const parent = await visibleTask(context, place, input.parentId);
        if (parent.row.parentId !== null) throw invalid('parentId', `"${parent.row.title}" is itself a subtask; subtasks go one level deep.`);
        if (input.projectId !== undefined && input.projectId !== parent.row.projectId) {
          throw invalid('projectId', `A subtask is in its parent's Project; "${parent.row.title}" is ${parent.row.projectId === null ? 'in no Project' : 'in another one'}. Leave projectId out.`);
        }
        projectId = parent.row.projectId;
      }
      if (projectId !== null) await visibleProject(context, place, projectId);
      const assigneeIds = await checkUsers(db, place, input.assigneeIds, 'assigneeIds');
      const recordIds = await checkRecords(context, place, input.recordIds, projectId === null ? [] : [projectId]);
      const status = input.statusId === undefined ? await firstStatus(db, place, projectId, false) : await checkStatus(db, place, projectId, input.statusId);
      const user = actingUser(context.tenant);
      const typed: TaskTyped = {
        title: input.title,
        description: input.description ?? '',
        assigneeIds,
        dueAt: input.dueAt === undefined ? null : new Date(input.dueAt).toISOString(),
        priority: input.priority ?? 'normal',
        statusId: status.id,
        done: status.done,
        completedAt: status.done ? new Date(context.now()).toISOString() : null,
        completedBy: status.done ? user : null,
        projectId,
        parentId: input.parentId ?? null,
        recordIds,
        reminders: [],
        seriesId: null,
        waitsOn: [],
      };
      const id = await addTask(context, db, place, typed, { tags: input.tags, fields: input.fields });
      await joinPrivateProject(context, db, place, projectId, assigneeIds);
      return readTask(db, place, id, context);
    },
  });

  const get = recordTool({
    name: 'tasks.get',
    title: 'Read a Task',
    description: 'Use this to read one Task by its id (from tasks_list): its status, assignees, due date, subtasks, links and reminders.',
    input: z.object({ id: Id }),
    output: Task,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    mcp: { core: true },
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      await visibleTask(context, place, input.id);
      return readTask(dbOf(context), place, input.id, context);
    },
  });

  const update = recordTool({
    name: 'tasks.update',
    title: 'Edit a Task',
    description:
      'Use this to change a Task (id from tasks_list): its title, description, assignees, due date, priority, status, links or Project. assigneeIds replaces the whole list, and new assignees get a Notification.',
    input: z.object({
      id: Id,
      version: z.number().int().optional().describe('The version you saw; a newer stored version refuses the save.'),
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(100_000).optional(),
      assigneeIds: z.array(Id).max(50).optional(),
      dueAt: Instant.nullable().optional(),
      priority: Priority.optional(),
      statusId: Id.optional(),
      projectId: Id.nullable().optional(),
      recordIds: z.array(Id).max(100).optional(),
      fields: z.record(z.string(), z.unknown()).optional(),
    }),
    output: Task,
    tables: ['records', 'tasks', 'projects', 'record_state', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, priority: 'urgent' }, { id: EXAMPLE_ID, title: 'Call back today' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const staleVersion = (found: { record: RecordInfo; row: TaskTyped }): void => {
        if (input.version !== undefined && input.version !== found.record.version) {
          throw invalid('version', `${describeTask(found.row)} was changed since version ${input.version}: it is now version ${found.record.version}. Read it again and save your change on top.`);
        }
      };
      let linked: { ids: string[]; subtasks: string[]; projects: string[] } | undefined;
      if (input.recordIds !== undefined) {
        const seen = await visibleTask(context, place, input.id);
        staleVersion(seen);
        const subtasks = await liveTasks(db, place, 't.parent_id = $3', [seen.row.id]);
        const kinds = await findRecords(db, place, input.recordIds);
        const projects = [...new Set(input.recordIds)].filter((id) => kinds.get(id)?.kind === PROJECT);
        const own = new Set([seen.row.id, ...subtasks, ...projects]);
        await takeRecords(db, place, input.recordIds.filter((id) => !own.has(id)));
        linked = { ids: input.recordIds, subtasks, projects };
      }
      const current = await visibleTask(context, place, input.id, { lock: true });
      const { record, row } = current;
      staleVersion(current);
      let recordIds: string[] | undefined;
      if (linked !== undefined) {
        const ids = linked.ids;
        const projectId = input.projectId === undefined ? row.projectId : input.projectId;
        const moving = projectId !== row.projectId;
        const subtasks = linked.subtasks.filter((id) => ids.includes(id));
        if (moving) await lockRecords(db, place, subtasks);
        else await holdRecords(db, place, subtasks);
        const changing = projectId !== null && (moving || input.assigneeIds !== undefined) && linked.projects.includes(projectId);
        if (changing) await lockRecords(db, place, linked.projects);
        else await holdRecords(db, place, linked.projects);
        recordIds = await checkTaken(context, place, ids);
      }
      let next = taskTyped(row);
      if (input.title !== undefined) next.title = input.title;
      if (input.description !== undefined) next.description = input.description;
      if (input.priority !== undefined) next.priority = input.priority;
      if (input.dueAt !== undefined) next.dueAt = input.dueAt === null ? null : new Date(input.dueAt).toISOString();
      if (input.dueAt === null) next.reminders = [];
      if (recordIds !== undefined) next.recordIds = recordIds;
      const added: string[] = [];
      if (input.assigneeIds !== undefined) {
        next.assigneeIds = await checkUsers(db, place, input.assigneeIds, 'assigneeIds');
        for (const item of next.assigneeIds.filter((id) => !row.assigneeIds.includes(id))) added.push(item);
      }
      let movedSubtasks: string[] = [];
      if (input.projectId !== undefined && input.projectId !== row.projectId) {
        if (row.parentId !== null) throw invalid('projectId', 'A subtask stays in its parent\'s Project; move the parent instead.');
        if (input.projectId !== null) await visibleProject(context, place, input.projectId);
        next.projectId = input.projectId;
        movedSubtasks = await liveTasks(db, place, 't.parent_id = $3', [row.id]);
      }
      const user = actingUser(context.tenant);
      if (input.statusId !== undefined) {
        const status = await checkStatus(db, place, next.projectId, input.statusId);
        next.statusId = status.id;
        next = doneFields(next, status.done, user, context.now());
      } else if (next.projectId !== row.projectId) {
        const list = await statusList(db, place, next.projectId);
        if (!list.some((s) => s.id === next.statusId)) next.statusId = (await firstStatus(db, place, next.projectId, next.done)).id;
      }
      const shared = stateOf(record);
      if (input.fields !== undefined) {
        const defs = await loadFields(db, place, TASK);
        shared.fields = applyValues(defs, record.fields, input.fields, hiddenKeys(defs, context.visibility));
        checkRequired(defs, shared.fields, 'fields', record.fields);
      }
      const version = await saveRecord(context, db, place, TASK, current, next, shared);
      if (version === null) return kept(context, await readTask(db, place, row.id, context));
      if (movedSubtasks.length) {
        const list = await statusList(db, place, next.projectId);
        await updateMany(context, db, place, movedSubtasks, (t) => ({ ...t, projectId: next.projectId, statusId: list.some((s) => s.id === t.statusId) ? t.statusId : (list.find((s) => s.done === t.done) ?? list[0])?.id ?? t.statusId }));
      }
      notifyAssigned(context, row.id, added, next.title);
      if (reminderTimingChanged(row, next)) await keepReminders(db, place, [row.id], now);
      await joinPrivateProject(context, db, place, next.projectId, next.projectId !== row.projectId ? next.assigneeIds : added);
      if (next.done && !row.done) await notifyUnblocked(context, db, place, row.id);
      context.activity.event({ type: 'tasks.updated', schemaVersion: 1, recordKind: TASK, recordId: row.id, data: { taskId: row.id } });
      return readTask(db, place, row.id, context);
    },
  });

  const complete = recordTool({
    name: 'tasks.complete',
    title: 'Complete a Task',
    description:
      'Use this to mark a Task done (id from tasks_list). Its open subtasks stay open unless completeSubtasks is true.',
    input: z.object({ id: Id, completeSubtasks: z.boolean().default(false) }),
    output: Task,
    tables: ['records', 'tasks'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, completeSubtasks: true }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleTask(context, place, input.id, { lock: true });
      const { record, row } = current;
      await requireEditOrAssignee(context, place, row);
      if (row.done) return kept(context, await readTask(db, place, row.id, context));
      const subtasks = input.completeSubtasks ? await liveTasks(db, place, 't.parent_id = $3 AND NOT t.done', [row.id]) : [];
      const user = actingUser(context.tenant);
      const status = await firstStatus(db, place, row.projectId, true);
      await saveRecord(context, db, place, 'task', current, doneFields({ ...taskTyped(row), statusId: status.id }, true, user, context.now()), stateOf(record));
      await updateMany(context, db, place, subtasks, (t) => doneFields({ ...t, statusId: status.id }, true, user, context.now()));
      await keepReminders(db, place, [row.id, ...subtasks], now);
      context.activity.event({ type: 'tasks.completed', schemaVersion: 1, recordKind: TASK, recordId: row.id, data: json({ taskId: row.id, completedBy: user, recordIds: row.recordIds }) });
      await notifyUnblocked(context, db, place, row.id);
      return readTask(db, place, row.id, context);
    },
  });

  const reopen = recordTool({
    name: 'tasks.reopen',
    title: 'Reopen a Task',
    description: 'Marks a done Task open again, in the first open status of its list.',
    input: z.object({ id: Id }),
    output: Task,
    tables: ['records', 'tasks'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleTask(context, place, input.id, { lock: true });
      const { record, row } = current;
      await requireEditOrAssignee(context, place, row);
      if (!row.done) return kept(context, await readTask(db, place, row.id, context));
      const status = await firstStatus(db, place, row.projectId, false);
      await saveRecord(context, db, place, 'task', current, doneFields({ ...taskTyped(row), statusId: status.id }, false, null, context.now()), stateOf(record));
      await keepReminders(db, place, [row.id], now);
      context.activity.event({ type: 'tasks.reopened', schemaVersion: 1, recordKind: TASK, recordId: row.id, data: { taskId: row.id } });
      return readTask(db, place, row.id, context);
    },
  });

  const remove = recordTool({
    name: 'tasks.delete',
    title: 'Delete a Task',
    description: 'Moves a Task and its subtasks to the trash for 30 days, where they can be restored together.',
    input: z.object({ id: Id }),
    output: Task,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'bulk-delete', appliesTo: () => false },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleTask(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt !== null) return kept(context, await readTask(db, place, row.id, context));
      await agentDeleteLimit(context, 'tasks.delete', place.accountId, 'Tasks');
      const at = new Date(context.now()).toISOString();
      const ids = [row.id, ...(await liveTasks(db, place, 't.parent_id = $3', [row.id]))];
      const records = await findRecords(db, place, ids, { lock: true });
      recordLines(context, await saveStates(db, place, [...records.values()].map((r) => ({ record: r, next: { ...stateOf(r), deletedAt: at } })), () => Promise.resolve([])));
      await keepReminders(db, place, ids, now);
      context.activity.event({ type: 'tasks.deleted', schemaVersion: 1, recordKind: TASK, recordId: row.id, data: { taskId: row.id, subtasks: ids.length - 1 } });
      return readTask(db, place, row.id, context);
    },
  });

  const restore = recordTool({
    name: 'tasks.restore',
    title: 'Restore a Task',
    description: 'Brings a Task back from the trash with the subtasks that went there with it.',
    input: z.object({ id: Id }),
    output: Task,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleTask(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt === null) throw notFound();
      const holders = await findRecords(db, place, [row.projectId, row.parentId].filter((h): h is string => h !== null));
      if ([...holders.values()].some((h) => h.deletedAt !== null)) {
        const what = row.parentId !== null && (holders.get(row.parentId)?.deletedAt ?? null) !== null ? 'its parent Task' : 'its Project';
        throw invalid('id', `"${row.title}" is in ${what}, which is in the trash; restore that first.`);
      }
      const subtasks = (
        await rows<{ id: string }>(
          db,
          `SELECT t.id FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
           WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.parent_id = $3 AND r.deleted_at = $4`,
          [place.subAccountId, place.accountId, row.id, record.deletedAt],
        )
      ).map((r) => r.id);
      const records = await findRecords(db, place, [row.id, ...subtasks], { lock: true });
      recordLines(context, await saveStates(db, place, [...records.values()].map((r) => ({ record: r, next: { ...stateOf(r), deletedAt: null } })), () => Promise.resolve([])));
      await keepReminders(db, place, [row.id, ...subtasks], now);
      context.activity.event({ type: 'tasks.restored', schemaVersion: 1, recordKind: TASK, recordId: row.id, data: { taskId: row.id } });
      return readTask(db, place, row.id, context);
    },
  });

  const list = recordTool({
    name: 'tasks.list',
    title: 'List Tasks',
    description:
      "Use this to find Tasks: a User's (assigneeId, from users_list), a Project's, or those due between dueFrom and dueTo, filtered and sorted. Returns each Task's id, title, status, assignees and due date, a page at a time.",
    input: z.object({
      assigneeId: Id.optional(),
      projectId: Id.optional(),
      dueFrom: Instant.optional(),
      dueTo: Instant.optional(),
      filter: jsonParam(Filter).optional(),
      sort: listParam(jsonParam(Sort)).optional(),
      groupBy: z.enum(['project', 'status', 'assignee', 'priority']).optional(),
      smartListId: Id.optional(),
      trash: queryBoolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      count: ListCount,
    }),
    output: z.object({
      tasks: z.array(Task),
      count: z.number().int(),
      cursor: z.string().nullable(),
      groups: z.array(z.object({ key: z.string().nullable(), label: z.string(), taskIds: z.array(Id) })).optional(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { filter: { field: 'priority', op: 'is', value: 'high' }, sort: [{ field: 'dueAt', direction: 'asc' }] }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const trash = input.trash === true;
      if (input.projectId !== undefined) await visibleProject(context, place, input.projectId);
      const env = await filterEnv(db, place, TASK, context);
      const statuses =
        input.projectId !== undefined
          ? await statusList(db, place, input.projectId)
          : [
              ...(await statusList(db, place, null)),
              ...(await rows<{ id: string; name: string }>(db, 'SELECT id, name FROM task_statuses WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [
                place.subAccountId,
                place.accountId,
              ])),
            ];
      const byName = new Map<string, string[]>();
      for (const s of statuses) byName.set(s.name.toLowerCase(), [...new Set([...(byName.get(s.name.toLowerCase()) ?? []), s.id])]);
      let filter = withStatusIds(input.filter ?? null, byName);
      let sort = input.sort ?? [];
      checkFields(env, filter, [], sort);
      checkOperators(env, filter);
      if (input.smartListId !== undefined) {
        const resolved = await resolveSmartList(db, place, input.smartListId, listViewer(context.tenant, context.visibility.viewerId), context.visibility);
        if (!resolved || resolved.list.kind !== TASK) throw notFound();
        if (resolved.broken.length) return { tasks: [], count: 0, cursor: null };
        if (resolved.list.filter) filter = filter ? { all: [resolved.list.filter, filter] } : resolved.list.filter;
        if (sort.length === 0) sort = resolved.list.sort;
      }
      const parts: Filter[] = [];
      if (input.assigneeId !== undefined) parts.push({ field: 'assigneeIds', op: 'is', value: input.assigneeId });
      if (input.projectId !== undefined) parts.push({ field: 'projectId', op: 'is', value: input.projectId });
      if (filter) parts.push(filter);
      const whole: Filter | null = parts.length === 0 ? null : parts.length === 1 ? (parts[0] ?? null) : { all: parts };
      const admin = await tasksAdmin(context, place);
      const privacy = admin ? null : taskPrivacy(context.visibility.viewerId);
      const due = input.dueFrom !== undefined || input.dueTo !== undefined;
      const where = (param: (value: unknown) => string) => {
        const out: string[] = [];
        if (privacy) out.push(`(${privacy(param)})`);
        if (due) {
          out.push(
            `EXISTS (SELECT 1 FROM tasks d WHERE d.sub_account_id = r.sub_account_id AND d.account_id = r.account_id AND d.id = r.id
               AND d.due_at >= coalesce(${param(input.dueFrom ?? null)}::timestamptz, '-infinity') AND d.due_at < coalesce(${param(input.dueTo ?? null)}::timestamptz, 'infinity'))`,
          );
        }
        return out.length ? out.join(' AND ') : 'true';
      };
      const key = listKey({ kind: TASK, filter: whole, sort, trash, due: [input.dueFrom ?? null, input.dueTo ?? null], smartListId: input.smartListId ?? null });
      const { offset, asOf } = readPosition(input.cursor, key);
      const limit = input.limit ?? DEFAULT_LIMIT;
      const result = await queryRecords(db, env, context.visibility, { filter: whole, sort, limit, offset, asOf, trash, where, owned: TASK_OWNED, ...listCounting(input.count) });
      if (result.broken.length) return { tasks: [], count: 0, cursor: null };
      const tasks = await readTasks(db, place, result.ids, context);
      const out: { tasks: typeof tasks; count: number; cursor: string | null; groups?: { key: string | null; label: string; taskIds: string[] }[] } = {
        tasks,
        count: result.count,
        cursor: result.next ? writePosition(result.next.offset, key, result.next.asOf ?? new Date(context.now()).toISOString()) : null,
      };
      if (input.groupBy !== undefined && !hiddenOwn(context.visibility).has(GROUPED_BY[input.groupBy])) out.groups = await groupsOf(db, place, tasks, input.groupBy, input.projectId ?? null);
      return out;
    },
  });

  const depAdd = recordTool({
    name: 'tasks.dependencies.add',
    title: 'Make a Task wait on another',
    description: 'Makes a Task wait on another; its assignees get a Notification when everything it waits on is done. Circular waits are refused. Both Tasks show the link.',
    input: z.object({ taskId: Id, waitsOnId: Id }),
    output: Task,
    tables: ['records', 'tasks'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ taskId: EXAMPLE_ID, waitsOnId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.taskId === input.waitsOnId) throw invalid('waitsOnId', 'A Task cannot wait on itself.');
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('tasks.waits:' || $1, 0))`, [place.subAccountId]);
      const current = await visibleTask(context, place, input.taskId, { lock: true });
      const other = await visibleTask(context, place, input.waitsOnId);
      if (current.row.waitsOn.includes(input.waitsOnId)) return kept(context, await readTask(db, place, input.taskId, context));
      const seen = new Set<string>();
      let frontier = [input.waitsOnId];
      while (frontier.length) {
        const typed = await loadTasks(db, place, frontier);
        const nextIds: string[] = [];
        for (const t of typed.values()) {
          for (const w of t.waitsOn) {
            if (w === input.taskId) throw invalid('waitsOnId', `"${other.row.title}" already waits on "${current.row.title}", so this wait would be circular.`);
            if (!seen.has(w)) {
              seen.add(w);
              nextIds.push(w);
            }
          }
        }
        frontier = nextIds;
      }
      await saveRecord(context, db, place, 'task', current, { ...taskTyped(current.row), waitsOn: [...current.row.waitsOn, input.waitsOnId] }, stateOf(current.record));
      return readTask(db, place, input.taskId, context);
    },
  });

  const depRemove = recordTool({
    name: 'tasks.dependencies.remove',
    title: 'Remove a wait between Tasks',
    description: 'Stops a Task waiting on another.',
    input: z.object({ taskId: Id, waitsOnId: Id }),
    output: Task,
    tables: ['records', 'tasks'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ taskId: EXAMPLE_ID, waitsOnId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleTask(context, place, input.taskId, { lock: true });
      if (!current.row.waitsOn.includes(input.waitsOnId)) return kept(context, await readTask(db, place, input.taskId, context));
      await saveRecord(context, db, place, 'task', current, { ...taskTyped(current.row), waitsOn: current.row.waitsOn.filter((w) => w !== input.waitsOnId) }, stateOf(current.record));
      return readTask(db, place, input.taskId, context);
    },
  });

  const reminders = recordTool({
    name: 'tasks.reminders.set',
    title: "Set a Task's reminders",
    description: "Replaces a Task's reminders, each some minutes before it is due. At each one, its assignees get a Notification unless it is done; reminders move with the due time.",
    input: z.object({ id: Id, reminders: z.array(Reminder).max(10) }),
    output: Task,
    tables: ['records', 'tasks'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, reminders: [{ minutesBefore: 60 }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleTask(context, place, input.id, { lock: true });
      if (input.reminders.length && current.row.dueAt === null) throw invalid('reminders', `"${current.row.title}" has no due date; a reminder needs a due date to count back from.`);
      const next = [...new Map(input.reminders.map((r) => [r.minutesBefore, r])).values()].sort((a, b) => b.minutesBefore - a.minutesBefore);
      if (sameValue(next, current.row.reminders)) return kept(context, await readTask(db, place, input.id, context));
      await saveRecord(context, db, place, 'task', current, { ...taskTyped(current.row), reminders: next }, stateOf(current.record));
      await keepReminders(db, place, [input.id], now);
      return readTask(db, place, input.id, context);
    },
  });

  const remind = recordTool({
    name: REMINDER_TOOL,
    title: "Send a Task's reminder",
    description:
      "For the platform's timers only: at a reminder's time, tells the Task's assignees it is coming due, unless the Task is done, gone, or its due time or reminders changed since.",
    input: DueEvent,
    output: z.object({ taskId: Id.nullable(), userIds: z.array(Id) }),
    tables: ['outbox_events'],
    actionClass: 'irreversible',
    undo: { none: 'A reminder sent stays sent.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ eventId: EXAMPLE_ID, type: REMINDER_EVENT, recordKind: TASK, recordId: EXAMPLE_ID, data: { taskId: EXAMPLE_ID, dueAt: '2027-01-15T10:00:00.000Z', minutesBefore: 60 }, activityId: null, occurredAt: '2027-01-15T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const taskId = typeof input.data['taskId'] === 'string' ? input.data['taskId'] : null;
      const minutesBefore = input.data['minutesBefore'];
      const none = () => kept(context, { taskId: null, userIds: [] });
      if (!(await takeDue(db, input.eventId)) || input.missed === true) return none();
      if (taskId === null || typeof minutesBefore !== 'number') return none();
      const found = (await findRecords(db, place, [taskId])).get(taskId);
      const t = (await loadTasks(db, place, [taskId])).get(taskId);
      if (!found || found.deletedAt !== null || !t || t.done || t.dueAt === null || t.assigneeIds.length === 0) return none();
      if (Date.parse(t.dueAt) !== Date.parse(String(input.data['dueAt'])) || !t.reminders.some((r) => r.minutesBefore === minutesBefore)) return none();
      context.activity.event({
        type: 'tasks.reminded',
        schemaVersion: 1,
        recordKind: TASK,
        recordId: taskId,
        data: json({
          taskId,
          dueAt: t.dueAt,
          minutesBefore,
          notify: { userIds: t.assigneeIds, kind: 'task.due', title: `"${t.title}" is due at ${t.dueAt.slice(11, 16)} UTC`, body: `A reminder ${minutesBefore} minutes before it is due.`, recordId: taskId },
        }),
      });
      return { taskId, userIds: t.assigneeIds };
    },
  });

  return [create, get, update, complete, reopen, remove, restore, list, depAdd, depRemove, reminders, remind];
}

export async function agentDeleteLimit(context: ToolContext, action: string, accountId: string, words: string): Promise<void> {
  const sponsor = actingUserOf(context.tenant.principal);
  if (!notByAPerson(context) || sponsor === null || context.approved === true) return;
  const [counted] = await rows<{ n: string }>(
    dbOf(context),
    `SELECT count(*) AS n FROM activity_log
     WHERE account_id = $1 AND action = $2 AND on_behalf_of = $3 AND principal_kind = ANY ($4::text[]) AND at > now() - interval '30 days' AND undo_of IS NULL`,
    [accountId, action, sponsor, [...INTERNAL_AGENTS]],
  );
  const done = Number(counted?.n ?? 0);
  if (done >= AGENT_DELETE_LIMIT) throw new NeedsPerson('bulk-delete', `Agents acting for this User deleted ${done} ${words} in the last 30 days, more than ${AGENT_DELETE_LIMIT}, so a person must approve each further delete.`);
}

const GROUPED_BY = { project: 'projectId', status: 'statusId', assignee: 'assigneeIds', priority: 'priority' } as const;

async function groupsOf(
  db: ClientBase,
  place: Place,
  tasks: readonly { id: string; projectId?: string | null | undefined; statusId?: string | undefined; assigneeIds?: string[] | undefined; priority?: string | undefined }[],
  by: 'project' | 'status' | 'assignee' | 'priority',
  projectId: string | null,
): Promise<{ key: string | null; label: string; taskIds: string[] }[]> {
  const groups = new Map<string | null, string[]>();
  const add = (key: string | null, id: string) => groups.set(key, [...(groups.get(key) ?? []), id]);
  for (const t of tasks) {
    if (by === 'project') add(t.projectId ?? null, t.id);
    else if (by === 'status') add(t.statusId ?? null, t.id);
    else if (by === 'priority') add(t.priority ?? null, t.id);
    else if (t.assigneeIds === undefined || t.assigneeIds.length === 0) add(null, t.id);
    else for (const a of t.assigneeIds) add(a, t.id);
  }
  const keys = [...groups.keys()];
  const ids = keys.filter((k): k is string => k !== null);
  let labels = new Map<string, string>();
  let order: string[] = [];
  if (by === 'project') labels = new Map([...(await loadProjects(db, place, ids)).values()].map((p) => [p.id, p.name]));
  if (by === 'status') {
    const statuses = await statusesById(db, place, ids);
    labels = new Map([...statuses.values()].map((s) => [s.id, s.name]));
    order = (await statusList(db, place, projectId)).map((s) => s.id);
  }
  if (by === 'assignee') labels = new Map((await rows<{ id: string; name: string }>(db, 'SELECT id, name FROM users WHERE account_id = $1 AND id = ANY ($2::uuid[])', [place.accountId, ids])).map((u) => [u.id, u.name]));
  if (by === 'priority') order = Priority.options.slice().reverse();
  const rank = (k: string | null) => (k === null ? Number.MAX_SAFE_INTEGER : order.includes(k) ? order.indexOf(k) : order.length);
  return keys
    .sort((a, b) => rank(a) - rank(b) || String(labels.get(a ?? '') ?? a).localeCompare(String(labels.get(b ?? '') ?? b)))
    .map((key) => ({ key, label: key === null ? (by === 'project' ? 'No project' : 'Unassigned') : (labels.get(key) ?? key), taskIds: groups.get(key) ?? [] }));
}

