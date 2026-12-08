// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { rows, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { fieldsFor } from '@mados/shared/form-fields';
import * as z from 'zod';
import { listObjects, type ObjectRow } from './store.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const LESSON_KINDS = ['video', 'audio', 'text', 'file', 'page', 'quiz', 'assignment'] as const;

export const Release = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('immediate') }),
  z.object({ kind: z.literal('date'), at: BoundedOffsetInstant }),
  z.object({ kind: z.literal('days'), days: z.number().int().min(0).max(3650) }),
  z.object({ kind: z.literal('after-previous') }),
  z.object({ kind: z.literal('after-lesson'), lessonId: z.uuid(), needs: z.enum(['complete', 'quiz-passed', 'assignment-approved']).default('complete') }),
]);
export type ReleaseRule = z.output<typeof Release>;

export const QUIZ_TYPES = ['choice', 'checkbox'] as const;
const QUIZ_FIELD = fieldsFor(QUIZ_TYPES);
const MAX_CHOICES = 10;

export const FieldQuestion = QUIZ_FIELD.pick({ type: true }).extend({
  key: z.string().min(1).max(40),
  label: z.string().max(2000),
  options: z.array(z.string().max(500)),
  correct: z.array(z.number().int()),
});
export const ChoiceQuestion = z.object({
  id: z.string().min(1).max(40),
  text: z.string().min(1).max(2000),
  choices: z.array(z.string().min(1).max(500)).min(2).max(MAX_CHOICES),
  answer: z.number().int().min(0).max(MAX_CHOICES - 1),
});
export const Question = z.union([FieldQuestion, ChoiceQuestion]);
export type Question = z.output<typeof Question>;

export const QuizAnswer = z.union([z.number().int().min(0).max(MAX_CHOICES - 1), z.array(z.number().int().min(0).max(MAX_CHOICES - 1)).max(MAX_CHOICES)]);
export const QuizAnswers = z.record(z.string().max(40), QuizAnswer);

export const Quiz = z.object({ questions: z.array(Question).min(1).max(100), passPercent: z.number().int().min(0).max(100).default(80), retakes: z.number().int().min(0).max(100).default(2) });
export type QuizData = z.output<typeof Quiz>;

export interface PlainQuestion {
  id: string;
  text: string;
  choices: string[];
  multiple: boolean;
  correct: number[];
}

export function plainQuestion(q: Question): PlainQuestion {
  if ('key' in q) return { id: q.key, text: q.label, choices: q.options, multiple: q.type === 'checkbox', correct: [...new Set(q.correct)].sort((a, b) => a - b) };
  return { id: q.id, text: q.text, choices: q.choices, multiple: false, correct: [q.answer] };
}

export function quizKey(quiz: QuizData | null): unknown {
  return quiz === null ? null : { questions: quiz.questions.map(plainQuestion), passPercent: quiz.passPercent, retakes: quiz.retakes };
}

export function answeredRight(q: PlainQuestion, given: number | readonly number[] | undefined): boolean {
  if (given === undefined) return false;
  const picked = [...new Set(typeof given === 'number' ? [given] : given)].sort((a, b) => a - b);
  if (!q.multiple && picked.length !== 1) return false;
  return picked.length === q.correct.length && picked.every((p, i) => p === q.correct[i]);
}

export function quizProblems(quiz: QuizData, at: string): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const seen = new Set<string>();
  quiz.questions.forEach((q, i) => {
    const path = `${at}.questions.${i}`;
    const plain = plainQuestion(q);
    if (seen.has(plain.id)) out.push({ path: `${path}.${'key' in q ? 'key' : 'id'}`, message: `Two questions have the id "${plain.id}".` });
    seen.add(plain.id);
    if ('key' in q) {
      if (q.label.trim() === '') out.push({ path: `${path}.label`, message: `Question ${i + 1} needs its words.` });
      if (q.options.length < 2) out.push({ path: `${path}.options`, message: `Question ${i + 1} needs at least two choices.` });
      if (q.options.length > MAX_CHOICES) out.push({ path: `${path}.options`, message: `A question has at most ${MAX_CHOICES} choices; question ${i + 1} has ${q.options.length}.` });
      if (q.options.some((o) => o.trim() === '')) out.push({ path: `${path}.options`, message: `Question ${i + 1} has an empty choice.` });
      if (q.correct.some((c) => c < 0 || c >= q.options.length)) out.push({ path: `${path}.correct`, message: `Question ${i + 1}'s right answer must be one of its choices.` });
      else if (q.type === 'choice' && plain.correct.length !== 1) out.push({ path: `${path}.correct`, message: `Mark the one right answer of question ${i + 1}.` });
      else if (q.type === 'checkbox' && plain.correct.length === 0) out.push({ path: `${path}.correct`, message: `Mark the right answers of question ${i + 1}.` });
    } else if (q.answer >= q.choices.length) out.push({ path: `${path}.answer`, message: 'The right answer must be one of the choices.' });
  });
  return out;
}

