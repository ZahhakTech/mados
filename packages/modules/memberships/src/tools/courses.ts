// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, invalid, kept, notFound, one, placeOf, recordTool, type Place } from '@mados/record-core';
import { atAccountPrice, ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  Assignment,
  DEFAULT_COURSE,
  DEFAULT_LESSON,
  DEFAULT_MODULE,
  LESSON_KINDS,
  Quiz,
  QuizInput,
  Release,
  checkWaitsOnEarlier,
  courseData,
  lessonData,
  moduleData,
  outlineOf,
  quizKey,
  type CourseData,
  type LessonData,
  type ModuleData,
  type Outline,
  type ReleaseRule,
} from '../courses.ts';
import { liveMember } from '../members.ts';
import { lockProgress, logProgress, putProgress } from '../progress.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, findObject, getObject, insertObject, listObjects, logObject, patchHolds, updateObject, type ObjectPatch, type ObjectRow } from '../store.ts';
import { Id, Instant, nameOf, requireContacts } from './common.ts';

const ReleaseOut = Release;

const LessonOut = z.object({
  id: Id,
  moduleId: Id,
  name: z.string(),
  position: z.number().int(),
  kind: z.enum(LESSON_KINDS),
  body: z.string(),
  videoId: Id.nullable(),
  fileIds: z.array(Id),
  pageId: Id.nullable(),
  release: ReleaseOut,
  quiz: Quiz.nullable(),
  assignment: Assignment.nullable(),
});

const ModuleOut = z.object({ id: Id, name: z.string(), position: z.number().int(), release: ReleaseOut, lessons: z.array(LessonOut) });

export const CourseOut = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  status: z.enum(['draft', 'published']),
  comments: z.boolean(),
  autoAdvance: z.boolean(),
  certificateTemplateId: Id.nullable(),
  modules: z.array(ModuleOut),
  lessonCount: z.number().int(),
  deletedAt: Instant.nullable(),
  version: z.number().int(),
});

export function lessonOut(l: ObjectRow<Partial<LessonData>>) {
  const d = lessonData(l);
  return { id: l.id, moduleId: l.parent_id ?? '', name: l.name, position: l.position, kind: d.kind, body: d.body, videoId: d.videoId, fileIds: d.fileIds, pageId: d.pageId, release: d.release, quiz: d.quiz, assignment: d.assignment };
}

export function courseOut(outline: Outline) {
  const c = courseData(outline.course);
  return {
    id: outline.course.id,
    name: outline.course.name,
    description: c.description,
    status: outline.course.status === 'published' ? ('published' as const) : ('draft' as const),
    comments: c.comments,
    autoAdvance: c.autoAdvance,
    certificateTemplateId: c.certificateTemplateId,
    modules: outline.modules.map((m) => ({
      id: m.id,
      name: m.name,
      position: m.position,
      release: moduleData(m).release,
      lessons: outline.lessons.filter((l) => l.parent_id === m.id).map(lessonOut),
    })),
    lessonCount: outline.lessons.length,
    deletedAt: outline.course.deleted_at === null ? null : outline.course.deleted_at.toISOString(),
    version: Number(outline.course.version),
  };
}

const LessonInput = z.object({
  name: z.string().max(200),
  kind: z.enum(LESSON_KINDS).optional(),
  body: z.string().max(200_000).optional(),
  videoId: Id.nullable().optional(),
  fileIds: z.array(Id).max(50).optional(),
  pageId: Id.nullable().optional(),
  release: Release.optional(),
  quiz: QuizInput.nullable().optional(),
  assignment: Assignment.nullable().optional(),
});

const ModuleInput = z.object({ name: z.string().max(200), release: Release.optional(), lessons: z.array(LessonInput).max(200).optional() });

export async function isMemberPage(db: ClientBase, place: Place, id: string): Promise<boolean> {
  const page = await one<{ id: string }>(db, "SELECT id FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = 'page' AND deleted_at IS NULL", [place.subAccountId, place.accountId, id]);
  return page !== undefined;
}

