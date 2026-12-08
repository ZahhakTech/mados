// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Tag } from './records.ts';
import { Instant, LocalDate, Recurrence } from './shared-stage3.ts';
import { Filter, Id, Sort, contract, jsonParam, listParam, z } from './shared.ts';

export const Priority = z.enum(['low', 'normal', 'high', 'urgent']);

export const TaskStatus = z.object({ id: Id, name: z.string(), done: z.boolean(), position: z.number().int() });

export const Task = z.object({
  id: Id,
  version: z.number().int(),
  title: z.string(),
  description: z.string(),
  assigneeIds: z.array(Id),
  dueAt: Instant.nullable(),
  priority: Priority,
  statusId: Id,
  done: z.boolean(),
  completedAt: Instant.nullable(),
  completedBy: Id.nullable(),
  overdue: z.boolean(),
  projectId: Id.nullable(),
  parentId: Id.nullable(),
  subtasks: z.object({ total: z.number().int(), done: z.number().int() }),
  waitsOn: z.array(Id),
  blocks: z.array(Id),
  recordIds: z.array(Id),
  reminders: z.array(z.object({ minutesBefore: z.number().int().positive() })),
  seriesId: Id.nullable(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const TaskCreate = contract({
  name: 'tasks.create',
  input: z.object({
    title: z.string().trim().min(1),
    description: z.string().optional(),
    recordIds: z.array(Id).default([]),
    assigneeIds: z.array(Id).default([]),
    dueAt: Instant.optional(),
    priority: Priority.optional(),
    statusId: Id.optional(),
    projectId: Id.optional(),
    parentId: Id.optional(),
    tags: z.array(z.string()).optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  }),
  output: Task,
  errors: {
    forbidden: 'no create in Tasks (or, for a subtask, no edit in Tasks)',
    not_found: 'a linked Record, the Project or the parent is missing, in another Sub-account, or hidden',
    invalid_input:
      'fields[].path "title": missing; "assigneeIds.<n>": that User cannot work in the Sub-account (the message names them); "parentId": the parent is itself a subtask (the message says subtasks go one level deep); "statusId": not a status of the list in scope',
  },
});

export const TaskGet = contract({
  name: 'tasks.get',
  input: z.object({ id: Id }),
  output: Task,
  errors: { not_found: 'missing, in another Sub-account, out of the caller\'s reach ("assigned to me only", a private Project), or in the trash' },
});

export const TaskUpdate = contract({
  name: 'tasks.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    title: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    assigneeIds: z.array(Id).optional(),
    dueAt: Instant.nullable().optional(),
    priority: Priority.optional(),
    statusId: Id.optional(),
    projectId: Id.nullable().optional(),
    recordIds: z.array(Id).optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  }),
  output: Task,
  errors: {
    forbidden: 'no edit in Tasks',
    invalid_input:
      'fields[].path "version": a conflict, the message quotes the newer values; "dueAt": not a date and time; "statusId": not a status of the Task\'s list (the message names the status); "assigneeIds.<n>": that User cannot work in the Sub-account',
  },
});

export const TaskComplete = contract({
  name: 'tasks.complete',
  input: z.object({
    id: Id,
    completeSubtasks: z.boolean().default(false),
  }),
  output: Task,
  errors: {
    forbidden: 'neither an assignee nor allowed to edit Tasks',
    invalid_input:
      'fields[].path "completeSubtasks": open subtasks and no confirmation (the message names them); "id": it waits on an open Task (the message names it)',
  },
});

export const TaskReopen = contract({ name: 'tasks.reopen', input: z.object({ id: Id }), output: Task, errors: { forbidden: 'neither an assignee nor allowed to edit Tasks' } });

export const TaskDelete = contract({
  name: 'tasks.delete',
  input: z.object({ id: Id }),
  output: Task,
  errors: {
    forbidden: 'no delete in Tasks',
    invalid_input: 'fields[].path "id": already in the trash (the message says so)',
    approval_required: 'a Connected assistant deleting many Tasks, by the same rule as Contacts',
  },
});

export const TaskRestore = contract({
  name: 'tasks.restore',
  input: z.object({ id: Id }),
  output: Task,
  errors: { forbidden: 'no delete in Tasks', not_found: "not in this Sub-account's trash" },
});

export const TaskList = contract({
  name: 'tasks.list',
  input: z.object({
    assigneeId: Id.optional(),
    projectId: Id.optional(),
    dueFrom: Instant.optional(),
    dueTo: Instant.optional(),
    filter: jsonParam(Filter).optional(),
    sort: listParam(jsonParam(Sort)).optional(),
    groupBy: z.enum(['project', 'status', 'assignee', 'priority']).optional(),
    smartListId: Id.optional(),
    trash: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  output: z.object({
    tasks: z.array(Task),
    count: z.number().int(),
    cursor: z.string().nullable(),
    groups: z.array(z.object({ key: z.string().nullable(), label: z.string(), taskIds: z.array(Id) })).optional(),
  }),
  errors: {
    invalid_input:
      'fields[].path under "filter" or "sort": an unknown field, or a status name the list does not have (the message names it); "cursor": not from this list',
  },
});

export const DependencyAdd = contract({
  name: 'tasks.dependencies.add',
  input: z.object({ taskId: Id, waitsOnId: Id }),
  output: Task,
  errors: { forbidden: 'no edit in Tasks', invalid_input: 'fields[].path "waitsOnId": a circular wait (the message says so), or the same Task' },
});

export const DependencyRemove = contract({ name: 'tasks.dependencies.remove', input: z.object({ taskId: Id, waitsOnId: Id }), output: Task, errors: { forbidden: 'no edit in Tasks' } });

export const RemindersSet = contract({
  name: 'tasks.reminders.set',
  input: z.object({ id: Id, reminders: z.array(z.object({ minutesBefore: z.number().int().positive() })) }),
  output: Task,
  errors: { forbidden: 'no edit in Tasks', invalid_input: 'fields[].path "reminders": the Task has no due date (the message says a due date is needed)' },
});

export const Series = z.object({
  id: Id,
  title: z.string(),
  description: z.string(),
  assigneeIds: z.array(Id),
  recordIds: z.array(Id),
  projectId: Id.nullable(),
  recurrence: Recurrence,
  endsOn: LocalDate.nullable(),
  active: z.boolean(),
  nextAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
});

export const RecurrenceCreate = contract({
  name: 'tasks.recurrences.create',
  input: z.object({
    taskId: Id.optional(),
    title: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    assigneeIds: z.array(Id).optional(),
    recordIds: z.array(Id).optional(),
    projectId: Id.optional(),
    recurrence: Recurrence,
    endsOn: LocalDate.optional(),
  }),
  output: Series,
  errors: {
    forbidden: 'no create in Tasks',
    invalid_input: 'fields[].path "endsOn": before the start (the message names the end date); "title": neither a title nor a taskId; "assigneeIds.<n>": that User cannot work in the Sub-account',
  },
});

export const RecurrenceUpdate = contract({
  name: 'tasks.recurrences.update',
  input: z.object({
    id: Id,
    title: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    assigneeIds: z.array(Id).optional(),
    recurrence: Recurrence.optional(),
    endsOn: LocalDate.nullable().optional(),
    active: z.boolean().optional(),
  }),
  output: Series,
  errors: { forbidden: 'no edit in Tasks', invalid_input: 'fields[].path "endsOn": before the start' },
});

export const RecurrenceDelete = contract({
  name: 'tasks.recurrences.delete',
  input: z.object({ id: Id }),
  output: Series,
  errors: { forbidden: 'no delete in Tasks' },
});

export const StatusList = z.object({ projectId: Id.nullable(), statuses: z.array(TaskStatus) });

export const StatusesGet = contract({
  name: 'tasks.statuses.get',
  input: z.object({ projectId: Id.optional() }),
  output: StatusList,
  errors: { not_found: 'the Project is missing or hidden' },
});

export const StatusesUpdate = contract({
  name: 'tasks.statuses.update',
  input: z.object({
    projectId: Id.optional(),
    statuses: z.array(z.object({ id: Id.optional(), name: z.string().trim().min(1), done: z.boolean() })),
    moveTo: z.record(z.string(), Id).optional(),
  }),
  output: StatusList,
  errors: {
    forbidden: 'no manage settings in Tasks',
    invalid_input:
      'fields[].path "statuses": no open status or no done status left (the message says a list needs one); "moveTo": a removed status holds Tasks and has no status named for them',
  },
});

export const Project = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  description: z.string(),
  ownerId: Id.nullable(),
  memberIds: z.array(Id),
  startOn: LocalDate.nullable(),
  dueOn: LocalDate.nullable(),
  recordId: Id.nullable(),
  private: z.boolean(),
  folderId: Id.nullable(),
  progress: z.object({ total: z.number().int(), done: z.number().int() }),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const ProjectCreate = contract({
  name: 'projects.create',
  input: z.object({
    name: z.string().trim().min(1),
    description: z.string().optional(),
    ownerId: Id.optional(),
    memberIds: z.array(Id).default([]),
    startOn: LocalDate.optional(),
    dueOn: LocalDate.optional(),
    recordId: Id.optional(),
    folderId: Id.optional(),
    private: z.boolean().default(false),
  }),
  output: Project,
  errors: {
    forbidden: 'no create in Projects',
    invalid_input: 'fields[].path "dueOn": before startOn (the message names both dates); "memberIds.<n>" or "ownerId": that User cannot work in the Sub-account (the message names them)',
  },
});

export const ProjectUpdate = contract({
  name: 'projects.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    ownerId: Id.nullable().optional(),
    memberIds: z.array(Id).optional(),
    startOn: LocalDate.nullable().optional(),
    dueOn: LocalDate.nullable().optional(),
    recordId: Id.nullable().optional(),
    private: z.boolean().optional(),
  }),
  output: Project,
  errors: {
    forbidden: 'no edit in Projects, or making it private or public when neither its owner nor an Admin',
    invalid_input:
      'fields[].path "id": a Task, not a Project (the message says only Projects can be private); "memberIds.<n>": that User cannot work in the Sub-account (the message names them); "dueOn": before startOn',
  },
});

export const ProjectGet = contract({
  name: 'projects.get',
  input: z.object({ id: Id }),
  output: Project,
  errors: { not_found: 'missing, in another Sub-account, out of reach (a private Project the caller is no member of), or in the trash' },
});

export const ProjectFolder = z.object({ id: Id, name: z.string(), parentId: Id.nullable() });

export const ProjectList = contract({
  name: 'projects.list',
  input: z.object({ trash: z.boolean().optional() }),
  output: z.object({
    projects: z.array(Project),
    folders: z.array(ProjectFolder),
  }),
  errors: {},
});

export const ProjectDelete = contract({
  name: 'projects.delete',
  input: z.object({ id: Id }),
  output: Project,
  errors: {
    forbidden: 'no delete in Projects',
    invalid_input: 'fields[].path "id": already in the trash',
    approval_required: 'a Connected assistant deleting a Project with more than 20 Tasks; approval.id names the request',
  },
});

export const ProjectRestore = contract({
  name: 'projects.restore',
  input: z.object({ id: Id }),
  output: Project,
  errors: { forbidden: 'no delete in Projects', not_found: "not in this Sub-account's trash" },
});

export const FolderCreate = contract({
  name: 'projects.folders.create',
  input: z.object({ name: z.string().trim().min(1), parentId: Id.optional() }),
  output: ProjectFolder,
  errors: { forbidden: 'no edit in Projects' },
});

export const FolderUpdate = contract({
  name: 'projects.folders.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), parentId: Id.nullable().optional() }),
  output: ProjectFolder,
  errors: { forbidden: 'no edit in Projects', invalid_input: 'fields[].path "parentId": the folder itself or one inside it (the message says a folder cannot go inside itself)' },
});

export const FolderDelete = contract({
  name: 'projects.folders.delete',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, movedProjectIds: z.array(Id), movedFolderIds: z.array(Id) }),
  errors: { forbidden: 'no edit in Projects' },
});