export const QuizInput = Quiz.superRefine((quiz, ctx) => {
  for (const problem of quizProblems(quiz, '')) ctx.addIssue({ code: 'custom', path: problem.path.split('.').filter(Boolean).map((p) => (/^\d+$/.test(p) ? Number(p) : p)), message: problem.message });
});
export const Assignment = z.object({ instructions: z.string().max(10_000).default('') });

export interface CourseData {
  description: string;
  comments: boolean;
  autoAdvance: boolean;
  certificateTemplateId: string | null;
  badgeIds: string[];
}

export interface ModuleData {
  release: ReleaseRule;
}

export interface LessonData {
  kind: (typeof LESSON_KINDS)[number];
  body: string;
  videoId: string | null;
  fileIds: string[];
  pageId: string | null;
  release: ReleaseRule;
  quiz: QuizData | null;
  quizVersion: number;
  assignment: z.output<typeof Assignment> | null;
}

export const DEFAULT_COURSE: CourseData = { description: '', comments: true, autoAdvance: true, certificateTemplateId: null, badgeIds: [] };
export const DEFAULT_MODULE: ModuleData = { release: { kind: 'immediate' } };
export const DEFAULT_LESSON: LessonData = { kind: 'text', body: '', videoId: null, fileIds: [], pageId: null, release: { kind: 'immediate' }, quiz: null, quizVersion: 1, assignment: null };

export const courseData = (row: ObjectRow<Partial<CourseData>>): CourseData => ({ ...DEFAULT_COURSE, ...row.data });
export const moduleData = (row: ObjectRow<Partial<ModuleData>>): ModuleData => ({ ...DEFAULT_MODULE, ...row.data });
export const lessonData = (row: ObjectRow<Partial<LessonData>>): LessonData => ({ ...DEFAULT_LESSON, ...row.data });

export interface Outline {
  course: ObjectRow<Partial<CourseData>>;
  modules: ObjectRow<Partial<ModuleData>>[];
  lessons: ObjectRow<Partial<LessonData>>[];
}

export async function outlineOf(db: ClientBase, place: Place, course: ObjectRow<Partial<CourseData>>): Promise<Outline> {
  const modules = await listObjects<Partial<ModuleData>>(db, place, 'module', { parentIds: [course.id] });
  const lessons = modules.length ? await listObjects<Partial<LessonData>>(db, place, 'lesson', { parentIds: modules.map((m) => m.id) }) : [];
  const order = new Map(modules.map((m, i) => [m.id, i]));
  lessons.sort((a, b) => (order.get(a.parent_id ?? '') ?? 0) - (order.get(b.parent_id ?? '') ?? 0) || a.position - b.position || a.created_at.getTime() - b.created_at.getTime());
  return { course, modules, lessons };
}

export interface MemberProgress {
  completed: Map<string, Date>;
  unlockedEarly: Set<string>;
  positions: Map<string, number>;
  passedQuizzes: Set<string>;
  approvedAssignments: Set<string>;
}

export async function progressOf(db: ClientBase, place: Place, contactId: string, courseIds: readonly string[]): Promise<MemberProgress> {
  const found = courseIds.length
    ? await rows<{ lesson_id: string; completed_at: Date | null; unlocked_early_at: Date | null; position_seconds: number }>(
        db,
        'SELECT lesson_id, completed_at, unlocked_early_at, position_seconds FROM membership_progress WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND course_id = ANY ($4::uuid[])',
        [place.subAccountId, place.accountId, contactId, courseIds],
      )
    : [];
  const attempts = courseIds.length
    ? await rows<{ lesson_id: string; kind: string; passed: boolean | null; status: string }>(
        db,
        'SELECT lesson_id, kind, passed, status FROM membership_attempts WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND course_id = ANY ($4::uuid[])',
        [place.subAccountId, place.accountId, contactId, courseIds],
      )
    : [];
  const progress: MemberProgress = { completed: new Map(), unlockedEarly: new Set(), positions: new Map(), passedQuizzes: new Set(), approvedAssignments: new Set() };
  for (const p of found) {
    if (p.completed_at !== null) progress.completed.set(p.lesson_id, p.completed_at);
    if (p.unlocked_early_at !== null) progress.unlockedEarly.add(p.lesson_id);
    progress.positions.set(p.lesson_id, p.position_seconds);
  }
  for (const a of attempts) {
    if (a.kind === 'quiz' && a.passed === true) progress.passedQuizzes.add(a.lesson_id);
    if (a.kind === 'assignment' && a.status === 'approved') progress.approvedAssignments.add(a.lesson_id);
  }
  return progress;
}

