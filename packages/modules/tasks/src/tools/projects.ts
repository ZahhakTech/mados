// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Filter,
  Id,
  Sort,
  actingUser,
  checkFields,
  checkOperators,
  dbOf,
  filterEnv,
  findRecords,
  forbidden,
  invalid,
  jsonParam,
  listParam,
  notFound,
  placeOf,
  queryRecords,
  recordLines,
  recordTool,
  requireStaff,
  rows,
  saveStates,
  stateOf,
  type Place,
  type RecordInfo,
} from '@mados/record-core';
import { COPIES_LIST, kept, linkedObjects, NeedsPerson, notByAPerson, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { TemplateCardsPage, TemplateListInput, cardMatches, textPreview, type TemplateCard } from '@mados/shared/templates';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { FOLDER, TEMPLATE, insertObject, liveObject, loadObjects, logObject, saveObject, stateOfObject, type ObjectRow } from '../objects.ts';
import { LocalDate, Project, ProjectFolder, ProjectTemplate, Task, TemplateDefinition } from '../schemas.ts';
import { copyDefaults, statusList, statusesById } from '../statuses.ts';
import {
  PROJECT,
  PROJECT_OWNED,
  TASK,
  foldersHoldingProjects,
  loadProjects,
  loadTasks,
  projectPrivacy,
  projectTyped,
  saveRecord,
  tasksAdmin,
  visibleProject,
  visibleTask,
  type ProjectTyped,
  type TaskTyped,
} from '../store.ts';
import { addProject, addTask, checkRecords, checkUsers, readProject, readProjects, readTasks } from '../task.ts';
import { agentDeleteLimit } from './tasks.ts';
import { databaseNow } from '@mados/db';
import { own } from '@mados/shared';

const MODULE = 'projects';
const AGENT_PROJECT_LIMIT = 20;

function folderOut(f: ObjectRow) {
  return { id: f.id, name: f['name'] as string, parentId: (f['parentId'] as string | null) ?? null };
}

async function projectTasks(db: ClientBase, place: Place, projectId: string, deletedAt: string | null): Promise<string[]> {
  return (
    await rows<{ id: string }>(
      db,
      `SELECT t.id FROM tasks t JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
       WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.project_id = $3 AND ${deletedAt === null ? 'r.deleted_at IS NULL' : 'r.deleted_at = $4'} ORDER BY r.created_at, t.id`,
      deletedAt === null ? [place.subAccountId, place.accountId, projectId] : [place.subAccountId, place.accountId, projectId, deletedAt],
    )
  ).map((r) => r.id);
}

function checkDates(startOn: string | null, dueOn: string | null): void {
  if (startOn !== null && dueOn !== null && dueOn < startOn) throw invalid('dueOn', `The due date ${dueOn} is before the start date ${startOn}.`);
}

async function checkFolder(db: ClientBase, place: Place, id: string | null, path: string): Promise<void> {
  if (id === null) return;
  const f = await loadObjects(db, place, FOLDER, 'id = $3 AND deleted_at IS NULL', [id]);
  if (f.length === 0) throw invalid(path, `There is no folder ${id}.`);
}

async function trash(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], deletedAt: string | null): Promise<void> {
  const records = await findRecords(db, place, ids, { lock: true });
  recordLines(context, await saveStates(db, place, [...records.values()].map((r) => ({ record: r, next: { ...stateOf(r), deletedAt } })), () => Promise.resolve([])));
}

const MOST_DAYS = 36_500;

function addDays(date: string, days: number): string | null {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= '0001-01-01' ? day : null;
}

