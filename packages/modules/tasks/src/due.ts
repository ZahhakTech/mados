// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cancelEvents, scheduleEvent } from '@mados/engine';
import { rows, type Place } from '@mados/record-core';
import { nextRecurrence, parseRecurrence, sameValue, type RecurrenceProblem, type RecurrenceRule } from '@mados/shared';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { ObjectState } from './objects.ts';
import type { Recurrence } from './schemas.ts';

export type Clock = () => number;

export const REMINDER_TOOL = 'tasks.reminders.fire';
export const SERIES_TOOL = 'tasks.recurrences.fire';
export const REMINDER_EVENT = 'tasks.reminder-due';
export const OCCURRENCE_EVENT = 'tasks.occurrence-due';

const MINUTE = 60_000;

const reminderKey = (taskId: string, minutesBefore?: number) => `task-reminder:${taskId}:${minutesBefore ?? '%'}`;
const seriesKey = (seriesId: string) => `task-series:${seriesId}`;

export interface ReminderTiming {
  dueAt?: string | null;
  done?: boolean;
  reminders?: { minutesBefore: number }[];
  deletedAt?: string | null;
}

export function reminderTimingChanged(before: ReminderTiming | null | undefined, after: ReminderTiming | null): boolean {
  return !before || !after || before.dueAt !== after.dueAt || before.done !== after.done || before.deletedAt !== after.deletedAt || !sameValue(before.reminders, after.reminders);
}

export const reminderAt = (dueAt: string, minutesBefore: number): number => Date.parse(dueAt) - minutesBefore * MINUTE;

export async function keepReminders(db: ClientBase, place: Place, ids: readonly string[], now: Clock): Promise<void> {
  if (ids.length === 0) return;
  const found = await rows<{ id: string; due_at: Date | null; done: boolean; reminders: { minutesBefore: number }[] | null; deleted_at: Date | null }>(
    db,
    `SELECT t.id, t.due_at, t.done, t.reminders, r.deleted_at FROM tasks t
       JOIN records r ON r.sub_account_id = t.sub_account_id AND r.account_id = t.account_id AND r.id = t.id
      WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = ANY ($3::uuid[])`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  const at = now();
  for (const t of found) {
    await cancelEvents(db, reminderKey(t.id));
    if (t.done || t.deleted_at !== null || t.due_at === null) continue;
    const dueAt = t.due_at.toISOString();
    for (const r of t.reminders ?? []) {
      const when = reminderAt(dueAt, r.minutesBefore);
      if (when <= at) continue;
      await scheduleEvent(db, {
        key: reminderKey(t.id, r.minutesBefore),
        type: REMINDER_EVENT,
        recordKind: 'task',
        recordId: t.id,
        data: { taskId: t.id, dueAt, minutesBefore: r.minutesBefore },
        at: new Date(when),
        now: at,
        tool: REMINDER_TOOL,
      });
    }
  }
}

type Rule = z.output<typeof Recurrence>;

export function readRule(rule: Rule): { ok: true; rule: RecurrenceRule } | { ok: false; problem: RecurrenceProblem } {
  return parseRecurrence(rule.rule);
}

export function nextOccurrence(rule: Rule, endsOn: string | null, from: number): string | null {
  const parsed = readRule(rule);
  if (!parsed.ok) return null;
  const next = nextRecurrence(parsed.rule, { date: rule.startsOn, time: rule.startsAt ?? '09:00', timeZone: rule.timeZone }, from);
  if (next === null || (endsOn !== null && next.date > endsOn)) return null;
  return new Date(next.at).toISOString();
}

export function seriesTimingChanged(current: ObjectState, next: ObjectState): boolean {
  return current.deletedAt !== next.deletedAt || current['active'] !== next['active'] || current['endsOn'] !== next['endsOn'] || !sameValue(current['recurrence'], next['recurrence']);
}

export async function keepSeries(db: ClientBase, seriesId: string, nextAt: string | null, now: Clock): Promise<void> {
  if (nextAt === null) {
    await cancelEvents(db, seriesKey(seriesId));
    return;
  }
  await scheduleEvent(db, {
    key: seriesKey(seriesId),
    type: OCCURRENCE_EVENT,
    recordKind: 'task-series',
    recordId: seriesId,
    data: { seriesId, at: nextAt },
    at: nextAt,
    now: now(),
    tool: SERIES_TOOL,
  });
}
