// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, actingUser, dbOf, forbidden, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { own } from '@mados/shared';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Assignment, Quiz, QuizAnswers, QuizInput, answeredRight, lessonData, plainQuestion, quizKey, type LessonData } from '../courses.ts';
import { memberHere } from '../access.ts';
import { award } from '../points.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, getObject, logObject, updateObject } from '../store.ts';
import { Id, Instant, MEMBER, requireContacts, visibleContacts } from './common.ts';
import { openLesson } from './learn.ts';
import { memberPart } from './portal.ts';

export const QUIZ_PASSED = 'memberships.quiz.passed';
export const ASSIGNMENT_APPROVED = 'memberships.assignment.approved';

interface AttemptRow {
  id: string;
  contact_id: string;
  course_id: string;
  lesson_id: string;
  kind: 'quiz' | 'assignment';
  attempt: number;
  answers: Record<string, unknown>;
  score_percent: number | null;
  passed: boolean | null;
  status: 'marked' | 'submitted' | 'approved' | 'rejected';
  review: { by?: string; comment?: string; at?: string } | null;
  version: string;
  created_at: Date;
}

const COLUMNS = 'id, contact_id, course_id, lesson_id, kind, attempt, answers, score_percent, passed, status, review, version, created_at';

const AttemptOut = z.object({
  id: Id,
  contactId: Id,
  lessonId: Id,
  kind: z.enum(['quiz', 'assignment']),
  attempt: z.number().int(),
  scorePercent: z.number().int().nullable(),
  passed: z.boolean().nullable(),
  status: z.enum(['marked', 'submitted', 'approved', 'rejected']),
  comment: z.string().nullable(),
  retakesLeft: z.number().int().nullable(),
  createdAt: Instant,
});

const attemptOut = (a: AttemptRow, retakesLeft: number | null) => ({
  id: a.id,
  contactId: a.contact_id,
  lessonId: a.lesson_id,
  kind: a.kind,
  attempt: a.attempt,
  scorePercent: a.score_percent,
  passed: a.passed,
  status: a.status,
  comment: a.review?.comment ?? null,
  retakesLeft,
  createdAt: a.created_at.toISOString(),
});

async function attemptsOf(db: ClientBase, place: Place, contactId: string, lessonId: string, kind: 'quiz' | 'assignment'): Promise<AttemptRow[]> {
  return rows<AttemptRow>(db, `SELECT ${COLUMNS} FROM membership_attempts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND lesson_id = $4 AND kind = $5 ORDER BY attempt`, [
    place.subAccountId,
    place.accountId,
    contactId,
    lessonId,
    kind,
  ]);
}

export async function latestAttempt(db: ClientBase, place: Place, contactId: string, lessonId: string) {
  const [a] = await rows<AttemptRow>(db, `SELECT ${COLUMNS} FROM membership_attempts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND lesson_id = $4 ORDER BY attempt DESC, created_at DESC LIMIT 1`, [
    place.subAccountId,
    place.accountId,
    contactId,
    lessonId,
  ]);
  if (!a) return null;
  return { attempt: a.attempt, kind: a.kind, status: a.status, scorePercent: a.score_percent, passed: a.passed, comment: a.review?.comment ?? null, reviewedAt: a.review?.at ?? null, submittedAt: a.created_at.toISOString() };
}

export const LatestAttempt = z.object({
  attempt: z.number().int(),
  kind: z.enum(['quiz', 'assignment']),
  status: z.enum(['marked', 'submitted', 'approved', 'rejected']),
  scorePercent: z.number().int().nullable(),
  passed: z.boolean().nullable(),
  comment: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  submittedAt: Instant,
});

function logAttempt(context: ToolContext, before: AttemptRow | null, after: AttemptRow): void {
  const state = (a: AttemptRow) => ({ status: a.status, review: (a.review ?? null) as never, passed: a.passed, scorePercent: a.score_percent });
  context.activity.change({ recordKind: 'membership-attempt', recordId: after.id, before: before === null ? null : state(before), after: state(after), versionBefore: before === null ? null : Number(before.version), versionAfter: Number(after.version) });
}

