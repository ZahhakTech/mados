// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  applyValues,
  checkRequired,
  defaultOwner,
  ensureTags,
  findRecords,
  hiddenKeys,
  invalid,
  json,
  loadFields,
  notFound,
  requireStaff,
  rows,
  saveStates,
  takeRecords,
  tagNames,
  canSee,
  type Place,
  type TagRow,
} from '@mados/record-core';
import { uuidv7, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { Project as ProjectShape, Task as TaskShape } from './schemas.ts';
import { statusList, statusesById, type StatusRow } from './statuses.ts';
import {
  PROJECT,
  TASK,
  emptyState,
  fieldsOut,
  insertProject,
  insertTask,
  loadProjects,
  loadTasks,
  logRecord,
  projectAccess,
  saveRecord,
  tagsFor,
  type ProjectTyped,
  type TaskTyped,
} from './store.ts';

export type TaskOut = z.input<typeof TaskShape>;
export type ProjectOut = z.input<typeof ProjectShape>;

export function logNewTag(context: ToolContext, tag: TagRow): void {
  context.activity.change({
    recordKind: 'tag',
    recordId: tag.id,
    before: null,
    after: json({ id: tag.id, name: tag.name, color: tag.color, category: tag.category, deletedAt: tag.deletedAt }),
    versionBefore: null,
    versionAfter: tag.version,
  });
}

const OWN = ['title', 'description', 'assigneeIds', 'dueAt', 'priority', 'statusId', 'done', 'completedAt', 'completedBy', 'overdue', 'projectId', 'parentId', 'subtasks', 'waitsOn', 'blocks', 'recordIds', 'reminders', 'seriesId'] as const satisfies readonly (keyof TaskOut)[];

export function hiddenOwn(visibility: RecordVisibility): ReadonlySet<string> {
  const hidden = new Set<string>(OWN.filter((key) => visibility.hiddenFields.includes(key)));
  if (visibility.hiddenFields.includes('status')) hidden.add('statusId');
  if (hidden.has('dueAt') || hidden.has('done')) hidden.add('overdue');
  if (hidden.has('done')) for (const key of ['completedAt', 'completedBy'] as const) hidden.add(key);
  return hidden;
}

function withoutHidden(hidden: ReadonlySet<string>, task: TaskOut): TaskOut {
  if (hidden.size === 0) return task;
  const out: TaskOut = { ...task };
  for (const key of OWN) if (hidden.has(key)) delete out[key];
  if (hidden.has('done') && out.subtasks !== undefined) out.subtasks = { total: out.subtasks.total };
  return out;
}

export interface TaskReader {
  visibility: RecordVisibility;
  now(): number;
}

export async function readTasks(db: ClientBase, place: Place, ids: readonly string[], reader: TaskReader): Promise<TaskOut[]> {
  if (ids.length === 0) return [];
  const records = await findRecords(db, place, ids);
  const typed = await loadTasks(db, place, ids);
  const tags = await tagsFor(db, place, records.values());
  const fields = await fieldsOut(db, place, TASK, reader.visibility);
  const counts = await rows<{ parent_id: string; total: string; done: string }>(
    db,
    `SELECT t.parent_id, count(*) AS total, count(*) FILTER (WHERE t.done) AS done FROM tasks t
     JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.parent_id = ANY ($3::uuid[]) AND r.deleted_at IS NULL GROUP BY t.parent_id`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  const blocks = await rows<{ id: string; waits: string }>(
    db,
    `SELECT t.id, w AS waits FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id, unnest(t.waits_on) AS w
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.waits_on && $3::uuid[] AND r.deleted_at IS NULL ORDER BY t.id`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  const now = reader.now();
  const hidden = hiddenOwn(reader.visibility);
  return ids.flatMap((id) => {
    const record = records.get(id);
    const t = typed.get(id);
    if (!record || !t || record.kind !== TASK) return [];
    const c = counts.find((x) => x.parent_id === id);
    return [
      withoutHidden(hidden, {
        id,
        version: record.version,
        title: t.title,
        description: t.description,
        assigneeIds: t.assigneeIds,
        dueAt: t.dueAt,
        priority: t.priority,
        statusId: t.statusId,
        done: t.done,
        completedAt: t.completedAt,
        completedBy: t.completedBy,
        overdue: !t.done && t.dueAt !== null && Date.parse(t.dueAt) < now,
        projectId: t.projectId,
        parentId: t.parentId,
        subtasks: { total: Number(c?.total ?? 0), done: Number(c?.done ?? 0) },
        waitsOn: t.waitsOn,
        blocks: blocks.filter((b) => b.waits === id).map((b) => b.id),
        recordIds: t.recordIds,
        reminders: t.reminders,
        seriesId: t.seriesId,
        followerIds: record.followerIds,
        tags: record.tagIds.flatMap((tagId) => {
          const tag = tags.get(tagId);
          return tag ? [tag] : [];
        }),
        fields: fields(record),
        createdAt: record.createdAt,
        deletedAt: record.deletedAt,
      }),
    ];
  });
}

export async function readTask(db: ClientBase, place: Place, id: string, reader: TaskReader): Promise<TaskOut> {
  const [out] = await readTasks(db, place, [id], reader);
  if (!out) throw new Error(`the Task ${id} has no row`);
  return out;
}

export async function readProjects(db: ClientBase, place: Place, ids: readonly string[], visibility: RecordVisibility): Promise<ProjectOut[]> {
  if (ids.length === 0) return [];
  const records = await findRecords(db, place, ids);
  const typed = await loadProjects(db, place, ids);
  const tags = await tagsFor(db, place, records.values());
  const fields = await fieldsOut(db, place, PROJECT, visibility);
  const progress = await rows<{ project_id: string; total: string; done: string }>(
    db,
    `SELECT t.project_id, count(*) AS total, count(*) FILTER (WHERE t.done) AS done FROM tasks t
     JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.project_id = ANY ($3::uuid[]) AND r.deleted_at IS NULL GROUP BY t.project_id`,
    [place.subAccountId, place.accountId, [...ids]],
  );
  return ids.flatMap((id) => {
    const record = records.get(id);
    const p = typed.get(id);
    if (!record || !p || record.kind !== PROJECT) return [];
    const c = progress.find((x) => x.project_id === id);
    return [
      {
        id,
        version: record.version,
        name: p.name,
        description: p.description,
        ownerId: record.ownerId,
        memberIds: p.memberIds,
        startOn: p.startOn,
        dueOn: p.dueOn,
        recordId: p.recordId,
        private: p.private,
        folderId: p.folderId,
        progress: { total: Number(c?.total ?? 0), done: Number(c?.done ?? 0) },
        followerIds: record.followerIds,
        tags: record.tagIds.flatMap((tagId) => {
          const tag = tags.get(tagId);
          return tag ? [tag] : [];
        }),
        fields: fields(record),
        createdAt: record.createdAt,
        deletedAt: record.deletedAt,
      },
    ];
  });
}

export async function readProject(db: ClientBase, place: Place, id: string, visibility: RecordVisibility): Promise<ProjectOut> {
  const [out] = await readProjects(db, place, [id], visibility);
  if (!out) throw new Error(`the Project ${id} has no row`);
  return out;
}

export async function checkUsers(db: ClientBase, place: Place, ids: readonly string[], path: string): Promise<string[]> {
  const unique = [...new Set(ids)];
  for (const [i, id] of ids.entries()) await requireStaff(db, place, id, `${path}.${i}`);
  return unique;
}

export async function checkRecords(context: ToolContext, place: Place, ids: readonly string[], changes: readonly string[] = []): Promise<string[]> {
  await takeRecords(context.db as ClientBase, place, ids, changes);
  return checkTaken(context, place, ids);
}

export { takeRecords };

export async function checkTaken(context: ToolContext, place: Place, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  const found = await findRecords(context.db as ClientBase, place, unique);
  for (const id of unique) {
    const record = found.get(id);
    if (!record || record.deletedAt !== null || !canSee(context, record)) throw notFound();
  }
  return unique;
}

export async function liveRecords(db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  const found = await findRecords(db, place, unique);
  return unique.filter((id) => found.get(id)?.deletedAt === null);
}

export async function checkStatus(db: ClientBase, place: Place, projectId: string | null, statusId: string, path = 'statusId'): Promise<StatusRow> {
  const list = await statusList(db, place, projectId);
  const found = list.find((s) => s.id === statusId);
  if (found) return found;
  const other = (await statusesById(db, place, [statusId])).get(statusId);
  const scope = projectId === null ? 'the default list' : "this Project's list";
  throw invalid(path, other ? `"${other.name}" is not a status of ${scope}; choose one of ${list.map((s) => s.name).join(', ')}.` : `There is no status ${statusId} in ${scope}.`);
}

export async function firstStatus(db: ClientBase, place: Place, projectId: string | null, done: boolean): Promise<StatusRow> {
  const list = await statusList(db, place, projectId);
  const found = list.find((s) => s.done === done) ?? list[0];
  if (!found) throw new Error('a status list is empty');
  return found;
}

export async function joinPrivateProject(context: ToolContext, db: ClientBase, place: Place, projectId: string | null, assigneeIds: readonly string[]): Promise<void> {
  if (projectId === null || assigneeIds.length === 0) return;
  const access = (await projectAccess(db, place, [projectId])).get(projectId);
  if (!access?.private) return;
  const missing = assigneeIds.filter((id) => id !== access.ownerId && !access.memberIds.includes(id));
  if (missing.length === 0) return;
  const record = (await findRecords(db, place, [projectId], { lock: true })).get(projectId);
  const row = (await loadProjects(db, place, [projectId], true)).get(projectId);
  if (!record || !row) return;
  await saveRecord(context, db, place, PROJECT, { record, row }, { ...row, memberIds: [...row.memberIds, ...missing] }, { ...record });
}

export interface NewRecordExtras {
  id?: string | undefined;
  ownerId?: string | null | undefined;
  tags?: readonly string[] | undefined;
  fields?: Readonly<Record<string, unknown>> | undefined;
}

async function addRecord(context: ToolContext, db: ClientBase, place: Place, kind: 'task' | 'project', typed: TaskTyped | ProjectTyped, extras: NewRecordExtras, path: string): Promise<string> {
  const defs = await loadFields(db, place, kind);
  const fields = applyValues(defs, {}, extras.fields ?? {}, hiddenKeys(defs, context.visibility), `${path}fields`);
  checkRequired(defs, fields, `${path}fields`);
  const names = tagNames(extras.tags ?? [], `${path}tags`);
  const id = extras.id ?? uuidv7();
  if (kind === TASK) await insertTask(db, place, id, typed as TaskTyped);
  else await insertProject(db, place, id, typed as ProjectTyped);
  let version = 1;
  const shared = emptyState();
  shared.ownerId = extras.ownerId ?? defaultOwner(context);
  shared.fields = fields;
  if (shared.ownerId !== null || names.length > 0 || Object.keys(fields).length > 0) {
    const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
    shared.tagIds = [...new Set(tags.map((t) => t.id))].sort();
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error(`a new ${kind} has no identity row`);
    const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
    version = lines[0]?.versionAfter ?? version;
  }
  logRecord(context, kind, id, null, { typed, shared, version });
  return id;
}

export async function addTask(context: ToolContext, db: ClientBase, place: Place, typed: TaskTyped, extras: NewRecordExtras = {}, path = ''): Promise<string> {
  const id = await addRecord(context, db, place, TASK, typed, extras, path);
  context.activity.event({ type: 'tasks.created', schemaVersion: 1, recordKind: TASK, recordId: id, data: json({ taskId: id, projectId: typed.projectId, parentId: typed.parentId, recordIds: typed.recordIds }) });
  notifyAssigned(context, id, typed.assigneeIds, typed.title);
  return id;
}

export async function addProject(context: ToolContext, db: ClientBase, place: Place, typed: ProjectTyped, extras: NewRecordExtras = {}): Promise<string> {
  const id = await addRecord(context, db, place, PROJECT, typed, extras, '');
  context.activity.event({ type: 'projects.created', schemaVersion: 1, recordKind: PROJECT, recordId: id, data: json({ projectId: id, recordId: typed.recordId }) });
  return id;
}

export function notifyAssigned(context: ToolContext, taskId: string, userIds: readonly string[], title: string): void {
  if (userIds.length === 0) return;
  context.activity.event({ type: 'tasks.assigned', schemaVersion: 1, recordKind: TASK, recordId: taskId, data: json({ taskId, userIds, title }) });
}