async function checkLessonRefs(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  input: { videoId?: string | null | undefined; fileIds?: string[] | undefined; pageId?: string | null | undefined },
  path: string,
): Promise<void> {
  if (input.pageId && !(await isMemberPage(db, place, input.pageId))) {
    throw invalid(`${path}.pageId`, 'No such member page here: a page lesson shows a member page of this portal (memberships.pages.create makes one).');
  }
  if (input.videoId) {
    const video = await one<{ id: string }>(db, 'SELECT id FROM membership_videos WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      input.videoId,
    ]);
    if (!video) throw notFound();
  }
  for (const fileId of input.fileIds ?? []) {
    const file = await context.tools.call('media.files.get', { id: fileId });
    if (!file.ok) throw notFound();
  }
}

export function lessonFrom(input: { [K in keyof Omit<z.output<typeof LessonInput>, 'name'>]?: z.output<typeof LessonInput>[K] | undefined }, base: LessonData = DEFAULT_LESSON): LessonData {
  const quizChanged = input.quiz !== undefined && !sameValue(quizKey(input.quiz), quizKey(base.quiz));
  return {
    kind: input.kind ?? base.kind,
    body: input.body ?? base.body,
    videoId: input.videoId === undefined ? base.videoId : input.videoId,
    fileIds: input.fileIds ?? base.fileIds,
    pageId: input.pageId === undefined ? base.pageId : input.pageId,
    release: input.release ?? base.release,
    quiz: input.quiz === undefined ? base.quiz : input.quiz,
    quizVersion: quizChanged ? base.quizVersion + 1 : base.quizVersion,
    assignment: input.assignment === undefined ? base.assignment : input.assignment,
  };
}

const Op = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add-module'), name: z.string().max(200), position: z.number().int().min(0).optional(), release: Release.optional() }),
  z.object({ op: z.literal('update-module'), id: Id, name: z.string().max(200).optional(), position: z.number().int().min(0).optional(), release: Release.optional() }),
  z.object({ op: z.literal('delete-module'), id: Id }),
  LessonInput.extend({ op: z.literal('add-lesson'), moduleId: Id, position: z.number().int().min(0).optional() }),
  LessonInput.partial().extend({ op: z.literal('update-lesson'), id: Id }),
  z.object({ op: z.literal('move-lesson'), id: Id, moduleId: Id.optional(), position: z.number().int().min(0) }),
  z.object({ op: z.literal('duplicate-lesson'), id: Id }),
  z.object({ op: z.literal('delete-lesson'), id: Id }),
]);

async function courseRow(db: ClientBase, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}) {
  return getObject<Partial<CourseData>>(db, place, 'course', id, options);
}

async function moduleOfCourse(db: ClientBase, place: Place, courseId: string, id: string, lock = false): Promise<ObjectRow<Partial<ModuleData>>> {
  const m = await getObject<Partial<ModuleData>>(db, place, 'module', id, { lock });
  if (m.parent_id !== courseId) throw notFound();
  return m;
}

async function lessonOfCourse(db: ClientBase, place: Place, courseId: string, id: string, lock = false): Promise<ObjectRow<Partial<LessonData>>> {
  const l = await getObject<Partial<LessonData>>(db, place, 'lesson', id, { lock });
  const m = await findObject(db, place, 'module', l.parent_id ?? '');
  if (!m || m.parent_id !== courseId) throw notFound();
  return l;
}

