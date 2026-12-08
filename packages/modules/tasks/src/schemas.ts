// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, Tag } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';

export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;

export const TimeZone = z.string().refine(isNamedTimeZone, 'a named time zone, such as Europe/London');

export const Recurrence = z.object({
  rule: z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[^;]+)*$/),
  timeZone: TimeZone,
  startsOn: LocalDate,
  startsAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
});

export const Priority = z.enum(['low', 'normal', 'high', 'urgent']);

export const TaskStatus = z.object({ id: Id, name: z.string(), done: z.boolean(), position: z.number().int() });

export const Reminder = z.object({ minutesBefore: z.number().int().positive() });

export const Task = z.object({
  id: Id,
  version: z.number().int(),
  title: z.string().optional(),
  description: z.string().optional(),
  assigneeIds: z.array(Id).optional(),
  dueAt: Instant.nullable().optional(),
  priority: Priority.optional(),
  statusId: Id.optional(),
  done: z.boolean().optional(),
  completedAt: Instant.nullable().optional(),
  completedBy: Id.nullable().optional(),
  overdue: z.boolean().optional(),
  projectId: Id.nullable().optional(),
  parentId: Id.nullable().optional(),
  subtasks: z.object({ total: z.number().int(), done: z.number().int().optional() }).optional(),
  waitsOn: z.array(Id).optional(),
  blocks: z.array(Id).optional(),
  recordIds: z.array(Id).optional(),
  reminders: z.array(Reminder).optional(),
  seriesId: Id.nullable().optional(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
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

export const StatusList = z.object({ projectId: Id.nullable(), statuses: z.array(TaskStatus) });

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

export const ProjectFolder = z.object({ id: Id, name: z.string(), parentId: Id.nullable() });

export const TemplateTask = z.object({
  title: z.string(),
  dueAfterDays: z.number().int().nullable(),
  role: z.string().nullable(),
  parent: z.number().int().nullable(),
  waitsOn: z.array(z.number().int()),
  status: z.string(),
});

export const TemplateDefinition = z.object({ roles: z.array(z.string()), tasks: z.array(TemplateTask) });

export const ProjectTemplate = z.object({
  id: Id,
  name: z.string(),
  roles: z.array(z.string()),
  tasks: z.array(TemplateTask),
});