export interface LessonState {
  open: boolean;
  opensAt: Date | null;
  waitingFor: string | null;
}

function ruleState(rule: ReleaseRule, at: number, since: number | null, previous: string | null, outline: Outline, progress: MemberProgress): LessonState {
  switch (rule.kind) {
    case 'immediate':
      return { open: true, opensAt: null, waitingFor: null };
    case 'date': {
      const when = new Date(rule.at);
      return when.getTime() <= at ? { open: true, opensAt: null, waitingFor: null } : { open: false, opensAt: when, waitingFor: `opens on ${when.toISOString()}` };
    }
    case 'days': {
      const from = since ?? at;
      const when = new Date(from + rule.days * 86_400_000);
      return when.getTime() <= at ? { open: true, opensAt: null, waitingFor: null } : { open: false, opensAt: when, waitingFor: `opens ${rule.days} days after access began, on ${when.toISOString()}` };
    }
    case 'after-previous': {
      if (previous === null || progress.completed.has(previous)) return { open: true, opensAt: null, waitingFor: null };
      const name = outline.lessons.find((l) => l.id === previous)?.name ?? 'the previous lesson';
      return { open: false, opensAt: null, waitingFor: `opens once "${name}" is complete` };
    }
    case 'after-lesson': {
      const name = outline.lessons.find((l) => l.id === rule.lessonId)?.name ?? 'an earlier lesson';
      const done =
        rule.needs === 'quiz-passed' ? progress.passedQuizzes.has(rule.lessonId) : rule.needs === 'assignment-approved' ? progress.approvedAssignments.has(rule.lessonId) : progress.completed.has(rule.lessonId);
      const what = rule.needs === 'quiz-passed' ? 'its quiz is passed' : rule.needs === 'assignment-approved' ? 'its assignment is approved' : 'it is complete';
      return done ? { open: true, opensAt: null, waitingFor: null } : { open: false, opensAt: null, waitingFor: `opens once "${name}": ${what}` };
    }
  }
}

export function lessonStates(outline: Outline, progress: MemberProgress, at: number, since: number | null): Map<string, LessonState> {
  const states = new Map<string, LessonState>();
  const modules = new Map(outline.modules.map((m) => [m.id, m]));
  let previous: string | null = null;
  for (const lesson of outline.lessons) {
    if (progress.unlockedEarly.has(lesson.id)) {
      states.set(lesson.id, { open: true, opensAt: null, waitingFor: null });
      previous = lesson.id;
      continue;
    }
    const module = modules.get(lesson.parent_id ?? '');
    const moduleRule = module ? moduleData(module).release : ({ kind: 'immediate' } as const);
    const own = lessonData(lesson).release;
    const first = ruleState(moduleRule, at, since, previous, outline, progress);
    const second = first.open ? ruleState(own, at, since, previous, outline, progress) : first;
    states.set(lesson.id, second);
    previous = lesson.id;
  }
  return states;
}

export function checkWaitsOnEarlier(outline: Outline, lessonOrModuleId: string, rule: ReleaseRule): string | null {
  if (rule.kind !== 'after-lesson') return null;
  const index = outline.lessons.findIndex((l) => l.id === rule.lessonId);
  if (index === -1) return 'That lesson is not in this course.';
  const target = outline.lessons.findIndex((l) => l.id === lessonOrModuleId);
  const firstOfModule = outline.lessons.findIndex((l) => l.parent_id === lessonOrModuleId);
  const at = target !== -1 ? target : firstOfModule;
  if (at !== -1 && index >= at) return 'A lesson can wait only for an earlier one in the course.';
  if (at === -1 && outline.modules.some((m) => m.id === lessonOrModuleId)) {
    const modIndex = outline.modules.findIndex((m) => m.id === lessonOrModuleId);
    const lessonModule = outline.modules.findIndex((m) => m.id === outline.lessons[index]?.parent_id);
    if (lessonModule >= modIndex) return 'A lesson can wait only for an earlier one in the course.';
  }
  return null;
}