async function reorder(context: ToolContext, db: ClientBase, place: Place, siblings: ObjectRow<unknown>[], moved: ObjectRow<unknown>, position: number): Promise<ObjectRow<unknown>> {
  const others = siblings.filter((s) => s.id !== moved.id);
  const at = Math.max(0, Math.min(position, others.length));
  others.splice(at, 0, moved);
  let result = moved;
  for (const [i, s] of others.entries()) {
    if (s.position === i && s.id !== moved.id) continue;
    if (s.id === moved.id) {
      if (s.position !== i) {
        const after = await updateObject(db, place, s, context.now(), { position: i });
        logObject(context, s, after);
        result = after;
      }
      continue;
    }
    const after = await updateObject(db, place, s, context.now(), { position: i });
    logObject(context, s, after);
  }
  return result;
}

type NewCourse = { name: string; description?: string | undefined; comments?: boolean | undefined; autoAdvance?: boolean | undefined; modules?: z.output<typeof ModuleInput>[] | undefined };

async function makeCourse(context: ToolContext, input: NewCourse) {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const at = context.now();
  const course = await insertObject<CourseData>(db, place, at, {
    kind: 'course',
    name: nameOf(input.name),
    status: 'draft',
    data: { ...DEFAULT_COURSE, description: input.description ?? '', comments: input.comments ?? true, autoAdvance: input.autoAdvance ?? true },
  });
  logObject(context, null, course);
  for (const [i, m] of (input.modules ?? []).entries()) {
    const module = await insertObject<ModuleData>(db, place, at, { kind: 'module', parentId: course.id, position: i, status: 'live', name: nameOf(m.name, `modules.${i}.name`), data: { ...DEFAULT_MODULE, release: m.release ?? DEFAULT_MODULE.release } });
    logObject(context, null, module);
    for (const [j, l] of (m.lessons ?? []).entries()) {
      await checkLessonRefs(context, db, place, l, `modules.${i}.lessons.${j}`);
      const lesson = await insertObject<LessonData>(db, place, at, { kind: 'lesson', parentId: module.id, position: j, status: 'live', name: nameOf(l.name, `modules.${i}.lessons.${j}.name`), data: lessonFrom(l) });
      logObject(context, null, lesson);
    }
  }
  return outlineOf(db, place, course);
}

const GenerateInput = z.object({
  description: z.string().min(1).max(4_000),
  lessons: z.number().int().min(1).max(30).optional(),
  level: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
  language: z.string().max(35).optional(),
  quizzes: z.boolean().optional(),
});

const GENERATE_ESTIMATE = { amountMicros: 60_000, currency: 'USD', description: 'One AI course draft: a few long replies, at most some cents' } as const;

const GENERATE_RULES = [
  'You draft online courses for a business to edit before it publishes them.',
  'Answer with the course as JSON in the shape asked for: its name, a description, and its modules, each with lessons and a short quiz.',
  'Each lesson body is the lesson text in plain paragraphs. A question\'s "answer" is the index of the right choice. Give 3 or 4 choices per question; a module with no quiz has no questions',
].join('\n');

function generateBrief(input: z.output<typeof GenerateInput>): string {
  const lessons = input.lessons ?? 6;
  const ask = `Draft a ${input.level ?? 'beginner'} course with ${lessons} lessons${input.language ? ` in ${input.language}` : ''}${input.quizzes === false ? ', without quizzes' : ', with a short quiz for each module'}.`;
  return `${ask}\n\nWhat the course is about:\n${input.description}\n\n${GENERATE_RULES}`;
}

const STRING = { type: 'string' } as const;
const OUTLINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'modules'],
  properties: {
    name: STRING,
    description: STRING,
    modules: {
      type: 'array',
      minItems: 1,
      maxItems: 30,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'lessons', 'quiz'],
        properties: {
          name: STRING,
          lessons: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['name', 'body'], properties: { name: STRING, body: STRING } } },
          quiz: {
            type: 'object',
            additionalProperties: false,
            required: ['questions'],
            properties: {
              questions: {
                type: 'array',
                maxItems: 20,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['text', 'choices', 'answer'],
                  properties: { text: STRING, choices: { type: 'array', minItems: 3, maxItems: 4, items: STRING }, answer: { type: 'integer', minimum: 0, maximum: 3 } },
                },
              },
            },
          },
        },
      },
    },
  },
};