export const ProjectMove = contract({
  name: 'projects.move',
  input: z.object({ id: Id, folderId: Id.nullable() }),
  output: Project,
  errors: { forbidden: 'no edit in Projects' },
});

export const ProjectTemplate = z.object({
  id: Id,
  name: z.string(),
  roles: z.array(z.string()),
  tasks: z.array(
    z.object({
      title: z.string(),
      dueAfterDays: z.number().int().nullable(),
      role: z.string().nullable(),
      parent: z.number().int().nullable(),
      waitsOn: z.array(z.number().int()),
      status: z.string(),
    }),
  ),
});

export const TemplateCreate = contract({
  name: 'projects.templates.create',
  input: z.object({
    projectId: Id,
    name: z.string().trim().min(1),
    roles: z.record(z.string(), z.string()).default({}),
  }),
  output: ProjectTemplate,
  errors: { forbidden: 'no create in Projects' },
});

export const CreateFromTemplate = contract({
  name: 'projects.create-from-template',
  input: z.object({
    templateId: Id,
    name: z.string().trim().min(1).optional(),
    startOn: LocalDate.optional(),
    assignees: z.record(z.string(), Id).default({}),
    recordId: Id.optional(),
  }),
  output: z.object({ project: Project, tasks: z.array(Task) }),
  errors: {
    forbidden: 'no create in Projects',
    invalid_input: 'fields[].path "startOn": missing (the message names the start date); "assignees.<role>": missing or a User who cannot work in the Sub-account',
  },
});

export const TASKS_CONTRACTS = [
  TaskCreate, TaskGet, TaskUpdate, TaskComplete, TaskReopen, TaskDelete, TaskRestore, TaskList, DependencyAdd, DependencyRemove, RemindersSet,
  RecurrenceCreate, RecurrenceUpdate, RecurrenceDelete, StatusesGet, StatusesUpdate, ProjectCreate, ProjectUpdate, ProjectGet, ProjectList,
  ProjectDelete, ProjectRestore, FolderCreate, FolderUpdate, FolderDelete, ProjectMove, TemplateCreate, CreateFromTemplate,
];
