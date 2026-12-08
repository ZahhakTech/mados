// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BusinessEventInput, ChangeLine } from '@mados/outbox';
import { bumpVersions, findRecords, invalid, stateOf, type KindBulk } from '@mados/record-core';
import { boundingDates } from '@mados/shared/local-time';
import { sameValue } from '@mados/tools';
import { keepReminders, type Clock } from './due.ts';
import { Instant, Priority } from './schemas.ts';
import { TASK, loadTasks, snapshotOf, taskTyped, writeTask, type TaskTyped } from './store.ts';

type Outcome = { outcome: 'done' | 'skipped' | 'failed'; reason: string | null };

const DueAt = Instant.nullable();

function withField(row: TaskTyped, field: string, value: unknown): TaskTyped {
  const next = taskTyped(row);
  if (field === 'dueAt') {
    const due = DueAt.parse(value);
    next.dueAt = due === null ? null : new Date(due).toISOString();
    if (due === null) next.reminders = [];
  } else next.priority = Priority.parse(value);
  return next;
}

export function taskBulk(now: Clock): KindBulk {
  return {
    fields: ['dueAt', 'priority'],

    check(_context, _place, field, value) {
      if (field === 'dueAt' && !boundingDates(() => DueAt.safeParse(value)).success) {
        return Promise.reject(invalid('action.value', 'Give the due date and time as an ISO 8601 instant in UTC between the years 1900 and 2999, such as 2027-01-15T10:00:00Z, or null to clear it.'));
      }
      if (field === 'priority' && !Priority.safeParse(value).success) return Promise.reject(invalid('action.value', `Give one of the priorities: ${Priority.options.join(', ')}.`));
      return Promise.resolve();
    },

    async apply(db, place, ids, field, value) {
      const lines: ChangeLine[] = [];
      const events: BusinessEventInput[] = [];
      const outcomes = new Map<string, Outcome>();
      const records = await findRecords(db, place, ids, { lock: true });
      const typed = await loadTasks(db, place, ids, true);
      const changes: { id: string; before: TaskTyped; after: TaskTyped }[] = [];
      for (const id of ids) {
        const record = records.get(id);
        const row = typed.get(id);
        if (!record || !row || record.kind !== TASK) {
          outcomes.set(id, { outcome: 'failed', reason: 'The Task is gone.' });
          continue;
        }
        if (record.deletedAt !== null) {
          outcomes.set(id, { outcome: 'skipped', reason: 'The Task is in the trash.' });
          continue;
        }
        const before = taskTyped(row);
        const after = withField(row, field, value);
        if (sameValue(before, after)) {
          outcomes.set(id, { outcome: 'skipped', reason: 'Nothing to change.' });
          continue;
        }
        changes.push({ id, before, after });
      }
      const versions = await bumpVersions(db, place, changes.map((c) => c.id));
      for (const c of changes) {
        const record = records.get(c.id);
        if (!record) continue;
        await writeTask(db, place, c.id, c.after);
        const shared = stateOf(record);
        lines.push({
          recordKind: TASK,
          recordId: c.id,
          before: snapshotOf(TASK, { typed: c.before, shared }),
          after: snapshotOf(TASK, { typed: c.after, shared }),
          versionBefore: record.version,
          versionAfter: versions.get(c.id) ?? record.version + 1,
        });
        outcomes.set(c.id, { outcome: 'done', reason: null });
        events.push({ type: 'tasks.updated', schemaVersion: 1, recordKind: TASK, recordId: c.id, data: { taskId: c.id } });
      }
      if (field === 'dueAt') await keepReminders(db, place, changes.map((c) => c.id), now);
      return { lines, events, outcomes };
    },
  };
}