function templateDates(startOn: string, specs: readonly { dueAfterDays: number | null }[]): { tasks: (string | null)[]; dueOn: string | null } {
  const tasks = specs.map((spec) => {
    if (spec.dueAfterDays === null) return null;
    const due = addDays(startOn, spec.dueAfterDays);
    if (due === null) throw invalid('startOn', `Starting on ${startOn}, a Task of this template would fall due ${spec.dueAfterDays} days from it, outside the dates a due date can hold; choose another start.`);
    return due;
  });
  const latest = tasks.reduce<string | null>((max, due) => (due === null ? max : max === null || due > max ? due : max), null);
  return { tasks, dueOn: latest === null ? null : latest < startOn ? startOn : latest };
}

export function projectTools(): AnyTool[] {
  const create = recordTool({
    name: 'projects.create',
    title: 'Add a Project',
    description:
      'Adds a Project with a name, description, owner, members, start and due dates, optionally for a Contact, Company or Opportunity, in a folder, and private (only its owner, members and Admins see it and its Tasks). It gets its own copy of the default Task statuses.',
    input: z.object({
      name: z.string().trim().min(1).max(300),
      description: z.string().max(100_000).optional(),
      ownerId: Id.optional(),
      memberIds: z.array(Id).max(200).default([]),
      startOn: LocalDate.optional(),
      dueOn: LocalDate.optional(),
      recordId: Id.optional(),
      folderId: Id.optional(),
      private: z.boolean().default(false),
    }),
    output: Project,
    tables: ['records', 'projects', 'record_state', 'task_statuses'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'Website rebuild', startOn: '2027-01-04', dueOn: '2027-02-26' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      checkDates(input.startOn ?? null, input.dueOn ?? null);
      if (input.ownerId !== undefined) await requireStaff(db, place, input.ownerId, 'ownerId');
      const memberIds = await checkUsers(db, place, input.memberIds, 'memberIds');
      if (input.recordId !== undefined) await checkRecords(context, place, [input.recordId]);
      await checkFolder(db, place, input.folderId ?? null, 'folderId');
      const typed: ProjectTyped = {
        name: input.name,
        description: input.description ?? '',
        memberIds,
        startOn: input.startOn ?? null,
        dueOn: input.dueOn ?? null,
        recordId: input.recordId ?? null,
        private: input.private,
        folderId: input.folderId ?? null,
      };
      const id = await addProject(context, db, place, typed, { ownerId: input.ownerId ?? actingUser(context.tenant) });
      await copyDefaults(db, place, id, uuidv7);
      return readProject(db, place, id, context.visibility);
    },
  });

  const update = recordTool({
    name: 'projects.update',
    title: 'Edit a Project',
    description:
      "Changes a Project's name, description, owner, members, dates, the Record it is for, or makes it private or public again (only its owner or an Admin may). Give the version you saw to refuse the save when someone saved a newer one.",
    input: z.object({
      id: Id,
      version: z.number().int().optional(),
      name: z.string().trim().min(1).max(300).optional(),
      description: z.string().max(100_000).optional(),
      ownerId: Id.nullable().optional(),
      memberIds: z.array(Id).max(200).optional(),
      startOn: LocalDate.nullable().optional(),
      dueOn: LocalDate.nullable().optional(),
      recordId: Id.nullable().optional(),
      private: z.boolean().optional(),
    }),
    output: Project,
    tables: ['records', 'projects', 'record_state'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Website rebuild 2027' }, { id: EXAMPLE_ID, private: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const kind = (await findRecords(db, place, [input.id])).get(input.id)?.kind;
      if (kind === TASK && input.private !== undefined) {
        await visibleTask(context, place, input.id);
        throw invalid('id', 'This is a Task, not a Project: only Projects can be private.');
      }
      const staleVersion = (found: { record: RecordInfo; row: ProjectTyped }): void => {
        if (input.version !== undefined && input.version !== found.record.version) {
          throw invalid('version', `"${found.row.name}" was changed since version ${input.version}: it is now version ${found.record.version}. Read it again and save your change on top.`);
        }
      };
      if (input.recordId !== undefined && input.recordId !== null) {
        staleVersion(await visibleProject(context, place, input.id));
        await checkRecords(context, place, [input.recordId], [input.id]);
      }
      const current = await visibleProject(context, place, input.id, { lock: true });
      const { record, row } = current;
      staleVersion(current);
      const next = projectTyped(row);
      if (input.name !== undefined) next.name = input.name;
      if (input.description !== undefined) next.description = input.description;
      if (input.memberIds !== undefined) next.memberIds = await checkUsers(db, place, input.memberIds, 'memberIds');
      if (input.startOn !== undefined) next.startOn = input.startOn;
      if (input.dueOn !== undefined) next.dueOn = input.dueOn;
      checkDates(next.startOn, next.dueOn);
      if (input.recordId !== undefined) next.recordId = input.recordId;
      if (input.private !== undefined && input.private !== row.private) {
        const me = actingUser(context.tenant);
        if ((me === null || me !== record.ownerId) && !(await tasksAdmin(context, place))) throw forbidden('Only the Project\'s owner or an Admin may make it private or public.');
        next.private = input.private;
      }
      const shared = stateOf(record);
      if (input.ownerId !== undefined) {
        if (input.ownerId !== null) await requireStaff(db, place, input.ownerId, 'ownerId');
        shared.ownerId = input.ownerId;
      }
      const version = await saveRecord(context, db, place, PROJECT, current, next, shared);
      if (version === null) return kept(context, await readProject(db, place, record.id, context.visibility));
      context.activity.event({ type: 'projects.updated', schemaVersion: 1, recordKind: PROJECT, recordId: record.id, data: { projectId: record.id } });
      return readProject(db, place, record.id, context.visibility);
    },
  });

  const get = recordTool({
    name: 'projects.get',
    title: 'Read a Project',
    description: 'A Project with its owner, members, dates, folder and progress (its live Tasks and how many are done). A private Project the caller is not in is not found.',
    input: z.object({ id: Id }),
    output: Project,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      await visibleProject(context, place, input.id);
      return readProject(dbOf(context), place, input.id, context.visibility);
    },
  });

  const list = recordTool({
    name: 'projects.list',
    title: 'List Projects',
    description:
      'The Projects the caller may see, and the folders holding something they can see (an empty folder included); with trash, the Projects in the trash. filter and sort take the fields every Record list takes (tags, owner, custom fields) and the Project\'s own.',
    input: z.object({ trash: queryBoolean().optional(), filter: jsonParam(Filter).optional(), sort: listParam(jsonParam(Sort)).optional() }),
    output: z.object({ projects: z.array(Project), folders: z.array(ProjectFolder) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { trash: true }, { filter: { field: 'tags', op: 'is', value: 'retainer' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const admin = await tasksAdmin(context, place);
      const env = await filterEnv(db, place, PROJECT, context);
      const filter = input.filter ?? null;
      const sort = input.sort ?? [];
      checkFields(env, filter, [], sort);
      checkOperators(env, filter);
      const result = await queryRecords(db, env, context.visibility, {
        filter,
        sort,
        trash: input.trash === true,
        owned: PROJECT_OWNED,
        ...(admin ? {} : { where: projectPrivacy(context.visibility.viewerId) }),
      });
      const projects = await readProjects(db, place, result.ids, context.visibility);
      const folders = (await loadObjects(db, place, FOLDER, 'deleted_at IS NULL')).map(folderOut);
      if (admin) return { projects, folders };
      const parentOf = new Map(folders.map((f) => [f.id, f.parentId ?? null]));
      const upFrom = (from: string | null, into: Set<string>) => {
        for (let at = from, depth = 0; at !== null && depth < 100; depth++) {
          into.add(at);
          at = parentOf.get(at) ?? null;
        }
      };
      const holding = new Set<string>();
      for (const id of await foldersHoldingProjects(db, place)) upFrom(id, holding);
      const shown = new Set<string>();
      const live = input.trash === true ? (await readProjects(db, place, (await queryRecords(db, env, context.visibility, { owned: PROJECT_OWNED, where: projectPrivacy(context.visibility.viewerId) })).ids, context.visibility)) : projects;
      for (const p of live) upFrom(p.folderId ?? null, shown);
      for (const f of folders) if (!holding.has(f.id)) upFrom(f.id, shown);
      return { projects, folders: folders.filter((f) => shown.has(f.id)) };
    },
  });

  const remove = recordTool({
    name: 'projects.delete',
    title: 'Delete a Project',
    description: 'Moves a Project and all its Tasks to the trash for 30 days, where they can be restored together. For an agent, a Project with more than 20 Tasks needs a person\'s approval.',
    input: z.object({ id: Id }),
    output: Project,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'bulk-delete', appliesTo: () => false },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleProject(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt !== null) return kept(context, await readProject(db, place, row.id, context.visibility));
      const tasks = await projectTasks(db, place, row.id, null);
      if (tasks.length > AGENT_PROJECT_LIMIT && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-delete', `"${row.name}" has ${tasks.length} Tasks, more than ${AGENT_PROJECT_LIMIT}, so a person must approve deleting it.`);
      }
      await agentDeleteLimit(context, 'projects.delete', place.accountId, 'Projects');
      await trash(context, db, place, [row.id, ...tasks], new Date(context.now()).toISOString());
      context.activity.event({ type: 'projects.deleted', schemaVersion: 1, recordKind: PROJECT, recordId: row.id, data: { projectId: row.id, tasks: tasks.length } });
      return readProject(db, place, row.id, context.visibility);
    },
  });

  const restore = recordTool({
    name: 'projects.restore',
    title: 'Restore a Project',
    description: 'Brings a Project back from the trash with the Tasks that went there with it, in their statuses.',
    input: z.object({ id: Id }),
    output: Project,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleProject(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt === null) throw notFound();
      const tasks = await projectTasks(db, place, row.id, record.deletedAt);
      await trash(context, db, place, [row.id, ...tasks], null);
      context.activity.event({ type: 'projects.restored', schemaVersion: 1, recordKind: PROJECT, recordId: row.id, data: { projectId: row.id, tasks: tasks.length } });
      return readProject(db, place, row.id, context.visibility);
    },
  });

  const move = recordTool({
    name: 'projects.move',
    title: 'Move a Project to a folder',
    description: 'Moves a Project, with its Tasks, into a folder, or out of every folder with null.',
    input: z.object({ id: Id, folderId: Id.nullable() }),
    output: Project,
    tables: ['records', 'projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, folderId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleProject(context, place, input.id, { lock: true });
      await checkFolder(db, place, input.folderId, 'folderId');
      const version = await saveRecord(context, db, place, PROJECT, current, { ...projectTyped(current.row), folderId: input.folderId }, stateOf(current.record));
      if (version === null) return kept(context, await readProject(db, place, input.id, context.visibility));
      return readProject(db, place, input.id, context.visibility);
    },
  });

  const folderCreate = recordTool({
    name: 'projects.folders.create',
    title: 'Add a Project folder',
    description: 'Adds a folder for Projects, at the top or inside another folder.',
    input: z.object({ name: z.string().trim().min(1).max(200), parentId: Id.optional() }),
    output: ProjectFolder,
    tables: ['project_folders'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ name: 'Clients' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await checkFolder(db, place, input.parentId ?? null, 'parentId');
      const id = uuidv7();
      const state = { name: input.name, parentId: input.parentId ?? null, deletedAt: null };
      const version = await insertObject(db, place, FOLDER, id, state);
      logObject(context, FOLDER, id, null, { state, version });
      return { id, name: state.name, parentId: state.parentId };
    },
  });

  const folderUpdate = recordTool({
    name: 'projects.folders.update',
    title: 'Rename or move a Project folder',
    description: 'Renames a folder, or moves it inside another folder (or to the top with null). A folder cannot go inside itself.',
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), parentId: Id.nullable().optional() }),
    output: ProjectFolder,
    tables: ['project_folders'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Retainers' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.parentId !== undefined) await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('tasks.folders:' || $1, 0))`, [place.subAccountId]);
      const current = await liveObject(db, place, FOLDER, input.id, true);
      const next = stateOfObject(FOLDER, current);
      if (input.name !== undefined) next['name'] = input.name;
      if (input.parentId !== undefined) {
        if (input.parentId !== null) {
          const all = (await loadObjects(db, place, FOLDER, 'deleted_at IS NULL')).map(folderOut);
          if (!all.some((f) => f.id === input.parentId)) throw invalid('parentId', `There is no folder ${input.parentId}.`);
          for (let at: string | null = input.parentId, depth = 0; at !== null && depth < 100; depth++) {
            if (at === input.id) throw invalid('parentId', 'A folder cannot go inside itself or a folder inside it.');
            at = all.find((f) => f.id === at)?.parentId ?? null;
          }
        }
        next['parentId'] = input.parentId;
      }
      const out = { id: current.id, name: next['name'] as string, parentId: (next['parentId'] as string | null) ?? null };
      if ((await saveObject(context, db, place, FOLDER, current, next)) === null) return kept(context, out);
      return out;
    },
  });

  const folderDelete = recordTool({
    name: 'projects.folders.delete',
    title: 'Delete a Project folder',
    description: 'Deletes a folder. The Projects and folders it held move up one level; no Project is deleted.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, movedProjectIds: z.array(Id), movedFolderIds: z.array(Id) }),
    tables: ['project_folders', 'projects', 'records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const folder = await liveObject(db, place, FOLDER, input.id, true);
      const up = (folder['parentId'] as string | null) ?? null;
      const children = await loadObjects(db, place, FOLDER, 'parent_id = $3 AND deleted_at IS NULL', [folder.id], true);
      for (const child of children) await saveObject(context, db, place, FOLDER, child, { ...stateOfObject(FOLDER, child), parentId: up });
      const held = (await rows<{ id: string }>(db, 'SELECT id FROM projects WHERE sub_account_id = $1 AND account_id = $2 AND folder_id = $3 ORDER BY id', [place.subAccountId, place.accountId, folder.id])).map((r) => r.id);
      const records = await findRecords(db, place, held, { lock: true });
      const typed = await loadProjects(db, place, held, true);
      for (const id of held) {
        const record = records.get(id);
        const row = typed.get(id);
        if (record && row) await saveRecord(context, db, place, PROJECT, { record, row }, { ...projectTyped(row), folderId: up }, stateOf(record));
      }
      await saveObject(context, db, place, FOLDER, folder, { ...stateOfObject(FOLDER, folder), deletedAt: (await databaseNow(db)).toISOString() });
      return { id: folder.id, movedProjectIds: held, movedFolderIds: children.map((c) => c.id) };
    },
  });

  const templateCreate = recordTool({
    name: 'projects.templates.create',
    title: 'Save a Project as a template',
    description:
      'Saves a Project as a template: its Tasks and subtasks, their waits, statuses and due dates as days after the Project\'s start, and the role each assignee stands for (roles maps a User id to a role). Tasks of an assignee given no role keep no assignee. Or, with definition instead of projectId, makes a template of those roles and Tasks as written (a Shared item\'s copy).',
    input: z.object({ projectId: Id.optional(), definition: TemplateDefinition.optional(), name: z.string().trim().min(1).max(300), roles: z.record(z.string(), z.string()).default({}) }),
    output: ProjectTemplate,
    tables: ['project_templates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [
      { name: 'Client onboarding', definition: { roles: ['account manager'], tasks: [{ title: 'Kick-off call', dueAfterDays: 1, role: 'account manager', parent: null, waitsOn: [], status: 'To do' }] } },
      { projectId: EXAMPLE_ID, name: 'Client onboarding' },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if ((input.projectId === undefined) === (input.definition === undefined)) throw invalid('projectId', 'Give the Project to save as a template, or a definition of its roles and Tasks, not both.');
      if (input.definition !== undefined) {
        const definition = checkedTemplate(input.definition);
        const id = uuidv7();
        const state = { name: input.name, roles: definition.roles, tasks: definition.tasks, deletedAt: null };
        const version = await insertObject(db, place, TEMPLATE, id, state);
        logObject(context, TEMPLATE, id, null, { state, version });
        return { id, name: input.name, ...definition };
      }
      const { record, row } = await visibleProject(context, place, input.projectId as string);
      const ids = await projectTasks(db, place, row.id, null);
      const typed = await loadTasks(db, place, ids);
      const statuses = await statusesById(db, place, [...typed.values()].map((t) => t.statusId));
      const start = row.startOn ?? record.createdAt.slice(0, 10);
      const ordered = ids.flatMap((id) => {
        const t = typed.get(id);
        return t ? [t] : [];
      });
      const days = (dueAt: string | null) => (dueAt === null ? null : Math.round((Date.parse(`${dueAt.slice(0, 10)}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / 86_400_000));
      const tasks = ordered.map((t) => ({
        title: t.title,
        dueAfterDays: days(t.dueAt),
        role: t.assigneeIds.map((a) => input.roles[a]).find((r) => r !== undefined) ?? null,
        parent: t.parentId === null ? null : ordered.findIndex((o) => o.id === t.parentId),
        waitsOn: t.waitsOn.map((w) => ordered.findIndex((o) => o.id === w)).filter((i) => i >= 0),
        status: statuses.get(t.statusId)?.name ?? 'To do',
      }));
      const roles = [...new Set(Object.values(input.roles))];
      const id = uuidv7();
      const state = { name: input.name, roles, tasks, deletedAt: null };
      const version = await insertObject(db, place, TEMPLATE, id, state);
      logObject(context, TEMPLATE, id, null, { state, version });
      return { id, name: input.name, roles, tasks };
    },
  });

  const fromTemplatePreview = recordTool({
    name: 'projects.create-from-template.preview',
    title: 'Preview a Project from a template',
    description: "Shows what projects.create-from-template would make with the same input, changing nothing: the Project's name and dates, and each Task with its due date and assignee.",
    input: z.object({
      templateId: Id,
      name: z.string().trim().min(1).max(300).optional(),
      startOn: LocalDate.optional(),
      assignees: z.record(z.string(), Id).default({}),
      recordId: Id.optional(),
    }),
    output: z.object({
      name: z.string(),
      startOn: LocalDate,
      dueOn: LocalDate.nullable(),
      tasks: z.array(z.object({ title: z.string(), dueOn: LocalDate.nullable(), assigneeId: Id.nullable(), status: z.string() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ templateId: EXAMPLE_ID, startOn: '2027-01-04' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const template = await liveObject(db, place, TEMPLATE, input.templateId);
      const startOn = input.startOn ?? new Date(context.now()).toISOString().slice(0, 10);
      const specs = template['tasks'] as { title: string; dueAfterDays: number | null; role: string | null; status: string }[];
      const dates = templateDates(startOn, specs);
      const tasks = specs.map((spec, index) => ({
        title: spec.title,
        dueOn: dates.tasks[index] ?? null,
        assigneeId: spec.role === null ? null : (own(input.assignees, spec.role) ?? null),
        status: spec.status,
      }));
      return { name: input.name ?? (template['name'] as string), startOn, dueOn: dates.dueOn, tasks };
    },
  });

  const fromTemplate = recordTool({
    name: 'projects.create-from-template',
    title: 'Create a Project from a template',
    description:
      'Creates a Project from a template, starting on startOn (today when left out), with an assignee for each role of the template (a role given none leaves its Tasks unassigned), and every Task with real due dates. The Project and its Tasks are one Activity log entry, undone in one step.',
    input: z.object({
      templateId: Id,
      name: z.string().trim().min(1).max(300).optional(),
      startOn: LocalDate.optional(),
      assignees: z.record(z.string(), Id).default({}),
      recordId: Id.optional(),
    }),
    output: z.object({ project: Project, tasks: z.array(Task) }),
    tables: ['records', 'projects', 'tasks', 'record_state', 'task_statuses'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ templateId: EXAMPLE_ID, startOn: '2027-01-04' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const template = await liveObject(db, place, TEMPLATE, input.templateId);
      const startOn = input.startOn ?? new Date(context.now()).toISOString().slice(0, 10);
      const roles = template['roles'] as string[];
      const people = new Map<string, string>();
      for (const role of roles) {
        const userId = own(input.assignees, role);
        if (userId === undefined) continue;
        await requireStaff(db, place, userId, `assignees.${role}`);
        people.set(role, userId);
      }
      if (input.recordId !== undefined) await checkRecords(context, place, [input.recordId]);
      const specs = template['tasks'] as { title: string; dueAfterDays: number | null; role: string | null; parent: number | null; waitsOn: number[]; status: string }[];
      const dates = templateDates(startOn, specs);
      const dueOn = dates.dueOn;
      const projectId = await addProject(
        context,
        db,
        place,
        {
          name: input.name ?? (template['name'] as string),
          description: '',
          memberIds: [...new Set(people.values())],
          startOn,
          dueOn,
          recordId: input.recordId ?? null,
          private: false,
          folderId: null,
        },
        { ownerId: actingUser(context.tenant) },
      );
      await copyDefaults(db, place, projectId, uuidv7);
      const list = await statusList(db, place, projectId);
      const made = specs.map(() => uuidv7());
      const user = actingUser(context.tenant);
      for (const [index, spec] of specs.entries()) {
        const status = list.find((s) => s.name.toLowerCase() === spec.status.toLowerCase()) ?? list.find((s) => !s.done) ?? list[0];
        if (!status) throw new Error('a new Project has no statuses');
        const assignee = spec.role === null ? undefined : people.get(spec.role);
        const due = dates.tasks[index] ?? null;
        const typed: TaskTyped = {
          title: spec.title,
          description: '',
          assigneeIds: assignee === undefined ? [] : [assignee],
          dueAt: due === null ? null : `${due}T09:00:00.000Z`,
          priority: 'normal',
          statusId: status.id,
          done: status.done,
          completedAt: status.done ? new Date(context.now()).toISOString() : null,
          completedBy: status.done ? user : null,
          projectId,
          parentId: spec.parent === null ? null : (made[spec.parent] ?? null),
          recordIds: [],
          reminders: [],
          seriesId: null,
          waitsOn: spec.waitsOn.flatMap((i) => (made[i] ? [made[i]] : [])),
        };
        await addTask(context, db, place, typed, { id: made[index] });
      }
      return { project: await readProject(db, place, projectId, context.visibility), tasks: await readTasks(db, place, made, context) };
    },
  });

  const templateList = recordTool({
    name: 'projects.templates.list',
    title: 'List Project templates',
    description: "The Sub-account's Project templates, by name, with their roles and Tasks, also as template cards (cards: source shared-item for one linked from the Account's Shared items).",
    input: TemplateListInput,
    output: z.object({ templates: z.array(ProjectTemplate) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [COPIES_LIST],
    examples: [{}],
    handler: async (input, context) => {
      const found = await loadObjects(dbOf(context), placeOf(context.tenant), TEMPLATE, 'deleted_at IS NULL');
      const linked = await linkedObjects(context, found.map((row) => row.id));
      const templates = found
        .map(templateOut)
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .filter((t) => cardMatches(templateCard(t, linked), input));
      return { templates, cards: templates.map((t) => templateCard(t, linked)), nextCursor: null };
    },
  });

  const templateGet = recordTool({
    name: 'projects.templates.get',
    title: 'Read a Project template',
    description: 'A Project template: its name, roles and Tasks with their due dates as days after the start.',
    input: z.object({ id: Id }),
    output: ProjectTemplate,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => templateOut(await liveObject(dbOf(context), placeOf(context.tenant), TEMPLATE, input.id)),
  });

  const templateUpdate = recordTool({
    name: 'projects.templates.update',
    title: 'Change a Project template',
    description: "Renames a Project template or replaces its roles and Tasks. Projects already made from it never change.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(300).optional(), definition: TemplateDefinition.optional() }),
    output: ProjectTemplate,
    tables: ['project_templates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: { snapshots: 'not-applicable', sharedItems: 'link', reason: 'A Shared item links Project templates; Snapshots do not carry them.' },
    examples: [{ id: EXAMPLE_ID, name: 'Client onboarding' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await liveObject(db, place, TEMPLATE, input.id, true);
      const definition = input.definition === undefined ? null : checkedTemplate(input.definition);
      const next = { ...stateOfObject(TEMPLATE, current), ...(input.name === undefined ? {} : { name: input.name }), ...(definition === null ? {} : { roles: definition.roles, tasks: definition.tasks }) };
      const version = await saveObject(context, db, place, TEMPLATE, current, next);
      const out = templateOut({ ...current, ...next, version: version ?? current.version });
      return version === null ? kept(context, out) : out;
    },
  });

  return [create, update, get, list, remove, restore, move, folderCreate, folderUpdate, folderDelete, templateCreate, templateList, templateGet, templateUpdate, fromTemplate, fromTemplatePreview];
}

type TemplateBody = z.output<typeof TemplateDefinition>;

function templateOut(row: ObjectRow): z.output<typeof ProjectTemplate> {
  return { id: row.id, name: row['name'] as string, roles: (row['roles'] as string[] | null) ?? [], tasks: (row['tasks'] as TemplateBody['tasks'] | null) ?? [] };
}

function templateCard(t: z.output<typeof ProjectTemplate>, linked: ReadonlySet<string>): TemplateCard {
  return {
    id: t.id,
    type: 'project',
    name: t.name,
    description: t.roles.length === 0 ? null : `Roles: ${t.roles.join(', ')}.`,
    category: null,
    tags: [],
    source: linked.has(t.id) ? 'shared-item' : 'saved',
    updatedAt: null,
    preview: textPreview(t.tasks.map((task) => task.title).join(', ')),
  };
}

function checkedTemplate(definition: TemplateBody): TemplateBody {
  const roles = [...new Set(definition.roles.map((r) => r.trim()).filter((r) => r !== ''))];
  definition.tasks.forEach((task, i) => {
    const at = `definition.tasks.${i}`;
    if (task.title.trim() === '') throw invalid(`${at}.title`, 'A Task needs a title.');
    if (task.dueAfterDays !== null && Math.abs(task.dueAfterDays) > MOST_DAYS) throw invalid(`${at}.dueAfterDays`, `Task ${i + 1} falls due at most ${MOST_DAYS} days (100 years) before or after the start.`);
    if (task.parent !== null && (task.parent < 0 || task.parent >= definition.tasks.length || task.parent === i)) throw invalid(`${at}.parent`, `Task ${i + 1} names a parent that is not another Task of the template.`);
    if (task.waitsOn.some((w) => w < 0 || w >= definition.tasks.length || w === i)) throw invalid(`${at}.waitsOn`, `Task ${i + 1} waits on a Task the template does not have.`);
    if (task.role !== null && !roles.includes(task.role.trim())) throw invalid(`${at}.role`, `Task ${i + 1} is the ${task.role}'s, a role the template does not list (${roles.join(', ') || 'none'}).`);
  });
  return { roles, tasks: definition.tasks.map((t) => ({ ...t, title: t.title.trim(), role: t.role === null ? null : t.role.trim() })) };
}