export const attemptUndoTarget = {
  async lockVersion(db: ClientBase, place: Place, id: string) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_attempts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db: ClientBase, place: Place, id: string, state: unknown) {
    const s = state as { status?: AttemptRow['status']; review?: unknown } | null;
    const row = await one<{ version: string }>(
      db,
      'UPDATE membership_attempts SET status = $4, review = $5::jsonb, updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
      [place.subAccountId, place.accountId, id, s?.status ?? 'submitted', JSON.stringify(s?.review ?? null)],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export function assessmentTools(): AnyTool[] {
  const update = recordTool({
    name: 'memberships.assessments.update',
    title: "Set a lesson's quiz or assignment",
    description:
      "Sets a lesson's quiz (questions with their right answers, a pass mark and how many retakes) or assignment (instructions), or takes either away (null). A question is the shared field shape (key, its id; label, the question; type choice for one right answer or checkbox for several; options, the choices) with correct, the indexes of the right options; the first shape (id, text, choices, answer: the right choice's index) is still taken and kept as written. A change to a quiz's questions or key applies to new attempts; past attempts keep the key they were marked with.",
    input: z.object({ lessonId: Id, quiz: QuizInput.nullable().optional(), assignment: Assignment.nullable().optional() }),
    output: z.object({ lessonId: Id, quiz: Quiz.nullable(), assignment: Assignment.nullable() }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [
      {
        lessonId: EXAMPLE_ID,
        quiz: {
          questions: [
            { key: 'q1', label: 'How many breaths?', type: 'choice', options: ['One', 'Two'], correct: [1] },
            { key: 'q2', label: 'Which help balance?', type: 'checkbox', options: ['A wide stance', 'Holding your breath', 'A fixed gaze'], correct: [0, 2] },
          ],
          passPercent: 80,
          retakes: 2,
        },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<LessonData>>(db, place, 'lesson', input.lessonId, { lock: true });
      const d = lessonData(before);
      const quiz = input.quiz === undefined ? d.quiz : input.quiz;
      const assignment = input.assignment === undefined ? d.assignment : input.assignment;
      const kind = d.kind !== 'text' ? d.kind : quiz !== null ? 'quiz' : assignment !== null ? 'assignment' : d.kind;
      const next: LessonData = { ...d, quiz, quizVersion: sameValue(quizKey(quiz), quizKey(d.quiz)) ? d.quizVersion : d.quizVersion + 1, assignment, kind };
      if (sameValue(next, d)) return kept(context, { lessonId: before.id, quiz: d.quiz, assignment: d.assignment });
      const after = await updateObject(db, place, before, context.now(), { data: next });
      logObject(context, before, after);
      return { lessonId: after.id, quiz: next.quiz, assignment: next.assignment };
    },
  });

  const submit = recordTool({
    name: 'memberships.assessments.submit',
    title: 'Submit a quiz or an assignment',
    description:
      "A Member answers a lesson's quiz (marked at once against its key: passed at its pass mark; refused once no retakes are left, saying how to ask for more) or submits its assignment (files and text) for staff to review. Only while the lesson is open to them.",
    input: z.object({
      lessonId: Id,
      answers: QuizAnswers.optional(),
      fileIds: z.array(Id).max(10).optional(),
      text: z.string().max(20_000).optional(),
    }),
    output: AttemptOut,
    tables: ['membership_attempts', 'membership_points'],
    actionClass: 'irreversible',
    undo: { none: 'An attempt stays counted; staff can allow more retakes.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ lessonId: EXAMPLE_ID, answers: { q1: 1 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'courses');
      const contactId = await memberHere(context, db, place);
      const { lesson, course } = await openLesson(context, db, place, contactId, input.lessonId);
      const d = lessonData(lesson);
      const kind: 'quiz' | 'assignment' = input.answers !== undefined ? 'quiz' : 'assignment';
      if (kind === 'quiz' && d.quiz === null) throw invalid('answers', 'This lesson has no quiz.');
      if (kind === 'assignment' && d.assignment === null) throw invalid('fileIds', 'This lesson has no assignment.');
      const past = await attemptsOf(db, place, contactId, lesson.id, kind);
      let score: number | null = null;
      let passed: boolean | null = null;
      let retakesLeft: number | null = null;
      if (kind === 'quiz' && d.quiz !== null) {
        if (past.some((a) => a.passed === true)) throw invalid('answers', 'You passed this quiz already.');
        const allowed = d.quiz.retakes + 1;
        if (past.length >= allowed) throw forbidden(`You have no retakes left on this quiz (${allowed} attempts). Ask the business for another try; the lesson after it stays locked until then.`);
        const right = d.quiz.questions.map(plainQuestion).filter((q) => answeredRight(q, own(input.answers, q.id))).length;
        score = Math.round((right / d.quiz.questions.length) * 100);
        passed = score >= d.quiz.passPercent;
        retakesLeft = passed ? 0 : allowed - past.length - 1;
      }
      const row = await one<AttemptRow>(
        db,
        `INSERT INTO membership_attempts (sub_account_id, account_id, id, contact_id, course_id, lesson_id, kind, attempt, answers, score_percent, passed, status, key_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $14) RETURNING ${COLUMNS}`,
        [
          place.subAccountId,
          place.accountId,
          uuidv7(),
          contactId,
          course.id,
          lesson.id,
          kind,
          past.length + 1,
          JSON.stringify(kind === 'quiz' ? { answers: input.answers } : { fileIds: input.fileIds ?? [], text: input.text ?? '' }),
          score,
          passed,
          kind === 'quiz' ? 'marked' : 'submitted',
          kind === 'quiz' ? d.quizVersion : null,
          new Date(context.now()),
        ],
      );
      if (!row) throw new Error('a new attempt came back empty');
      logAttempt(context, null, row);
      if (passed === true) {
        context.activity.event({ type: QUIZ_PASSED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, courseId: course.id, lessonId: lesson.id, scorePercent: score } });
        await award(context, db, place, contactId, 'quiz-passed', lesson.id);
      }
      return attemptOut(row, retakesLeft);
    },
  });

  const review = recordTool({
    name: 'memberships.assignments.review',
    title: 'Review an assignment',
    description: "Staff approve a Member's submitted assignment (with a comment the Member sees; a lesson waiting on it opens) or send it back. Undo puts it back in review.",
    input: z.object({ id: Id, approve: z.boolean(), comment: z.string().max(5000).optional() }),
    output: AttemptOut,
    tables: ['membership_attempts'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, approve: true, comment: 'Lovely work' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await one<AttemptRow>(db, `SELECT ${COLUMNS} FROM membership_attempts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = 'assignment' FOR UPDATE`, [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!before) throw notFound();
      await requireContacts(context, db, place, [before.contact_id]);
      const status = input.approve ? 'approved' : 'rejected';
      const reviewed = { by: actingUser(context.tenant) ?? context.tenant.principal.id, comment: input.comment ?? null, at: new Date(context.now()).toISOString() };
      if (before.status === status && (before.review?.comment ?? null) === reviewed.comment) return kept(context, attemptOut(before, null));
      const after = await one<AttemptRow>(
        db,
        `UPDATE membership_attempts SET status = $4, review = $5::jsonb, updated_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [place.subAccountId, place.accountId, before.id, status, JSON.stringify(reviewed), new Date(context.now())],
      );
      if (!after) throw notFound();
      logAttempt(context, before, after);
      if (input.approve) context.activity.event({ type: ASSIGNMENT_APPROVED, schemaVersion: 1, recordKind: 'contact', recordId: before.contact_id, data: { contactId: before.contact_id, courseId: before.course_id, lessonId: before.lesson_id } });
      return attemptOut(after, null);
    },
  });

  const list = recordTool({
    name: 'memberships.attempts.list',
    title: 'List quiz attempts and assignments',
    description:
      "Members' quiz attempts and submitted assignments, newest first, for staff to review: each with its Member, course and lesson, its score or review, and what was handed in (an assignment's text and files, a quiz's answers). Narrow it by course, lesson, Member, kind or status (submitted: assignments waiting for review). Only Members whose Contact the caller's Role shows them are listed.",
    input: z.object({
      courseId: Id.optional(),
      lessonId: Id.optional(),
      contactId: Id.optional(),
      kind: z.enum(['quiz', 'assignment']).optional(),
      status: z.enum(['marked', 'submitted', 'approved', 'rejected']).optional(),
    }),
    output: z.object({
      attempts: z.array(
        AttemptOut.extend({
          courseId: Id,
          reviewedAt: z.string().nullable(),
          submission: z.object({ text: z.string().nullable(), fileIds: z.array(Id), answers: z.record(z.string(), z.union([z.number().int(), z.array(z.number().int())])).nullable() }),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}, { kind: 'assignment', status: 'submitted' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.contactId !== undefined) await requireContacts(context, db, place, [input.contactId]);
      const values: unknown[] = [place.subAccountId, place.accountId];
      const where: string[] = [];
      const filters: readonly (readonly [string, string | undefined])[] = [
        ['course_id', input.courseId],
        ['lesson_id', input.lessonId],
        ['contact_id', input.contactId],
        ['kind', input.kind],
        ['status', input.status],
      ];
      for (const [column, value] of filters) {
        if (value === undefined) continue;
        values.push(value);
        where.push(`AND ${column} = $${values.length}`);
      }
      const found = await rows<AttemptRow>(db, `SELECT ${COLUMNS} FROM membership_attempts WHERE sub_account_id = $1 AND account_id = $2 ${where.join(' ')} ORDER BY created_at DESC, id LIMIT 500`, values);
      const seen = await visibleContacts(context, db, place, found.map((a) => a.contact_id));
      return {
        attempts: found
          .filter((a) => seen.has(a.contact_id))
          .map((a) => {
            const handed = a.answers as { answers?: Record<string, number | number[]>; fileIds?: string[]; text?: string };
            return {
              ...attemptOut(a, null),
              courseId: a.course_id,
              reviewedAt: a.review?.at ?? null,
              submission: {
                text: a.kind === 'assignment' ? (handed.text ?? '') : null,
                fileIds: a.kind === 'assignment' ? (handed.fileIds ?? []) : [],
                answers: a.kind === 'quiz' ? (handed.answers ?? {}) : null,
              },
            };
          }),
      };
    },
  });

  return [update, submit, review, list];
}

