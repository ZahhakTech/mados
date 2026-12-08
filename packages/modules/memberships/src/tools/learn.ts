// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, PRINCIPALS, dbOf, forbidden, holdRecords, kept, lockKey, notFound, one, placeOf, recordTool, standardValues, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { heldMemberHere, memberHere, openedFor, opens } from '../access.ts';
import { LESSON_KINDS, courseData, lessonData, lessonStates, outlineOf, plainQuestion, progressOf, type CourseData, type LessonData, type Outline } from '../courses.ts';
import { isMember, liveMember, memberName, memberRow } from '../members.ts';
import { PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { ENTITLEMENT_GRANTED } from './entitlements.ts';
import { award, awardByRule } from '../points.ts';
import { issueCertificate, type TemplateData } from './certificates.ts';
import { logProgress, putProgress, startLesson, takeProgress, type LessonPlace } from '../progress.ts';
import { MEMBERSHIPS, MEMBER_DATA, findObject, getObject, iso, listObjects, type ObjectRow } from '../store.ts';
import { Id, Instant, MEMBER, requireContacts } from './common.ts';
import { businessName, memberPart } from './portal.ts';
import { LatestAttempt, latestAttempt } from './assessments.ts';
import { PAGE_LINK, publishedPageLink, type PageData } from '../pages.ts';

export const COURSE_COMPLETED = 'memberships.course.completed';
export const LESSON_COMPLETED = 'memberships.lesson.completed';
export const MODULE_COMPLETED = 'memberships.module.completed';
const COURSE_COMPLETION = 'memberships.course-completion';

const LessonProgress = z.object({
  id: Id,
  moduleId: Id,
  name: z.string(),
  kind: z.enum(LESSON_KINDS),
  open: z.boolean(),
  opensAt: Instant.nullable(),
  waitingFor: z.string().nullable(),
  completedAt: Instant.nullable(),
});

const CourseProgress = z.object({
  id: Id,
  name: z.string(),
  lessons: z.number().int(),
  completed: z.number().int(),
  completedAt: Instant.nullable(),
  modules: z.array(z.object({ id: Id, name: z.string(), lessons: z.array(LessonProgress) })),
});

async function courseOfLesson(db: ClientBase, place: Place, lesson: ObjectRow<Partial<LessonData>>): Promise<ObjectRow<Partial<CourseData>> | null> {
  const module = await findObject(db, place, 'module', lesson.parent_id ?? '');
  if (!module) return null;
  return findObject<Partial<CourseData>>(db, place, 'course', module.parent_id ?? '');
}

const LESSONS_OPENING = 'memberships.lessons.opening';
const LESSONS_TELL_TOOL = 'memberships.lessons.tell';
const LESSONS_PURPOSE = 'informational:portal-lessons';

async function planNextOpening(context: ToolContext, db: ClientBase, place: Place, contactId: string, courseId: string): Promise<void> {
  const reached = await courseForMember(context, db, place, contactId, courseId).catch(() => null);
  if (reached === null) return;
  const now = context.now();
  const next = [...reached.states.values()].reduce((soonest, s) => (!s.open && s.opensAt !== null && s.opensAt.getTime() > now ? Math.min(soonest, s.opensAt.getTime()) : soonest), Infinity);
  if (!Number.isFinite(next)) return;
  await scheduleEvent(db, {
    key: `${LESSONS_OPENING}:${contactId}:${courseId}`,
    type: LESSONS_OPENING,
    recordKind: 'contact',
    recordId: contactId,
    data: { courseId, plannedAt: new Date(now).toISOString() },
    at: new Date(next),
    now,
    tool: LESSONS_TELL_TOOL,
  });
}

export async function courseForMember(context: ToolContext, db: ClientBase, place: Place, contactId: string, courseId: string) {
  const at = context.now();
  const course = await findObject<Partial<CourseData>>(db, place, 'course', courseId);
  if (!course || course.status !== 'published') throw notFound();
  const opened = await openedFor(db, place, contactId, at);
  if (!opens(opened, 'course', course.id)) throw notFound();
  const outline = await outlineOf(db, place, course);
  const progress = await progressOf(db, place, contactId, [course.id]);
  const states = lessonStates(outline, progress, at, opened.since.get(course.id) ?? null);
  return { course, outline, progress, states };
}

export async function openLesson(context: ToolContext, db: ClientBase, place: Place, contactId: string, lessonId: string) {
  const lesson = await findObject<Partial<LessonData>>(db, place, 'lesson', lessonId);
  if (!lesson) throw notFound();
  const course = await courseOfLesson(db, place, lesson);
  if (!course) throw notFound();
  const reached = await courseForMember(context, db, place, contactId, course.id);
  const state = reached.states.get(lesson.id);
  if (!state?.open) throw forbidden(`"${lesson.name}" is locked: it ${state?.waitingFor ?? 'is not open yet'}.`);
  return { lesson, ...reached };
}

async function courseCompletedAt(db: ClientBase, place: Place, contactId: string, courseId: string): Promise<Date | null> {
  const row = await one<{ completed_at: Date }>(db, 'SELECT completed_at FROM membership_completions WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND course_id = $4', [
    place.subAccountId,
    place.accountId,
    contactId,
    courseId,
  ]);
  return row?.completed_at ?? null;
}

function progressOut(outline: Outline, states: ReturnType<typeof lessonStates>, completed: Map<string, Date>, completedAt: Date | null) {
  return {
    id: outline.course.id,
    name: outline.course.name,
    lessons: outline.lessons.length,
    completed: outline.lessons.filter((l) => completed.has(l.id)).length,
    completedAt: iso(completedAt),
    modules: outline.modules.map((m) => ({
      id: m.id,
      name: m.name,
      lessons: outline.lessons
        .filter((l) => l.parent_id === m.id)
        .map((l) => {
          const s = states.get(l.id);
          return {
            id: l.id,
            moduleId: m.id,
            name: l.name,
            kind: lessonData(l).kind,
            open: s?.open ?? false,
            opensAt: iso(s?.opensAt ?? null),
            waitingFor: s?.waitingFor ?? null,
            completedAt: iso(completed.get(l.id) ?? null),
          };
        }),
    })),
  };
}

export const lessonPlace = (lesson: ObjectRow<Partial<LessonData>>, outline: Outline): LessonPlace => ({ lessonId: lesson.id, moduleId: lesson.parent_id ?? '', courseId: outline.course.id });

export async function completeLesson(context: ToolContext, db: ClientBase, place: Place, contactId: string, lesson: ObjectRow<Partial<LessonData>>, outline: Outline) {
  const at = context.now();
  const taken = await takeProgress(context, db, place, contactId, lessonPlace(lesson, outline));
  const { before } = taken;
  if (before?.completed_at) return { changed: false, courseCompleted: false };
  const after = await putProgress(db, place, contactId, lesson.id, outline.course.id, at, {
    startedAt: taken.startedAt,
    completedAt: new Date(at),
    positionSeconds: before?.position_seconds ?? 0,
    unlockedEarlyAt: before?.unlocked_early_at ?? null,
  });
  logProgress(context, before, after);
  taken.raiseStarted();
  context.activity.event({ type: LESSON_COMPLETED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, courseId: outline.course.id, lessonId: lesson.id } });
  await award(context, db, place, contactId, 'lesson-completed', lesson.id);
  await lockKey(db, COURSE_COMPLETION, place.subAccountId, contactId, outline.course.id);
  const progress = await progressOf(db, place, contactId, [outline.course.id]);
  const moduleId = lesson.parent_id;
  const inModule = outline.lessons.filter((l) => l.parent_id === moduleId);
  if (moduleId !== null && inModule.length > 0 && inModule.every((l) => progress.completed.has(l.id))) {
    context.activity.event({ type: MODULE_COMPLETED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, courseId: outline.course.id, moduleId } });
  }
  const all = outline.lessons.every((l) => progress.completed.has(l.id));
  let courseCompleted = false;
  if (all) {
    const made = await one<{ course_id: string }>(
      db,
      `INSERT INTO membership_completions (sub_account_id, account_id, contact_id, course_id, completed_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING RETURNING course_id`,
      [place.subAccountId, place.accountId, contactId, outline.course.id, new Date(at)],
    );
    if (made) {
      courseCompleted = true;
      context.activity.event({ type: COURSE_COMPLETED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, courseId: outline.course.id } });
      await awardByRule(context, db, place, contactId, { on: 'course-completed', courseId: outline.course.id });
      const templateId = courseData(outline.course).certificateTemplateId;
      const template = templateId === null ? null : await findObject<Partial<TemplateData>>(db, place, 'certificate-template', templateId);
      if (template) await issueCertificate(context, db, place, template, contactId, 'course', outline.course.id).catch((error: unknown) => {
        if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
      });
    }
  }
  return { changed: true, courseCompleted };
}

