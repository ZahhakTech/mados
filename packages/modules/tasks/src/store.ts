// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import {
  bumpVersions,
  findRecords,
  hiddenKeys,
  invalid,
  isAdmin,
  isStateSnapshot,
  json,
  loadFields,
  lockRecords,
  notFound,
  rows,
  saveStates,
  stateOf,
  tagOut,
  tagsByIds,
  valuesByKey,
  type KindHooks,
  type Place,
  type QueryOptions,
  type RecordInfo,
  type MergeCheck,
  type RecordMerge,
  type RecordUndoTarget,
  type SharedState,
  type TrashMove,
  rowSnapshot,
} from '@mados/record-core';
import { isRecordVisible, sameValue, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { databaseNow } from '@mados/db';
import { SERIES, loadObjects, saveObject, stateOfObject } from './objects.ts';

export const TASK = 'task';
export const PROJECT = 'project';

export interface TaskTyped {
  title: string;
  description: string;
  assigneeIds: string[];
  dueAt: string | null;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  statusId: string;
  done: boolean;
  completedAt: string | null;
  completedBy: string | null;
  projectId: string | null;
  parentId: string | null;
  recordIds: string[];
  reminders: { minutesBefore: number }[];
  seriesId: string | null;
  waitsOn: string[];
}

export interface ProjectTyped {
  name: string;
  description: string;
  memberIds: string[];
  startOn: string | null;
  dueOn: string | null;
  recordId: string | null;
  private: boolean;
  folderId: string | null;
}

interface Column {
  column: string;
  json?: boolean;
  date?: boolean;
  time?: boolean;
}

interface KindSpec<T> {
  kind: string;
  table: string;
  columns: Readonly<Record<keyof T & string, Column>>;
}

function columnsOf<T>(spec: KindSpec<T>): [string, Column][] {
  return Object.entries<Column>(spec.columns);
}

const TASK_SPEC: KindSpec<TaskTyped> = {
  kind: TASK,
  table: 'tasks',
  columns: {
    title: { column: 'title' },
    description: { column: 'description' },
    assigneeIds: { column: 'assignee_ids' },
    dueAt: { column: 'due_at', time: true },
    priority: { column: 'priority' },
    statusId: { column: 'status_id' },
    done: { column: 'done' },
    completedAt: { column: 'completed_at', time: true },
    completedBy: { column: 'completed_by' },
    projectId: { column: 'project_id' },
    parentId: { column: 'parent_id' },
    recordIds: { column: 'record_ids' },
    reminders: { column: 'reminders', json: true },
    seriesId: { column: 'series_id' },
    waitsOn: { column: 'waits_on' },
  },
};

const PROJECT_SPEC: KindSpec<ProjectTyped> = {
  kind: PROJECT,
  table: 'projects',
  columns: {
    name: { column: 'name' },
    description: { column: 'description' },
    memberIds: { column: 'member_ids' },
    startOn: { column: 'start_on', date: true },
    dueOn: { column: 'due_on', date: true },
    recordId: { column: 'record_id' },
    private: { column: 'private' },
    folderId: { column: 'folder_id' },
  },
};

async function loadTyped<T>(db: ClientBase, place: Place, spec: KindSpec<T>, ids: readonly string[], lock: boolean): Promise<Map<string, T & { id: string }>> {
  const out = new Map<string, T & { id: string }>();
  if (ids.length === 0) return out;
  const cols = columnsOf(spec).map(([key, f]) => (f.date ? `to_char(${f.column}, 'YYYY-MM-DD') AS "${key}"` : `${f.column} AS "${key}"`));
  const found = await rows<Record<string, unknown>>(
    db,
    `SELECT id, ${cols.join(', ')} FROM ${spec.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of found) {
    const typed: Record<string, unknown> = { id: row['id'] };
    for (const key of Object.keys(spec.columns)) {
      const v = row[key];
      typed[key] = v instanceof Date ? v.toISOString() : v;
    }
    out.set(row['id'] as string, typed as T & { id: string });
  }
  return out;
}

function values<T>(spec: KindSpec<T>, t: T): unknown[] {
  return columnsOf(spec).map(([key, f]) => {
    const v = (t as Record<string, unknown>)[key];
    return f.json ? JSON.stringify(v) : v;
  });
}

async function insertTyped<T>(db: ClientBase, place: Place, spec: KindSpec<T>, id: string, t: T): Promise<void> {
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${spec.kind}', $3)`, [place.subAccountId, place.accountId, id]);
  const entries = columnsOf(spec).map(([, f]) => f);
  await db.query(
    `INSERT INTO ${spec.table} (sub_account_id, account_id, id, ${entries.map((f) => f.column).join(', ')}) VALUES ($1, $2, $3, ${entries.map((_, i) => `$${i + 4}`).join(', ')})`,
    [place.subAccountId, place.accountId, id, ...values(spec, t)],
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${spec.kind}')`, [place.subAccountId, place.accountId, id]);
}

async function writeTypedRow<T>(db: ClientBase, place: Place, spec: KindSpec<T>, id: string, t: T): Promise<void> {
  const entries = columnsOf(spec).map(([, f]) => f);
  await db.query(`UPDATE ${spec.table} SET ${entries.map((f, i) => `${f.column} = $${i + 4}`).join(', ')} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
    place.subAccountId,
    place.accountId,
    id,
    ...values(spec, t),
  ]);
}

function pick<T>(spec: KindSpec<T>, row: T): T {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(spec.columns)) {
    const v = (row as Record<string, unknown>)[key];
    out[key] = Array.isArray(v) ? v.map((x: unknown) => (typeof x === 'object' && x !== null ? { ...x } : x)) : v;
  }
  return out as T;
}

export const loadTasks = (db: ClientBase, place: Place, ids: readonly string[], lock = false) => loadTyped(db, place, TASK_SPEC, ids, lock);
export const loadProjects = (db: ClientBase, place: Place, ids: readonly string[], lock = false) => loadTyped(db, place, PROJECT_SPEC, ids, lock);
export const insertTask = (db: ClientBase, place: Place, id: string, t: TaskTyped) => insertTyped(db, place, TASK_SPEC, id, t);
export const insertProject = (db: ClientBase, place: Place, id: string, t: ProjectTyped) => insertTyped(db, place, PROJECT_SPEC, id, t);
export const taskTyped = (row: TaskTyped): TaskTyped => pick(TASK_SPEC, row);
export const writeTask = (db: ClientBase, place: Place, id: string, t: TaskTyped) => writeTypedRow(db, place, TASK_SPEC, id, pick(TASK_SPEC, t));
export const projectTyped = (row: ProjectTyped): ProjectTyped => pick(PROJECT_SPEC, row);

export interface RecordStateOf<T> {
  typed: T;
  shared: SharedState;
  version: number;
}

export function snapshotOf<T>(kind: string, state: Omit<RecordStateOf<T>, 'version'>): JsonObject {
  return rowSnapshot(kind === PROJECT ? 'public.projects' : 'public.tasks', json({ ...state.typed, ...stateOf(state.shared) }));
}

export function logRecord<T>(context: ToolContext, kind: string, id: string, before: RecordStateOf<T> | null, after: RecordStateOf<T>): void {
  context.activity.change({
    recordKind: kind,
    recordId: id,
    before: before === null ? null : snapshotOf(kind, before),
    after: snapshotOf(kind, after),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export async function followTaskMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  const db = context.db as ClientBase;
  const tasks = (
    await rows<{ id: string }>(db, 'SELECT id FROM tasks WHERE sub_account_id = $1 AND account_id = $2 AND $3::uuid = ANY (record_ids) ORDER BY id', [place.subAccountId, place.accountId, merge.mergedId])
  ).map((r) => r.id);
  const projects = (
    await rows<{ id: string }>(db, 'SELECT id FROM projects WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 ORDER BY id', [place.subAccountId, place.accountId, merge.mergedId])
  ).map((r) => r.id);
  const records = await findRecords(db, place, [...tasks, ...projects], { lock: true });
  const typed = await loadTasks(db, place, tasks, true);
  const bumped = await bumpVersions(db, place, tasks);
  for (const id of tasks) {
    const record = records.get(id);
    const row = typed.get(id);
    if (!record || !row) continue;
    const before = taskTyped(row);
    const next: TaskTyped = { ...before, recordIds: [...new Set(before.recordIds.map((r) => (r === merge.mergedId ? merge.keptId : r)))] };
    await writeTask(db, place, id, next);
    logRecord(context, TASK, id, { typed: before, shared: stateOf(record), version: record.version }, { typed: next, shared: stateOf(record), version: bumped.get(id) ?? record.version + 1 });
  }
  const projectRows = await loadProjects(db, place, projects, true);
  for (const id of projects) {
    const record = records.get(id);
    const row = projectRows.get(id);
    if (!record || !row || row.recordId !== merge.mergedId) continue;
    await saveRecord(context, db, place, PROJECT, { record, row }, { ...projectTyped(row), recordId: merge.keptId }, stateOf(record));
  }
  const series = await loadObjects(db, place, SERIES, '$3::uuid = ANY (record_ids)', [merge.mergedId], true);
  for (const row of series) {
    const recordIds = [...new Set(((row['recordIds'] as string[] | null) ?? []).map((r) => (r === merge.mergedId ? merge.keptId : r)))];
    await saveObject(context, db, place, SERIES, row, { ...stateOfObject(SERIES, row), recordIds });
  }
}

export async function checkTaskMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<MergeCheck> {
  const found = await rows<{ n: string }>(context.db as ClientBase, 'SELECT count(*) AS n FROM tasks WHERE sub_account_id = $1 AND account_id = $2 AND $3::uuid = ANY (record_ids)', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  return { moves: { tasks: Number(found[0]?.n ?? 0) } };
}

export function emptyState(): SharedState {
  return { ownerId: null, followerIds: [], tagIds: [], fields: {}, deletedAt: null };
}

async function putShared(db: ClientBase, place: Place, kind: string, record: RecordInfo, next: SharedState): Promise<number> {
  const defs = await loadFields(db, place, kind);
  const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs), { follow: false });
  return lines[0]?.versionAfter ?? (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
}

function undoTarget<T>(spec: KindSpec<T>, describe: (t: T) => string): RecordUndoTarget {
  return {
    async lockVersion(db, place, recordId) {
      return (await lockRecords(db, place, [recordId])).get(recordId) ?? null;
    },
    async restore(db, place, recordId, state) {
      const record = (await findRecords(db, place, [recordId], { lock: true })).get(recordId);
      if (!record) throw new Error(`the ${spec.kind} ${recordId} is gone`);
      if (state === null) return { version: await putShared(db, place, spec.kind, record, { ...stateOf(record), deletedAt: record.deletedAt ?? (await databaseNow(db)).toISOString() }) };
      if (isStateSnapshot(state) || typeof state !== 'object') throw new Error(`a ${spec.kind} line of ${recordId} holds no ${spec.kind}`);
      const s = state as T & Partial<SharedState>;
      await writeTypedRow(db, place, spec, recordId, pick(spec, s));
      const shared: SharedState = {
        ownerId: s.ownerId === undefined ? record.ownerId : s.ownerId,
        followerIds: s.followerIds ?? record.followerIds,
        tagIds: s.tagIds ?? record.tagIds,
        fields: s.fields ?? record.fields,
        deletedAt: s.deletedAt === undefined ? null : s.deletedAt,
      };
      return { version: await putShared(db, place, spec.kind, record, shared) };
    },
    async describe(db, place, recordId) {
      const row = (await loadTyped(db, place, spec, [recordId], false)).get(recordId);
      return row ? `it is now ${describe(row)}` : 'it is gone';
    },
  };
}

export function describeTask(t: TaskTyped): string {
  return [`"${t.title}"`, t.dueAt ? `due ${t.dueAt}` : 'with no due date', `priority ${t.priority}`, t.done ? 'done' : 'open'].join(', ');
}

export function describeProject(p: ProjectTyped): string {
  return [`"${p.name}"`, p.startOn ? `starting ${p.startOn}` : null, p.dueOn ? `due ${p.dueOn}` : null, p.private ? 'private' : null].filter((x) => x !== null).join(', ');
}

async function afterTaskUndo(context: ToolContext, place: Place, items: readonly { recordId: string }[]): Promise<void> {
  const db = context.db as ClientBase;
  const ids = [...new Set(items.map((i) => i.recordId))];
  const stranded = await rows<{ title: string; holder: string }>(
    db,
    `SELECT t.title, coalesce(hp.name, ht.title) AS holder FROM tasks t
     JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
     JOIN records h ON h.sub_account_id = t.sub_account_id AND h.account_id = t.account_id AND (h.id = t.project_id OR h.id = t.parent_id)
     LEFT JOIN projects hp ON hp.sub_account_id = h.sub_account_id AND hp.account_id = h.account_id AND hp.id = h.id
     LEFT JOIN tasks ht ON ht.sub_account_id = h.sub_account_id AND ht.account_id = h.account_id AND ht.id = h.id
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND r.deleted_at IS NULL AND h.deleted_at IS NOT NULL
       AND (t.id = ANY ($3::uuid[]) OR t.project_id = ANY ($3::uuid[]) OR t.parent_id = ANY ($3::uuid[]))
     LIMIT 1`,
    [place.subAccountId, place.accountId, ids],
  );
  const first = stranded[0];
  if (first) throw invalid('entryId', `Undoing this would leave "${first.title}" live in "${first.holder}", which would be in the trash. Move or delete it first.`);
}

export const taskUndoTarget: RecordUndoTarget = { ...undoTarget(TASK_SPEC, describeTask), afterUndo: afterTaskUndo };
export const projectUndoTarget: RecordUndoTarget = { ...undoTarget(PROJECT_SPEC, describeProject), afterUndo: afterTaskUndo };

export async function saveRecord<T>(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  kind: 'task' | 'project',
  current: { record: RecordInfo; row: T },
  typedIn: Omit<T, 'id'>,
  shared: SharedState,
): Promise<number | null> {
  const typed = typedIn as T;
  const spec = (kind === TASK ? TASK_SPEC : PROJECT_SPEC) as unknown as KindSpec<T>;
  const before = pick(spec, current.row);
  const typedChanged = !sameValue(before, pick(spec, typed));
  const defs = await loadFields(db, place, kind);
  const lines = await saveStates(db, place, [{ record: current.record, next: shared }], () => Promise.resolve(defs));
  if (!typedChanged && lines.length === 0) return null;
  let version = lines[0]?.versionAfter ?? null;
  if (version === null) version = (await bumpVersions(db, place, [current.record.id])).get(current.record.id) ?? current.record.version + 1;
  if (typedChanged) {
    await writeTypedRow(db, place, spec, current.record.id, pick(spec, typed));
    logRecord(context, kind, current.record.id, { typed: before, shared: stateOf(current.record), version: current.record.version }, { typed: pick(spec, typed), shared, version });
  } else {
    for (const line of lines) context.activity.change(line);
  }
  return version;
}

export async function tasksAdmin(context: ToolContext, place: Place): Promise<boolean> {
  return (await isAdmin(context, place, 'projects')) || (await isAdmin(context, place, 'tasks'));
}

export function inProject(p: { ownerId: string | null; memberIds: readonly string[] }, viewerId: string | null): boolean {
  return viewerId !== null && (p.ownerId === viewerId || p.memberIds.includes(viewerId));
}

export interface ProjectAccess {
  ownerId: string | null;
  memberIds: string[];
  followerIds: string[];
  private: boolean;
  name: string;
  deletedAt: string | null;
}

export async function foldersHoldingProjects(db: ClientBase, place: Place): Promise<string[]> {
  const found = await rows<{ folder_id: string }>(
    db,
    `SELECT DISTINCT p.folder_id FROM projects p
     JOIN records r ON r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.id
     WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.folder_id IS NOT NULL AND r.deleted_at IS NULL`,
    [place.subAccountId, place.accountId],
  );
  return found.map((r) => r.folder_id);
}

export async function projectAccess(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, ProjectAccess>> {
  const out = new Map<string, ProjectAccess>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return out;
  const found = await rows<{ id: string; owner_id: string | null; member_ids: string[]; follower_ids: string[]; private: boolean; name: string; deleted_at: Date | null }>(
    db,
    `SELECT p.id, s.owner_id, p.member_ids, p.private, p.name, r.deleted_at,
       ARRAY(SELECT f.user_id::text FROM record_followers f WHERE f.sub_account_id = p.sub_account_id AND f.account_id = p.account_id AND f.record_id = p.id) AS follower_ids
     FROM projects p
     JOIN records r ON r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.id
     LEFT JOIN record_state s ON s.sub_account_id = p.sub_account_id AND s.account_id = p.account_id AND s.record_id = p.id
     WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = ANY ($3::uuid[])`,
    [place.subAccountId, place.accountId, unique],
  );
  for (const p of found) {
    out.set(p.id, { ownerId: p.owner_id, memberIds: p.member_ids, followerIds: p.follower_ids, private: p.private, name: p.name, deletedAt: p.deleted_at?.toISOString() ?? null });
  }
  return out;
}

export function taskVisible(visibility: RecordVisibility, record: RecordInfo, task: TaskTyped, project?: ProjectAccess): boolean {
  if (isRecordVisible(visibility, { ownerIds: [...(record.ownerId ? [record.ownerId] : []), ...task.assigneeIds], followerIds: record.followerIds })) return true;
  return project !== undefined && isRecordVisible(visibility, { ownerIds: project.ownerId ? [project.ownerId] : [], followerIds: project.followerIds });
}

export function projectVisible(visibility: RecordVisibility, record: RecordInfo, project: ProjectTyped): boolean {
  return isRecordVisible(visibility, { ownerIds: [...(record.ownerId ? [record.ownerId] : []), ...project.memberIds], followerIds: record.followerIds });
}

export async function visibleTask(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<{ record: RecordInfo; row: TaskTyped & { id: string } }> {
  const db = context.db as ClientBase;
  const record = (await findRecords(db, place, [id], options.lock ? { lock: true } : {})).get(id);
  if (!record || record.kind !== TASK || (record.deletedAt !== null && !options.trash)) throw notFound();
  const row = (await loadTasks(db, place, [id], options.lock)).get(id);
  if (!row) throw notFound();
  const p = row.projectId === null ? undefined : (await projectAccess(db, place, [row.projectId])).get(row.projectId);
  if (!taskVisible(context.visibility, record, row, p)) throw notFound();
  if (p?.private && !inProject(p, context.visibility.viewerId) && !(await tasksAdmin(context, place))) throw notFound();
  return { record, row };
}

export async function visibleProject(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<{ record: RecordInfo; row: ProjectTyped & { id: string } }> {
  const db = context.db as ClientBase;
  const record = (await findRecords(db, place, [id], options.lock ? { lock: true } : {})).get(id);
  if (!record || record.kind !== PROJECT || (record.deletedAt !== null && !options.trash)) throw notFound();
  const row = (await loadProjects(db, place, [id], options.lock)).get(id);
  if (!row || !projectVisible(context.visibility, record, row)) throw notFound();
  if (row.private && !inProject({ ownerId: record.ownerId, memberIds: row.memberIds }, context.visibility.viewerId) && !(await tasksAdmin(context, place))) throw notFound();
  return { record, row };
}

export const TASK_OWNED = (viewer: string) =>
  `EXISTS (SELECT 1 FROM tasks t WHERE t.sub_account_id = r.sub_account_id AND t.account_id = r.account_id AND t.id = r.id AND ${viewer} = ANY (t.assignee_ids))
   OR EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id AND s.owner_id = ${viewer})
   OR EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.sub_account_id = t.sub_account_id AND p.account_id = t.account_id AND p.id = t.project_id
              WHERE t.sub_account_id = r.sub_account_id AND t.account_id = r.account_id AND t.id = r.id
                AND (EXISTS (SELECT 1 FROM record_state ps WHERE ps.sub_account_id = p.sub_account_id AND ps.account_id = p.account_id AND ps.record_id = p.id AND ps.owner_id = ${viewer})
                  OR EXISTS (SELECT 1 FROM record_followers pf WHERE pf.sub_account_id = p.sub_account_id AND pf.account_id = p.account_id AND pf.record_id = p.id AND pf.user_id = ${viewer})))`;

export const PROJECT_OWNED = (viewer: string) =>
  `EXISTS (SELECT 1 FROM projects p WHERE p.sub_account_id = r.sub_account_id AND p.account_id = r.account_id AND p.id = r.id AND ${viewer} = ANY (p.member_ids))
   OR EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id AND s.owner_id = ${viewer})`;

function memberOf(alias: string, viewer: string): string {
  return `(coalesce(${viewer}::uuid = ANY (${alias}.member_ids), false) OR EXISTS (SELECT 1 FROM record_state ps WHERE ps.sub_account_id = ${alias}.sub_account_id
          AND ps.account_id = ${alias}.account_id AND ps.record_id = ${alias}.id AND ps.owner_id = ${viewer}::uuid))`;
}

export function taskPrivacy(viewerId: string | null): (param: (value: unknown) => string) => string {
  return (param) => {
    const viewer = param(viewerId);
    return `NOT EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.sub_account_id = t.sub_account_id AND p.account_id = t.account_id AND p.id = t.project_id
                        WHERE t.sub_account_id = r.sub_account_id AND t.account_id = r.account_id AND t.id = r.id AND p.private AND NOT ${memberOf('p', viewer)})`;
  };
}

export function projectPrivacy(viewerId: string | null): (param: (value: unknown) => string) => string {
  return (param) => {
    const viewer = param(viewerId);
    return `NOT EXISTS (SELECT 1 FROM projects p WHERE p.sub_account_id = r.sub_account_id AND p.account_id = r.account_id AND p.id = r.id AND p.private AND NOT ${memberOf('p', viewer)})`;
  };
}

async function seenOf(context: ToolContext, place: Place, records: readonly RecordInfo[], kind: 'task' | 'project'): Promise<Set<string>> {
  const db = context.db as ClientBase;
  const ids = records.map((r) => r.id);
  const viewer = context.visibility.viewerId;
  const shown: { record: RecordInfo; projectId: string | null }[] = [];
  if (kind === TASK) {
    const typed = await loadTasks(db, place, ids);
    const projects = await projectAccess(db, place, [...typed.values()].flatMap((t) => (t.projectId === null ? [] : [t.projectId])));
    for (const r of records) {
      const t = typed.get(r.id);
      if (t && taskVisible(context.visibility, r, t, t.projectId === null ? undefined : projects.get(t.projectId))) shown.push({ record: r, projectId: t.projectId });
    }
  } else {
    const typed = await loadProjects(db, place, ids);
    for (const r of records) {
      const p = typed.get(r.id);
      if (p && projectVisible(context.visibility, r, p)) shown.push({ record: r, projectId: r.id });
    }
  }
  const access = await projectAccess(db, place, shown.flatMap((s) => (s.projectId === null ? [] : [s.projectId])));
  const out = new Set<string>();
  let admin: boolean | null = null;
  for (const s of shown) {
    const p = s.projectId === null ? undefined : access.get(s.projectId);
    if (p?.private && !inProject(p, viewer)) {
      admin ??= await tasksAdmin(context, place);
      if (!admin) continue;
    }
    out.add(s.record.id);
  }
  return out;
}

async function followersOf(db: ClientBase, place: Place, moved: readonly TrashMove[]): Promise<{ id: string; deletedAt: string | null }[]> {
  const out: { id: string; deletedAt: string | null }[] = [];
  const groups: { column: 'parent_id' | 'project_id'; kind: string }[] = [
    { column: 'parent_id', kind: TASK },
    { column: 'project_id', kind: PROJECT },
  ];
  for (const { column, kind } of groups) {
    const trashed = moved.filter((m) => m.kind === kind && m.was === null && m.deletedAt !== null);
    if (trashed.length) {
      const found = await rows<{ id: string; at: string }>(
        db,
        `SELECT t.id, x.at FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
         JOIN jsonb_to_recordset($3::jsonb) AS x(id uuid, at text) ON t.${column} = x.id
         WHERE t.sub_account_id = $1 AND t.account_id = $2 AND r.deleted_at IS NULL`,
        [place.subAccountId, place.accountId, JSON.stringify(trashed.map((m) => ({ id: m.id, at: m.deletedAt })))],
      );
      for (const item of found.map((f) => ({ id: f.id, deletedAt: f.at }))) out.push(item);
    }
    const back = moved.filter((m) => m.kind === kind && m.was !== null && m.deletedAt === null);
    if (back.length) {
      const found = await rows<{ id: string }>(
        db,
        `SELECT t.id FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
         JOIN jsonb_to_recordset($3::jsonb) AS x(id uuid, was timestamptz) ON t.${column} = x.id
         WHERE t.sub_account_id = $1 AND t.account_id = $2 AND r.deleted_at = x.was`,
        [place.subAccountId, place.accountId, JSON.stringify(back.map((m) => ({ id: m.id, was: m.was })))],
      );
      for (const item of found.map((f) => ({ id: f.id, deletedAt: null }))) out.push(item);
    }
  }
  return out;
}

async function sightFor(context: ToolContext, place: Place, kind: 'task' | 'project'): Promise<Pick<QueryOptions, 'where' | 'owned'>> {
  const owned = kind === TASK ? TASK_OWNED : PROJECT_OWNED;
  if (await tasksAdmin(context, place)) return { owned };
  return { owned, where: (kind === TASK ? taskPrivacy : projectPrivacy)(context.visibility.viewerId) };
}

export const taskHooks: KindHooks = {
  sees: (context, place, records) => seenOf(context, place, records, TASK),
  query: (context, place) => sightFor(context, place, TASK),
  followers: followersOf,
};

export const projectHooks: KindHooks = {
  sees: (context, place, records) => seenOf(context, place, records, PROJECT),
  query: (context, place) => sightFor(context, place, PROJECT),
};

export async function tagsFor(db: ClientBase, place: Place, records: Iterable<RecordInfo>): Promise<Map<string, ReturnType<typeof tagOut>>> {
  const ids = [...new Set([...records].flatMap((r) => r.tagIds))];
  return new Map((await tagsByIds(db, place, ids)).filter((t) => t.deletedAt === null).map((t) => [t.id, tagOut(t)]));
}

export async function fieldsOut(db: ClientBase, place: Place, kind: string, visibility: RecordVisibility) {
  const defs = await loadFields(db, place, kind);
  const hidden = hiddenKeys(defs, visibility);
  return (record: RecordInfo) => valuesByKey(defs, record.fields, hidden);
}
