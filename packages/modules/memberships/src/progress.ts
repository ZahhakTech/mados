// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { derivedId, json, lockKey, notFound, one, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export const PROGRESS_LINE = 'membership-progress';

export const COURSE_STARTED = 'memberships.course.started';
export const MODULE_STARTED = 'memberships.module.started';
export const LESSON_STARTED = 'memberships.lesson.started';

const COURSE_START = 'memberships.course-start';

export interface ProgressRow {
  contact_id: string;
  lesson_id: string;
  course_id: string;
  started_at: Date | null;
  completed_at: Date | null;
  position_seconds: number;
  unlocked_early_at: Date | null;
  version: string;
}

const COLUMNS = 'p.contact_id, p.lesson_id, p.course_id, p.started_at, p.completed_at, p.position_seconds, p.unlocked_early_at, p.version';

const STARTED_SQL = '(p.started_at IS NOT NULL OR p.completed_at IS NOT NULL OR p.position_seconds > 0)';
export const isStarted = (row: ProgressRow | null): boolean => row !== null && (row.started_at !== null || row.completed_at !== null || row.position_seconds > 0);

async function progressRow(db: ClientBase, place: Place, contactId: string, lessonId: string, lock: boolean): Promise<ProgressRow | null> {
  const row = await one<ProgressRow>(
    db,
    `SELECT ${COLUMNS} FROM membership_progress p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.contact_id = $3 AND p.lesson_id = $4${lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, contactId, lessonId],
  );
  return row ?? null;
}

export async function lockProgress(db: ClientBase, place: Place, contactId: string, lessonId: string): Promise<ProgressRow | null> {
  return progressRow(db, place, contactId, lessonId, true);
}

async function startedBesides(db: ClientBase, place: Place, contactId: string, lessonId: string, within: { courseId: string } | { moduleId: string }): Promise<boolean> {
  const row =
    'courseId' in within
      ? await one<{ found: number }>(
          db,
          `SELECT 1 AS found FROM membership_progress p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.contact_id = $3 AND p.course_id = $4 AND p.lesson_id <> $5 AND ${STARTED_SQL} LIMIT 1`,
          [place.subAccountId, place.accountId, contactId, within.courseId, lessonId],
        )
      : await one<{ found: number }>(
          db,
          `SELECT 1 AS found FROM membership_progress p
             JOIN membership_objects o ON o.sub_account_id = p.sub_account_id AND o.account_id = p.account_id AND o.id = p.lesson_id
            WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.contact_id = $3 AND o.parent_id = $4 AND p.lesson_id <> $5 AND ${STARTED_SQL} LIMIT 1`,
          [place.subAccountId, place.accountId, contactId, within.moduleId, lessonId],
        );
  return row !== undefined;
}

export interface LessonPlace {
  lessonId: string;
  moduleId: string;
  courseId: string;
}

export interface TakenProgress {
  before: ProgressRow | null;
  startedAt: Date | null;
  starts: boolean;
  raiseStarted(): void;
}

export async function takeProgress(context: ToolContext, db: ClientBase, place: Place, contactId: string, lesson: LessonPlace): Promise<TakenProgress> {
  const seen = await progressRow(db, place, contactId, lesson.lessonId, false);
  if (isStarted(seen)) {
    const before = await lockProgress(db, place, contactId, lesson.lessonId);
    return { before, startedAt: before?.started_at ?? null, starts: false, raiseStarted: () => {} };
  }
  await lockKey(db, COURSE_START, place.subAccountId, contactId, lesson.courseId);
  const before = await lockProgress(db, place, contactId, lesson.lessonId);
  if (isStarted(before)) return { before, startedAt: before?.started_at ?? null, starts: false, raiseStarted: () => {} };
  const courseFirst = !(await startedBesides(db, place, contactId, lesson.lessonId, { courseId: lesson.courseId }));
  const moduleFirst = !(await startedBesides(db, place, contactId, lesson.lessonId, { moduleId: lesson.moduleId }));
  return {
    before,
    startedAt: new Date(context.now()),
    starts: true,
    raiseStarted: () => {
      const on = { schemaVersion: 1, recordKind: 'contact', recordId: contactId } as const;
      if (courseFirst) context.activity.event({ ...on, type: COURSE_STARTED, data: { contactId, courseId: lesson.courseId } });
      if (moduleFirst) context.activity.event({ ...on, type: MODULE_STARTED, data: { contactId, courseId: lesson.courseId, moduleId: lesson.moduleId } });
      context.activity.event({ ...on, type: LESSON_STARTED, data: { contactId, courseId: lesson.courseId, moduleId: lesson.moduleId, lessonId: lesson.lessonId } });
    },
  };
}

export async function putProgress(
  db: ClientBase,
  place: Place,
  contactId: string,
  lessonId: string,
  courseId: string,
  at: number,
  next: { startedAt: Date | null; completedAt: Date | null; positionSeconds: number; unlockedEarlyAt: Date | null },
): Promise<ProgressRow> {
  const row = await one<ProgressRow>(
    db,
    `INSERT INTO membership_progress AS p (sub_account_id, account_id, id, contact_id, lesson_id, course_id, started_at, completed_at, position_seconds, unlocked_early_at, updated_at)
     VALUES ($1, $2, $10, $3, $4, $5, $11, $6, $7, $8, $9)
     ON CONFLICT (sub_account_id, account_id, contact_id, lesson_id) DO UPDATE SET
       course_id = EXCLUDED.course_id, started_at = coalesce(p.started_at, EXCLUDED.started_at), completed_at = EXCLUDED.completed_at, position_seconds = EXCLUDED.position_seconds,
       unlocked_early_at = EXCLUDED.unlocked_early_at, updated_at = EXCLUDED.updated_at, version = p.version + 1
     RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, contactId, lessonId, courseId, next.completedAt, next.positionSeconds, next.unlockedEarlyAt, new Date(at), progressId(contactId, lessonId), next.startedAt],
  );
  if (!row) throw new Error('a progress row came back empty');
  return row;
}