function draftedOutline(text: string): NewCourse | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const Drafted = z.object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(10_000).default(''),
    modules: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(200),
          lessons: z.array(z.object({ name: z.string().trim().min(1).max(200), body: z.string().max(200_000).default('') })).max(50).default([]),
          quiz: z
            .object({ questions: z.array(z.object({ text: z.string().trim().min(1).max(2000), choices: z.array(z.string().trim().min(1).max(500)).min(2).max(10), answer: z.number().int().min(0).max(9) })).max(20) })
            .nullable()
            .optional(),
        }),
      )
      .min(1)
      .max(30),
  });
  const parsed = Drafted.safeParse(raw);
  if (!parsed.success) return null;
  return {
    name: parsed.data.name,
    description: parsed.data.description,
    modules: parsed.data.modules.map((m, i) => {
      const questions = (m.quiz?.questions ?? []).filter((q) => q.answer < q.choices.length).map((q, k) => ({ id: `q${k + 1}`, text: q.text, choices: q.choices, answer: q.answer }));
      const lessons: z.output<typeof LessonInput>[] = m.lessons.map((l) => ({ name: l.name, kind: 'text' as const, body: l.body }));
      if (questions.length) lessons.push({ name: `${m.name}: quiz`, kind: 'quiz' as const, quiz: { questions, passPercent: 80, retakes: 2 } });
      return { name: m.name || `Module ${i + 1}`, lessons };
    }),
  };
}