export function learnTools(): AnyTool[] {
  const update = recordTool({
    name: 'memberships.progress.update',
    title: 'Mark a lesson complete',
    description:
      "A Member marks a lesson complete (or not), saves where they stopped in its video, or has it completed when the video ends. Only a lesson their entitlements and the course's schedule open; a lesson never started is started by it (as memberships.lessons.start does), and a course's last lesson completes the course, which raises its one event. Answers the next open lesson when the course moves on by itself.",
    input: z.object({ lessonId: Id, completed: z.boolean().optional(), positionSeconds: z.number().int().min(0).max(1_000_000).optional(), videoEnded: z.boolean().optional() }),
    output: z.object({ lessonId: Id, completed: z.boolean(), courseCompleted: z.boolean(), progress: z.object({ completed: z.number().int(), lessons: z.number().int() }), nextLessonId: Id.nullable() }),
    tables: ['membership_progress', 'membership_completions', 'membership_certificates'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    includes: ['contacts.get'],
    copy: MEMBER_DATA,
    examples: [{ lessonId: EXAMPLE_ID, completed: true }, { lessonId: EXAMPLE_ID, videoEnded: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'courses');
      const contactId = await heldMemberHere(context, db, place);
      const { lesson, outline } = await openLesson(context, db, place, contactId, input.lessonId);
      const complete = input.videoEnded === true || input.completed === true;
      let changed = false;
      let courseCompleted = false;
      if (complete) {
        const done = await completeLesson(context, db, place, contactId, lesson, outline);
        changed = done.changed;
        courseCompleted = done.courseCompleted;
      } else {
        const taken = await takeProgress(context, db, place, contactId, lessonPlace(lesson, outline));
        const { before } = taken;
        const position = input.positionSeconds ?? before?.position_seconds ?? 0;
        const completedAt = input.completed === false ? null : (before?.completed_at ?? null);
        const same = before !== null && before.position_seconds === position && (before.completed_at === null) === (completedAt === null);
        if (taken.starts || (!same && (before !== null || position !== 0 || completedAt !== null))) {
          const after = await putProgress(db, place, contactId, lesson.id, outline.course.id, context.now(), {
            startedAt: taken.startedAt,
            completedAt,
            positionSeconds: position,
            unlockedEarlyAt: before?.unlocked_early_at ?? null,
          });
          logProgress(context, before, after);
          taken.raiseStarted();
          changed = true;
        }
      }
      const progress = await progressOf(db, place, contactId, [outline.course.id]);
      const opened = await openedFor(db, place, contactId, context.now());
      const states = lessonStates(outline, progress, context.now(), opened.since.get(outline.course.id) ?? null);
      const index = outline.lessons.findIndex((l) => l.id === lesson.id);
      const next = courseData(outline.course).autoAdvance ? outline.lessons.slice(index + 1).find((l) => states.get(l.id)?.open === true) : undefined;
      const out = {
        lessonId: lesson.id,
        completed: progress.completed.has(lesson.id),
        courseCompleted,
        progress: { completed: outline.lessons.filter((l) => progress.completed.has(l.id)).length, lessons: outline.lessons.length },
        nextLessonId: next?.id ?? null,
      };
      return changed ? out : kept(context, out);
    },
  });

  const get = recordTool({
    name: 'memberships.progress.get',
    title: 'Read course progress',
    description:
      "Course progress: a Member's own for a course they hold (each lesson open or locked, with when it opens, and completed or not), or, for staff, one Member's progress on every course they hold or one course (contactId), as it shows on their Contact.",
    input: z.object({ courseId: Id.optional(), contactId: Id.optional() }),
    output: z.object({ contactId: Id, courses: z.array(CourseProgress) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ courseId: EXAMPLE_ID }, { contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      let contactId: string;
      if (context.tenant.principal.kind === 'member') {
        await memberPart(db, place, 'courses');
        contactId = await memberHere(context, db, place);
        if (input.contactId !== undefined && input.contactId !== contactId) throw notFound();
      } else {
        if (input.contactId === undefined) throw notFound();
        await requireContacts(context, db, place, [input.contactId]);
        await liveMember(db, place, input.contactId);
        contactId = input.contactId;
      }
      const opened = await openedFor(db, place, contactId, at);
      const member = context.tenant.principal.kind === 'member';
      let courses: ObjectRow<Partial<CourseData>>[];
      if (input.courseId !== undefined) {
        const course = await findObject<Partial<CourseData>>(db, place, 'course', input.courseId);
        if (!course || (member && (course.status !== 'published' || !opens(opened, 'course', course.id)))) throw notFound();
        courses = [course];
      } else {
        const all = await listObjects<Partial<CourseData>>(db, place, 'course');
        const withProgress = new Set((await progressOf(db, place, contactId, all.map((c) => c.id))).completed.keys());
        courses = all.filter((c) => (member ? c.status === 'published' && opens(opened, 'course', c.id) : opens(opened, 'course', c.id) || withProgress.size > 0));
      }
      const out = [];
      for (const course of courses) {
        const outline = await outlineOf(db, place, course);
        const progress = await progressOf(db, place, contactId, [course.id]);
        if (!member && input.courseId === undefined && !opens(opened, 'course', course.id) && !outline.lessons.some((l) => progress.completed.has(l.id))) continue;
        const states = lessonStates(outline, progress, at, opened.since.get(course.id) ?? null);
        out.push(progressOut(outline, states, progress.completed, await courseCompletedAt(db, place, contactId, course.id)));
      }
      return { contactId, courses: out };
    },
  });

  const lesson = recordTool({
    name: 'memberships.lessons.get',
    title: 'Open a lesson',
    description:
      "A lesson as a Member opens it: its text, files and page (each with a short-lived link), video and quiz questions (never the answers), with their own latest attempt and its review, only while their entitlement and the course's schedule open it. A locked lesson is refused, saying when it opens; its content and media links are never given out.",
    input: z.object({ id: Id }),
    output: z.object({
      id: Id,
      courseId: Id,
      name: z.string(),
      kind: z.enum(LESSON_KINDS),
      body: z.string(),
      videoId: Id.nullable(),
      fileIds: z.array(Id),
      pageId: Id.nullable(),
      quiz: z.object({ questions: z.array(z.object({ id: z.string(), text: z.string(), choices: z.array(z.string()), multiple: z.boolean() })), passPercent: z.number().int(), retakes: z.number().int() }).nullable(),
      assignment: z.object({ instructions: z.string() }).nullable(),
      completedAt: Instant.nullable(),
      comments: z.boolean(),
      attempt: LatestAttempt.nullable(),
      page: z.object({ url: z.string(), expiresAt: Instant }).nullable(),
      files: z.array(z.object({ id: Id, name: z.string(), contentType: z.string(), url: z.string(), expiresAt: Instant })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: [PAGE_LINK, 'media.files.get'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'courses');
      const contactId = await memberHere(context, db, place);
      const { lesson: row, course, progress } = await openLesson(context, db, place, contactId, input.id);
      const d = lessonData(row);
      const pageRow = d.pageId === null ? null : await findObject<Partial<PageData>>(db, place, 'page', d.pageId);
      const page = pageRow?.status === 'published' ? await publishedPageLink(context, pageRow) : null;
      const files = [];
      for (const fileId of d.fileIds) {
        const file = await context.tools.call('media.files.get', { id: fileId });
        if (!file.ok) continue;
        const f = file.data as { id: string; name: string; contentType: string; deletedAt?: string | null; link: { url: string; expiresAt: string } };
        if (f.deletedAt) continue;
        files.push({ id: f.id, name: f.name, contentType: f.contentType, url: f.link.url, expiresAt: f.link.expiresAt });
      }
      return {
        id: row.id,
        courseId: course.id,
        name: row.name,
        kind: d.kind,
        body: d.body,
        videoId: d.videoId,
        fileIds: d.fileIds,
        pageId: d.pageId,
        quiz:
          d.quiz === null
            ? null
            : {
                questions: d.quiz.questions.map(plainQuestion).map((q) => ({ id: q.id, text: q.text, choices: q.choices, multiple: q.multiple })),
                passPercent: d.quiz.passPercent,
                retakes: d.quiz.retakes,
              },
        assignment: d.assignment,
        completedAt: iso(progress.completed.get(row.id) ?? null),
        comments: courseData(course).comments,
        attempt: d.kind === 'quiz' || d.kind === 'assignment' || d.quiz !== null || d.assignment !== null ? await latestAttempt(db, place, contactId, row.id) : null,
        page,
        files,
      };
    },
  });

  const start = recordTool({
    name: 'memberships.lessons.start',
    title: 'Start a lesson',
    description:
      "A Member starts a lesson as they open it (the portal calls it when the lesson's page opens): its first start is kept on their progress and raises memberships.lesson.started, with memberships.module.started and memberships.course.started when it is the first lesson they start in its module or course, each once. Only a lesson their entitlements and the course's schedule open. A lesson started already (or completed) is kept as it is; a start is never taken back.",
    input: z.object({ lessonId: Id }),
    output: z.object({ lessonId: Id, courseId: Id, startedAt: Instant.nullable() }),
    tables: ['membership_progress'],
    actionClass: 'irreversible',
    undo: { none: 'A lesson started stays started, as a completed course stays completed.' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ lessonId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'courses');
      const contactId = await heldMemberHere(context, db, place);
      const { lesson, outline } = await openLesson(context, db, place, contactId, input.lessonId);
      const { started, row } = await startLesson(context, db, place, contactId, lessonPlace(lesson, outline));
      const out = { lessonId: lesson.id, courseId: outline.course.id, startedAt: iso(row?.started_at ?? null) };
      return started ? out : kept(context, out);
    },
  });

  const plan = recordTool({
    name: 'memberships.lessons.plan',
    title: "Plan the emails for a Member's lessons that open later",
    description:
      "The platform's own job: once a Member is granted an Offer, plans for each course it opens the next moment a lesson opens for them on a date or some days after their access began, when memberships.lessons.tell emails them.",
    input: EventJobInput,
    output: z.object({ courses: z.number().int() }),
    tables: ['engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A plan is replaced by the next; nothing to put back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [ENTITLEMENT_GRANTED],
    examples: [{ eventId: EXAMPLE_ID, type: ENTITLEMENT_GRANTED, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.recordKind !== 'contact' || input.recordId === null || !isMember(await memberRow(db, place, input.recordId))) return kept(context, { courses: 0 });
      const courses = [...((await openedFor(db, place, input.recordId, context.now())).items.get('course') ?? [])];
      for (const courseId of courses) await planNextOpening(context, db, place, input.recordId, courseId);
      return kept(context, { courses: courses.length });
    },
  });

  const tell = recordTool({
    name: LESSONS_TELL_TOOL,
    title: 'Tell a Member lessons opened',
    description:
      "The platform's own job, when lessons of a course open for a Member on a date or some days after their access began: emails them which lessons are open now, with a link to their portal, in its own informational category (portal lessons) they can turn off, then plans the next opening. A Member who lost the course or left the portal gets none.",
    input: DueEvent,
    output: z.object({ sent: z.boolean(), lessons: z.number().int(), skipped: z.string().nullable() }),
    tables: ['messages', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: LESSONS_OPENING, recordKind: 'contact', recordId: EXAMPLE_ID, data: { courseId: EXAMPLE_ID, plannedAt: '2026-11-09T09:00:00.000Z' }, activityId: null, occurredAt: '2026-11-16T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, lessons: 0, skipped });
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      const courseId = typeof input.data['courseId'] === 'string' ? input.data['courseId'] : null;
      const plannedAt = typeof input.data['plannedAt'] === 'string' ? Date.parse(input.data['plannedAt']) : Number.NaN;
      const contactId = input.recordId;
      if (input.recordKind !== 'contact' || contactId === null || courseId === null || Number.isNaN(plannedAt)) return nothing('The event names no Member and course.');
      await holdRecords(db, place, [contactId]);
      if (!isMember(await memberRow(db, place, contactId))) return nothing('They are no longer a Member.');
      const portal = await memberPart(db, place, 'courses').catch(() => null);
      if (portal === null) return nothing('The portal shows no courses.');
      const reached = await courseForMember(context, db, place, contactId, courseId).catch(() => null);
      if (reached === null) return nothing('They no longer hold the course.');
      const before = lessonStates(reached.outline, reached.progress, plannedAt, (await openedFor(db, place, contactId, context.now())).since.get(courseId) ?? null);
      const opened = reached.outline.lessons.filter((l) => reached.states.get(l.id)?.open === true && before.get(l.id)?.open !== true);
      await planNextOpening(context, db, place, contactId, courseId);
      if (opened.length === 0) return nothing('No lesson opened since.');
      const reach = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('They have no email.');
      const name = await businessName(context, portal);
      const first = (await memberName(db, place, contactId))?.split(' ')[0] ?? '';
      const base = ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '');
      const list = opened.map((l) => `- ${l.name}`).join('\n');
      const body = `${first ? `Hi ${first},\n\n` : ''}New in "${reached.course.name}" from ${name}, open for you now:\n\n${list}\n\nOpen your portal to start:\n\n${base}`;
      const subject = opened.length === 1 ? `New lesson: ${opened[0]?.name ?? ''}` : `${opened.length} new lessons in ${reached.course.name}`;
      const sent = await context.tools.call('conversations.send', { contactId, channel: 'email', subject, body, purpose: LESSONS_PURPOSE, system: {} }, { key: `lessons-opened-${input.eventId}` });
      if (!sent.ok) return { sent: false, lessons: opened.length, skipped: sent.error.message };
      return { sent: true, lessons: opened.length, skipped: null };
    },
  });

  return [update, get, lesson, start, plan, tell];
}

export { getObject };
