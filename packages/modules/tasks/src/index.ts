// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, registerKindHooks, rows, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import { taskBulk } from './bulk.ts';
import { keepReminders, keepSeries, nextOccurrence, reminderTimingChanged, seriesTimingChanged, type Clock, type ReminderTiming } from './due.ts';
import { FOLDER, SERIES, STATUS, TEMPLATE, loadObject, objectUndoTarget, stateOfObject, writeObject, type ObjectState } from './objects.ts';
import { PROJECT, TASK, checkTaskMerge, followTaskMerge, projectHooks, projectUndoTarget, taskHooks, taskUndoTarget, visibleProject } from './store.ts';
import { projectTools } from './tools/projects.ts';
import { settingsTools } from './tools/settings.ts';
import { taskTools } from './tools/tasks.ts';

export function taskUndoTargets(now: Clock = Date.now): Readonly<Record<string, RecordUndoTarget>> {
  return {
    [TASK]: {
      ...taskUndoTarget,
      async restore(db, place, recordId, state, was) {
        const out = await taskUndoTarget.restore(db, place, recordId, state);
        if (reminderTimingChanged(was as ReminderTiming | null | undefined, state as ReminderTiming | null)) await keepReminders(db, place, [recordId], now);
        return out;
      },
    },
    [PROJECT]: projectUndoTarget,
    [STATUS.kind]: { ...objectUndoTarget(STATUS), right: { module: 'tasks', action: 'manage-settings' } },
    [FOLDER.kind]: {
      ...objectUndoTarget(FOLDER),
      async afterUndo(context, place, items) {
        const db = context.db as ClientBase;
        const ids = items.map((i) => i.recordId);
        const held = await rows<{ name: string }>(
          db,
          `SELECT f.name FROM project_folders f WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id = ANY ($3::uuid[]) AND f.deleted_at IS NOT NULL
             AND (EXISTS (SELECT 1 FROM projects p WHERE p.sub_account_id = f.sub_account_id AND p.account_id = f.account_id AND p.folder_id = f.id)
               OR EXISTS (SELECT 1 FROM project_folders c WHERE c.sub_account_id = f.sub_account_id AND c.account_id = f.account_id AND c.parent_id = f.id AND c.deleted_at IS NULL))
           LIMIT 1`,
          [place.subAccountId, place.accountId, ids],
        );
        const first = held[0];
        if (first) throw invalid('entryId', `The folder "${first.name}" holds Projects or folders moved into it since, so it cannot go back to the trash. Move them out first.`);
      },
    },
    [TEMPLATE.kind]: objectUndoTarget(TEMPLATE),
    [SERIES.kind]: {
      ...objectUndoTarget(SERIES),
      async restore(db, place, recordId, state) {
        if (state === null) {
          const out = await objectUndoTarget(SERIES).restore(db, place, recordId, null);
          await keepSeries(db, recordId, null, now);
          return out;
        }
        const current = await loadObject(db, place, SERIES, recordId, true);
        if (!current) throw new Error(`the ${SERIES.kind} ${recordId} is gone`);
        const back = stateOfObject(SERIES, state as ObjectState);
        const reschedule = seriesTimingChanged(current, back);
        let nextAt = (current['nextAt'] as string | null) ?? null;
        if (reschedule) {
          const active = back.deletedAt === null && back['active'] === true;
          nextAt = active ? nextOccurrence(back['recurrence'] as Parameters<typeof nextOccurrence>[0], (back['endsOn'] as string | null) ?? null, now()) : null;
        }
        const version = await writeObject(db, place, SERIES, recordId, { ...back, nextAt });
        if (reschedule) await keepSeries(db, recordId, nextAt, now);
        return { version };
      },
      async mayUndo(context, place, recordId) {
        const series = await loadObject(context.db as ClientBase, place, SERIES, recordId);
        const projectId = (series?.['projectId'] as string | null | undefined) ?? null;
        if (projectId !== null) await visibleProject(context, place, projectId, { trash: true });
      },
    },
  };
}

export interface TasksModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export interface TasksOptions {
  now?: Clock;
}

export function createTasks(options: TasksOptions = {}): TasksModule {
  const now = options.now ?? Date.now;
  registerKindHooks(TASK, { ...taskHooks, bulk: taskBulk(now), merged: followTaskMerge, mergeCheck: checkTaskMerge });
  registerKindHooks(PROJECT, projectHooks);
  return { tools: [...taskTools(now), ...settingsTools(now), ...projectTools()], undoTargets: taskUndoTargets(now) };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