export function courseTools(): AnyTool[] {
  const create = recordTool({
    name: 'memberships.courses.create',
    title: 'Create a course',
    description:
      "Creates a course as a private draft, with its modules and lessons in one go (a lesson holds video, audio, text, files, a builder page, a quiz or an assignment). It stays a draft until published: no Member or visitor can open it. Members see it once it is published and in a published Offer they hold.",
    input: z.object({
      name: z.string().max(200),
      description: z.string().max(10_000).optional(),
      comments: z.boolean().optional(),
      autoAdvance: z.boolean().optional(),
      modules: z.array(ModuleInput).max(100).optional(),
    }),
    output: CourseOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: CONFIG_COPY,
    examples: [{ name: 'Yoga basics', modules: [{ name: 'Start here', lessons: [{ name: 'Welcome', kind: 'text', body: 'Hello' }] }] }, { name: 'Pilates' }],
    handler: async (input, context) => courseOut(await makeCourse(context, input)),
  });

  const generate = recordTool({
    name: 'memberships.courses.generate',
    title: 'Draft a course with AI',
    description:
      "Drafts a course from a description with AI: a private draft with its modules and lessons, lesson text, quiz questions and a description, to edit before publishing; it is never published by itself. Paid from the Wallet as AI (drafting), held before the model runs and charged what it used; refused when the Wallet cannot cover it, and a failed generation saves nothing. Undo puts the draft in the trash; the charge stays, since the generation ran.",
    input: GenerateInput,
    output: CourseOut,
    tables: ['membership_objects', 'ai_calls', 'ai_cache'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    spends: { estimate: atAccountPrice([['ai', 1]], GENERATE_ESTIMATE) },
    copy: CONFIG_COPY,
    includes: ['ai.text.draft'],
    examples: [{ description: 'A beginner yoga course for office workers', lessons: 6 }],
    handler: async (input, context) => {
      const answer = await context.tools.call('ai.text.draft', { action: 'draft', brief: generateBrief(input), responseSchema: OUTLINE_SCHEMA });
      if (!answer.ok) throw new ToolError(answer.error);
      const suggestion = (answer.data as { suggestion?: unknown }).suggestion;
      const text = typeof suggestion === 'string' ? suggestion.trim() : '';
      if (text === '') throw new ToolError({ code: 'internal', message: 'AI could not draft a course just now. Nothing was saved; please try again in a moment.' });
      const outline = draftedOutline(text) ?? {
        name: input.description.trim().split('\n')[0]?.slice(0, 120) || 'New course',
        description: '',
        modules: [{ name: 'Lessons', lessons: [{ name: 'Lesson 1', kind: 'text' as const, body: text }] }],
      };
      return courseOut(await makeCourse(context, outline));
    },
  });

  const generatePreview = recordTool({
    name: 'memberships.courses.generate.preview',
    title: 'Preview drafting a course with AI',
    description:
      "What memberships.courses.generate would draft for this ask, before anything is generated or charged: the course asked for (its subject, level, number of lessons, language and quizzes) and the most it is likely to cost from the Wallet. The assistant shows it on a card with Create, Edit and Not now.",
    input: GenerateInput,
    output: z.object({
      outline: z.string(),
      lessons: z.number().int(),
      level: z.enum(['beginner', 'intermediate', 'advanced']),
      language: z.string().nullable(),
      quizzes: z.boolean(),
      cost: z.object({ amountMicros: z.number().int(), currency: z.string(), description: z.string() }),
      charged: z.literal(false),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{ description: 'A beginner breathing course', lessons: 5 }],
    handler: (input) => {
      const lessons = input.lessons ?? 6;
      const level = input.level ?? 'beginner';
      const quizzes = input.quizzes !== false;
      const outline = `A private draft ${level} course of ${lessons} text lesson${lessons === 1 ? '' : 's'}${input.language ? ` in ${input.language}` : ''}${quizzes ? ', with a short quiz for each module' : ''}, on: ${input.description.trim()}`;
      return Promise.resolve({ outline, lessons, level, language: input.language ?? null, quizzes, cost: { ...GENERATE_ESTIMATE }, charged: false as const });
    },
  });

  const update = recordTool({
    name: 'memberships.courses.update',
    title: 'Change a course',
    description:
      "Changes a course's name, description, comments and next-lesson setting, and its outline through operations applied in order: add, rename, move or delete a module; add, change, move (to another module too), duplicate or delete a lesson. A deleted lesson or module goes to the trash and its Members' progress stays. Changes to a published course reach Members at once.",
    input: z.object({
      id: Id,
      name: z.string().max(200).optional(),
      description: z.string().max(10_000).optional(),
      comments: z.boolean().optional(),
      autoAdvance: z.boolean().optional(),
      certificateTemplateId: Id.nullable().optional(),
      operations: z.array(Op).max(200).optional(),
    }),
    output: CourseOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Yoga for everyone' }, { id: EXAMPLE_ID, comments: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      let course = await courseRow(db, place, input.id, { lock: true });
      const was = courseData(course);
      if (input.certificateTemplateId) await getObject(db, place, 'certificate-template', input.certificateTemplateId);
      const data: CourseData = {
        ...was,
        description: input.description ?? was.description,
        comments: input.comments ?? was.comments,
        autoAdvance: input.autoAdvance ?? was.autoAdvance,
        certificateTemplateId: input.certificateTemplateId === undefined ? was.certificateTemplateId : input.certificateTemplateId,
      };
      const patch: ObjectPatch<Partial<CourseData>> = { data };
      if (input.name !== undefined) patch.name = nameOf(input.name);
      let changed = false;
      if (!patchHolds(course, patch)) {
        const after = await updateObject(db, place, course, at, patch);
        logObject(context, course, after);
        course = after;
        changed = true;
      }
      for (const [i, op] of (input.operations ?? []).entries()) {
        const path = `operations.${i}`;
        switch (op.op) {
          case 'add-module': {
            const siblings = await listObjects(db, place, 'module', { parentIds: [course.id] });
            const made = await insertObject<ModuleData>(db, place, at, { kind: 'module', parentId: course.id, position: siblings.length, status: 'live', name: nameOf(op.name, `${path}.name`), data: { ...DEFAULT_MODULE, release: op.release ?? DEFAULT_MODULE.release } });
            logObject(context, null, made);
            if (op.position !== undefined && op.position < siblings.length) await reorder(context, db, place, [...siblings, made], made, op.position);
            break;
          }
          case 'update-module': {
            const before = await moduleOfCourse(db, place, course.id, op.id, true);
            const mp: ObjectPatch<Partial<ModuleData>> = {};
            if (op.name !== undefined) mp.name = nameOf(op.name, `${path}.name`);
            if (op.release !== undefined) {
              const problem = checkWaitsOnEarlier(await outlineOf(db, place, course), before.id, op.release);
              if (problem !== null) throw invalid(`${path}.release`, problem);
              mp.data = { ...moduleData(before), release: op.release };
            }
            if (!patchHolds(before, mp)) {
              const after = await updateObject(db, place, before, at, mp);
              logObject(context, before, after);
              changed = true;
            }
            if (op.position !== undefined && op.position !== before.position) {
              await reorder(context, db, place, await listObjects(db, place, 'module', { parentIds: [course.id] }), await moduleOfCourse(db, place, course.id, op.id), op.position);
              changed = true;
            }
            continue;
          }
          case 'delete-module': {
            const before = await moduleOfCourse(db, place, course.id, op.id, true);
            for (const l of await listObjects(db, place, 'lesson', { parentIds: [before.id] })) {
              const gone = await updateObject(db, place, l, at, { deletedAt: new Date(at) });
              logObject(context, l, gone);
            }
            const after = await updateObject(db, place, before, at, { deletedAt: new Date(at) });
            logObject(context, before, after);
            break;
          }
          case 'add-lesson': {
            const module = await moduleOfCourse(db, place, course.id, op.moduleId, true);
            await checkLessonRefs(context, db, place, op, path);
            const siblings = await listObjects(db, place, 'lesson', { parentIds: [module.id] });
            const made = await insertObject<LessonData>(db, place, at, { kind: 'lesson', parentId: module.id, position: siblings.length, status: 'live', name: nameOf(op.name, `${path}.name`), data: lessonFrom(op) });
            logObject(context, null, made);
            if (op.release) {
              const problem = checkWaitsOnEarlier(await outlineOf(db, place, course), made.id, op.release);
              if (problem !== null) throw invalid(`${path}.release`, problem);
            }
            if (op.position !== undefined && op.position < siblings.length) await reorder(context, db, place, [...siblings, made], made, op.position);
            break;
          }
          case 'update-lesson': {
            const before = await lessonOfCourse(db, place, course.id, op.id, true);
            await checkLessonRefs(context, db, place, op, path);
            if (op.release) {
              const problem = checkWaitsOnEarlier(await outlineOf(db, place, course), before.id, op.release);
              if (problem !== null) throw invalid(`${path}.release`, problem);
            }
            const lp: ObjectPatch<Partial<LessonData>> = { data: lessonFrom(op, lessonData(before)) };
            if (op.name !== undefined) lp.name = nameOf(op.name, `${path}.name`);
            if (patchHolds(before, lp)) continue;
            const after = await updateObject(db, place, before, at, lp);
            logObject(context, before, after);
            break;
          }
          case 'move-lesson': {
            const before = await lessonOfCourse(db, place, course.id, op.id, true);
            const target = op.moduleId === undefined ? before.parent_id ?? '' : (await moduleOfCourse(db, place, course.id, op.moduleId, true)).id;
            let moved: ObjectRow<unknown> = before;
            if (target !== before.parent_id) {
              const after = await updateObject(db, place, before, at, { parentId: target, position: op.position });
              logObject(context, before, after);
              moved = after;
              changed = true;
            }
            const siblings = await listObjects(db, place, 'lesson', { parentIds: [target] });
            const result = await reorder(context, db, place, siblings, moved, op.position);
            if (result !== moved || target !== before.parent_id) changed = true;
            continue;
          }
          case 'duplicate-lesson': {
            const source = await lessonOfCourse(db, place, course.id, op.id);
            const siblings = await listObjects(db, place, 'lesson', { parentIds: [source.parent_id ?? ''] });
            const made = await insertObject<LessonData>(db, place, at, { kind: 'lesson', parentId: source.parent_id, position: siblings.length, status: 'live', name: `${source.name} (copy)`, data: lessonData(source) });
            logObject(context, null, made);
            await reorder(context, db, place, [...siblings, made], made, source.position + 1);
            break;
          }
          case 'delete-lesson': {
            const before = await lessonOfCourse(db, place, course.id, op.id, true);
            const after = await updateObject(db, place, before, at, { deletedAt: new Date(at) });
            logObject(context, before, after);
            break;
          }
        }
        changed = true;
      }
      const outline = await outlineOf(db, place, course);
      return changed ? courseOut(outline) : kept(context, courseOut(outline));
    },
  });

  const publish = recordTool({
    name: 'memberships.courses.publish',
    title: 'Publish a course',
    description: "Publishes a draft course, so Members holding a published Offer that includes it see it at once, or takes it back to draft (published: false). A course with no lessons cannot be published.",
    input: z.object({ id: Id, published: z.boolean().optional() }),
    output: CourseOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, published: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await courseRow(db, place, input.id, { lock: true });
      const status = input.published === false ? 'draft' : 'published';
      const outline = await outlineOf(db, place, before);
      if (before.status === status) return kept(context, courseOut(outline));
      if (status === 'published' && outline.lessons.length === 0) throw invalid('id', `"${before.name}" is empty: add a lesson before publishing it. It stays a draft.`);
      const after = await updateObject(db, place, before, context.now(), { status });
      logObject(context, before, after);
      return courseOut({ ...outline, course: after });
    },
  });

  const remove = recordTool({
    name: 'memberships.courses.delete',
    title: 'Delete a course, module or lesson',
    description: "Sends a course (with its modules and lessons), a module (with its lessons) or a lesson to the trash, by its id. Members' progress stays, so undo brings it back in its place with their completions intact.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, kind: z.enum(['course', 'module', 'lesson']), deletedAt: Instant }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'delete' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      const row = await one<{ kind: string }>(db, "SELECT kind FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind IN ('course', 'module', 'lesson') AND deleted_at IS NULL", [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!row) throw notFound();
      const kind = row.kind as 'course' | 'module' | 'lesson';
      const target = await getObject(db, place, kind, input.id, { lock: true });
      const trash = async (o: ObjectRow<unknown>) => {
        const after = await updateObject(db, place, o, at, { deletedAt: new Date(at) });
        logObject(context, o, after);
      };
      const modules = kind === 'course' ? await listObjects(db, place, 'module', { parentIds: [target.id] }) : kind === 'module' ? [target] : [];
      if (modules.length) for (const l of await listObjects(db, place, 'lesson', { parentIds: modules.map((m) => m.id) })) await trash(l);
      if (kind === 'course') for (const m of modules) await trash(m);
      await trash(target);
      return { id: target.id, kind, deletedAt: new Date(at).toISOString() };
    },
  });

  const get = recordTool({
    name: 'memberships.courses.get',
    title: 'Read a course',
    description: 'A course with its modules and lessons, their content and release rules, as staff build it.',
    input: z.object({ id: Id }),
    output: CourseOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return courseOut(await outlineOf(db, place, await courseRow(db, place, input.id)));
    },
  });

  const list = recordTool({
    name: 'memberships.courses.list',
    title: 'List courses',
    description: "The Sub-account's courses, drafts and published, with their outlines.",
    input: z.object({ status: z.enum(['draft', 'published']).optional() }),
    output: z.object({ courses: z.array(CourseOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const courses = await listObjects<Partial<CourseData>>(db, place, 'course', input.status === undefined ? {} : { status: input.status });
      return { courses: await Promise.all(courses.map(async (c) => courseOut(await outlineOf(db, place, c)))) };
    },
  });

  const schedule = recordTool({
    name: 'memberships.courses.schedule.update',
    title: 'Set when a module or lesson opens',
    description:
      "Sets when a module or lesson opens for each Member: at once, on a date, a number of days after the Member's current access to the course began, once the previous lesson is complete, or once an earlier lesson is complete, its quiz passed or its assignment approved. A lesson can wait only for an earlier one.",
    input: z.object({ id: Id, release: Release }),
    output: z.object({ id: Id, kind: z.enum(['module', 'lesson']), release: ReleaseOut }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, release: { kind: 'days', days: 7 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<{ kind: string }>(db, "SELECT kind FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind IN ('module', 'lesson') AND deleted_at IS NULL", [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!row) throw notFound();
      const kind = row.kind as 'module' | 'lesson';
      const before = await getObject<Partial<ModuleData & LessonData>>(db, place, kind, input.id, { lock: true });
      const courseId = kind === 'module' ? before.parent_id : (await getObject(db, place, 'module', before.parent_id ?? '')).parent_id;
      const course = await courseRow(db, place, courseId ?? '');
      const problem = checkWaitsOnEarlier(await outlineOf(db, place, course), before.id, input.release);
      if (problem !== null) throw invalid('release', problem);
      const current: ReleaseRule = kind === 'module' ? moduleData(before).release : lessonData(before).release;
      if (sameValue(current, input.release)) return kept(context, { id: before.id, kind, release: current });
      const after = await updateObject(db, place, before, context.now(), { data: { ...before.data, release: input.release } });
      logObject(context, before, after);
      return { id: after.id, kind, release: input.release };
    },
  });

  const unlock = recordTool({
    name: 'memberships.lessons.unlock',
    title: 'Open a lesson early for one Member',
    description: "Opens a locked lesson, or every lesson of a module, early for one Member, whatever its schedule; other Members' schedules are unchanged. Undo locks it again.",
    input: z.object({ id: Id, contactId: Id }),
    output: z.object({ contactId: Id, lessonIds: z.array(Id) }),
    tables: ['membership_progress'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await requireContacts(context, db, place, [input.contactId]);
      await liveMember(db, place, input.contactId);
      const row = await one<{ kind: string }>(db, "SELECT kind FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind IN ('module', 'lesson') AND deleted_at IS NULL", [
        place.subAccountId,
        place.accountId,
        input.id,
      ]);
      if (!row) throw notFound();
      const lessons = row.kind === 'lesson' ? [await getObject(db, place, 'lesson', input.id)] : await listObjects(db, place, 'lesson', { parentIds: [input.id] });
      const moduleId = row.kind === 'module' ? input.id : (lessons[0]?.parent_id ?? '');
      const courseId = (await getObject(db, place, 'module', moduleId)).parent_id ?? '';
      const opened: string[] = [];
      for (const lesson of lessons) {
        const before = await lockProgress(db, place, input.contactId, lesson.id);
        if (before?.unlocked_early_at) continue;
        const after = await putProgress(db, place, input.contactId, lesson.id, courseId, context.now(), {
          startedAt: before?.started_at ?? null,
          completedAt: before?.completed_at ?? null,
          positionSeconds: before?.position_seconds ?? 0,
          unlockedEarlyAt: new Date(context.now()),
        });
        logProgress(context, before, after);
        opened.push(lesson.id);
      }
      if (opened.length === 0) return kept(context, { contactId: input.contactId, lessonIds: [] });
      return { contactId: input.contactId, lessonIds: opened };
    },
  });

  return [create, update, generate, generatePreview, publish, remove, get, list, schedule, unlock];
}