const state = (p: ProgressRow) => ({
  contactId: p.contact_id,
  courseId: p.course_id,
  startedAt: p.started_at === null ? null : p.started_at.toISOString(),
  completedAt: p.completed_at === null ? null : p.completed_at.toISOString(),
  positionSeconds: p.position_seconds,
  unlockedEarlyAt: p.unlocked_early_at === null ? null : p.unlocked_early_at.toISOString(),
});

export const progressId = (contactId: string, lessonId: string): string => derivedId('membership-progress', contactId, lessonId);

export function logProgress(context: ToolContext, before: ProgressRow | null, after: ProgressRow): void {
  context.activity.change({
    recordKind: PROGRESS_LINE,
    recordId: progressId(after.contact_id, after.lesson_id),
    before: before === null ? null : json(state(before)),
    after: json(state(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export async function startLesson(context: ToolContext, db: ClientBase, place: Place, contactId: string, lesson: LessonPlace): Promise<{ started: boolean; row: ProgressRow | null }> {
  const taken = await takeProgress(context, db, place, contactId, lesson);
  if (!taken.starts) return { started: false, row: taken.before };
  const { before } = taken;
  const after = await putProgress(db, place, contactId, lesson.lessonId, lesson.courseId, context.now(), {
    startedAt: taken.startedAt,
    completedAt: before?.completed_at ?? null,
    positionSeconds: before?.position_seconds ?? 0,
    unlockedEarlyAt: before?.unlocked_early_at ?? null,
  });
  logProgress(context, before, after);
  taken.raiseStarted();
  return { started: true, row: after };
}

async function split(db: ClientBase, place: Place, id: string): Promise<[string, string]> {
  const row = await one<{ contact_id: string; lesson_id: string }>(db, 'SELECT contact_id, lesson_id FROM membership_progress WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row) throw notFound();
  return [row.contact_id, row.lesson_id];
}

export const progressUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_progress WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, s) {
    const [contactId, lessonId] = await split(db, place, id);
    const current = await lockProgress(db, place, contactId, lessonId);
    if (!current) throw notFound();
    const st = (s ?? {}) as { completedAt?: string | null; positionSeconds?: number; unlockedEarlyAt?: string | null };
    const row = await one<{ version: string }>(
      db,
      `UPDATE membership_progress SET completed_at = $5, position_seconds = $6, unlocked_early_at = $7, updated_at = now(), version = version + 1
        WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND lesson_id = $4 RETURNING version`,
      [place.subAccountId, place.accountId, contactId, lessonId, st.completedAt ? new Date(st.completedAt) : null, st.positionSeconds ?? 0, st.unlockedEarlyAt ? new Date(st.unlockedEarlyAt) : null],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};
