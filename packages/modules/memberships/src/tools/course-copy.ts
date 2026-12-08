// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { EXAMPLE_ID, dbOf, invalid, kept, placeOf, recordTool, type Place } from '@mados/record-core';
import { readClaims, signClaims, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Assignment, DEFAULT_COURSE, LESSON_KINDS, Quiz, Release, courseData, lessonData, moduleData, outlineOf, type CourseData, type LessonData, type ModuleData, type ReleaseRule } from '../courses.ts';
import { CONFIG_COPY, MEMBERSHIPS, findObject, getObject, insertObject, logObject, patchHolds, updateObject, type ObjectPatch, type ObjectRow } from '../store.ts';
import { sourceKey, streamPrefix, type VideoStore } from '../video/storage.ts';
import { insertVideo, logVideo, updateVideo, videoRow, type Caption } from '../video/videos.ts';
import { Id, actor, nameOf } from './common.ts';
import { CourseOut, courseOut, isMemberPage, lessonFrom } from './courses.ts';
import type { TemplateData } from './certificates.ts';

export interface CourseCopyDeps {
  store: VideoStore;
  key: Buffer;
}

const Ref = z.string().min(1).max(4_000);
const Key = z.string().min(1).max(100);

const LessonDefinition = z.object({
  key: Key.optional(),
  name: z.string().max(200),
  kind: z.enum(LESSON_KINDS).default('text'),
  body: z.string().max(200_000).default(''),
  release: Release.default({ kind: 'immediate' }),
  quiz: Quiz.nullable().default(null),
  assignment: Assignment.nullable().default(null),
  video: z.object({ ref: Ref, name: z.string().max(200) }).nullable().default(null),
  files: z.array(z.object({ ref: Ref, name: z.string().max(300) })).max(50).default([]),
  page: z.object({ ref: Ref }).nullable().default(null),
});
const CertificateDesign = z.object({
  styles: z.object({ tokens: z.record(z.string(), z.string()).default({}) }).default({ tokens: {} }),
  pages: z.array(z.object({ path: z.string().min(1).max(200), document: z.record(z.string(), z.unknown()) })).min(1).max(20),
});

const CertificateDefinition = z.object({
  name: z.string().max(200),
  title: z.string().max(200),
  body: z.string().max(20_000).default(''),
  fallbacks: z.record(z.string().max(100), z.string().max(500)).default({}),
  expiresDays: z.number().int().min(1).max(36500).nullable().default(null),
  reminderDays: z.number().int().min(1).max(365).nullable().default(null),
  design: CertificateDesign.nullable().default(null),
});
type Certificate = z.output<typeof CertificateDefinition>;

const ModuleDefinition = z.object({ key: Key.optional(), name: z.string().max(200), release: Release.default({ kind: 'immediate' }), lessons: z.array(LessonDefinition).max(200).default([]) });

export const CourseDefinition = z.object({
  name: z.string().max(200),
  description: z.string().max(10_000).default(''),
  comments: z.boolean().default(true),
  autoAdvance: z.boolean().default(true),
  modules: z.array(ModuleDefinition).max(100).default([]),
  certificate: CertificateDefinition.optional(),
});
type Definition = z.output<typeof CourseDefinition>;

const NotCopied = z.object({ lesson: z.string(), what: z.enum(['video', 'file', 'page', 'certificate-design']), name: z.string(), why: z.string() });
type Skipped = z.output<typeof NotCopied>;

interface CopyState {
  copyParts?: Record<string, string>;
  copyVideos?: Record<string, string>;
  copyCertificate?: string;
}

const DESIGN_READ = 'builder.projects.get';
const DESIGN_SAVE = ['builder.projects.create', 'builder.projects.update'] as const;

async function exportCertificate(context: ToolContext, db: ClientBase, place: Place, templateId: string | null): Promise<Certificate | undefined> {
  if (templateId === null) return undefined;
  const template = await findObject<Partial<TemplateData>>(db, place, 'certificate-template', templateId);
  if (!template) return undefined;
  const d = template.data;
  let design: Certificate['design'] = null;
  if (typeof d.projectId === 'string') {
    const project = await context.tools.call(DESIGN_READ, { id: d.projectId });
    if (project.ok) {
      const p = project.data as { styles?: { tokens?: Record<string, string> }; pages?: { path: string; document: Record<string, unknown> }[] };
      if (p.pages !== undefined && p.pages.length > 0) design = { styles: { tokens: p.styles?.tokens ?? {} }, pages: p.pages.map((page) => ({ path: page.path, document: page.document })) };
    }
  }
  return { name: template.name, title: d.title ?? template.name, body: d.body ?? '', fallbacks: d.fallbacks ?? {}, expiresDays: d.expiresDays ?? null, reminderDays: d.reminderDays ?? null, design };
}

async function stalePages(context: ToolContext, projectId: string, pages: readonly { path: string }[]): Promise<string[]> {
  const project = await context.tools.call(DESIGN_READ, { id: projectId });
  if (!project.ok) return [];
  const keep = new Set(pages.map((p) => p.path));
  return ((project.data as { pages?: { path: string }[] }).pages ?? []).map((p) => p.path).filter((path) => !keep.has(path));
}

async function placeCertificate(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  at: number,
  given: Certificate,
  earlier: string | undefined,
  notCopied: Skipped[],
  log: (before: ObjectRow<unknown> | null, after: ObjectRow<unknown>) => void,
): Promise<string> {
  const name = nameOf(given.name, 'definition.certificate.name');
  const before = earlier === undefined ? null : await findObject<Partial<TemplateData>>(db, place, 'certificate-template', earlier, { lock: true });
  let projectId: string | null = typeof before?.data.projectId === 'string' ? before.data.projectId : null;
  if (given.design === null) projectId = null;
  else {
    const { styles, pages } = given.design;
    const saved =
      projectId === null
        ? await context.tools.call(DESIGN_SAVE[0], { name, kind: 'print', styles, pages })
        : await context.tools.call(DESIGN_SAVE[1], { id: projectId, name, styles, pages, removePages: await stalePages(context, projectId, pages) });
    if (saved.ok) projectId = (saved.data as { id: string }).id;
    else {
      notCopied.push({ lesson: name, what: 'certificate-design', name, why: `Its print layout was not saved here (${saved.error.message}), so it prints in the default layout.` });
      projectId = null;
    }
  }
  const data: TemplateData = { title: given.title, body: given.body, fallbacks: given.fallbacks, expiresDays: given.expiresDays, reminderDays: given.reminderDays, projectId };
  if (before === null) {
    const made = await insertObject<TemplateData>(db, place, at, { kind: 'certificate-template', name, status: 'live', data });
    log(null, made);
    return made.id;
  }
  const patch: ObjectPatch<Partial<TemplateData>> = { name, data };
  if (!patchHolds(before, patch)) log(before, await updateObject(db, place, before, at, patch));
  return before.id;
}

const VideoClaims = z.object({
  p: z.literal('course-video'),
  a: z.uuid(),
  s: z.uuid(),
  v: z.uuid(),
  name: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  captions: z.array(z.object({ language: z.string(), label: z.string(), status: z.enum(['draft', 'published']), key: z.string(), version: z.number(), source: z.enum(['upload', 'generated']) })),
});
const PlaceClaims = z.object({ p: z.enum(['course-file', 'course-page']), a: z.uuid(), s: z.uuid(), id: z.uuid() });

const signingKey = (key: Buffer): Buffer => createHmac('sha256', key).update('memberships.course-copy').digest();

const NOT_HERE = 'It was not found here: references reach only the Account they were exported from.';
const OTHER_PLACE = 'It belongs to the Sub-account the course came from; add it here and pick it in the lesson.';

async function exportCourse(context: ToolContext, deps: CourseCopyDeps, id: string): Promise<Definition> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const key = signingKey(deps.key);
  const course = await getObject<Partial<CourseData>>(db, place, 'course', id);
  const outline = await outlineOf(db, place, course);
  const c = courseData(course);
  const lessonDefinition = async (l: ObjectRow<Partial<LessonData>>) => {
    const d = lessonData(l);
    let video: { ref: string; name: string } | null = null;
    if (d.videoId !== null) {
      const v = await videoRow(db, place, d.videoId);
      if (v) {
        const claims: z.input<typeof VideoClaims> = { p: 'course-video', a: place.accountId, s: place.subAccountId, v: v.id, name: v.name, contentType: v.content_type, sizeBytes: Number(v.size_bytes), captions: v.captions };
        video = { ref: signClaims(key, claims), name: v.name };
      }
    }
    const files: { ref: string; name: string }[] = [];
    for (const fileId of d.fileIds) {
      const file = await context.tools.call('media.files.get', { id: fileId });
      if (!file.ok) continue;
      files.push({ ref: signClaims(key, { p: 'course-file', a: place.accountId, s: place.subAccountId, id: fileId }), name: (file.data as { name?: string }).name ?? 'File' });
    }
    return {
      key: l.id,
      name: l.name,
      kind: d.kind,
      body: d.body,
      release: d.release,
      quiz: d.quiz,
      assignment: d.assignment,
      video,
      files,
      page: d.pageId === null ? null : { ref: signClaims(key, { p: 'course-page', a: place.accountId, s: place.subAccountId, id: d.pageId }) },
    };
  };
  const modules = [];
  for (const m of outline.modules) {
    const lessons = [];
    for (const l of outline.lessons.filter((x) => x.parent_id === m.id)) lessons.push(await lessonDefinition(l));
    modules.push({ key: m.id, name: m.name, release: moduleData(m).release, lessons });
  }
  const certificate = await exportCertificate(context, db, place, c.certificateTemplateId);
  return { name: course.name, description: c.description, comments: c.comments, autoAdvance: c.autoAdvance, modules, ...(certificate === undefined ? {} : { certificate }) };
}

async function placeVideo(context: ToolContext, deps: CourseCopyDeps, db: ClientBase, place: Place, ref: string, known: Record<string, string>, onCopy: () => void): Promise<{ id: string } | { why: string }> {
  const read = readClaims(signingKey(deps.key), ref);
  const parsed = read === null ? null : VideoClaims.safeParse(read.claims);
  if (!parsed?.success || parsed.data.a !== place.accountId) return { why: NOT_HERE };
  const c = parsed.data;
  const from = `${c.s}:${c.v}`;
  const before = known[from];
  if (before !== undefined && (await videoRow(db, place, before))) return { id: before };
  if (c.s === place.subAccountId) return (await videoRow(db, place, c.v)) ? { id: c.v } : { why: 'The video was deleted.' };
  const upload = await deps.store.get(sourceKey(c.s, c.v));
  if (upload === null) return { why: 'The video was deleted where it came from.' };
  const id = uuidv7();
  const made = await insertVideo(db, place, context.now(), { id, name: c.name, contentType: c.contentType, sizeBytes: upload.length, uploadedBy: actor(context) });
  await deps.store.put(sourceKey(place.subAccountId, id), upload, c.contentType);
  const captions: Caption[] = [];
  for (const caption of c.captions) {
    const text = await deps.store.get(`${streamPrefix(c.s, c.v)}${caption.key}`);
    if (text === null) continue;
    await deps.store.put(`${streamPrefix(place.subAccountId, id)}${caption.key}`, text, 'text/vtt');
    captions.push(caption);
  }
  const after = captions.length ? await updateVideo(db, place, id, context.now(), { captions }) : made;
  logVideo(context, null, after);
  known[from] = id;
  onCopy();
  return { id };
}

function placedHere(deps: CourseCopyDeps, place: Place, ref: string, kind: 'course-file' | 'course-page'): { id: string } | { why: string } {
  const read = readClaims(signingKey(deps.key), ref);
  const parsed = read === null ? null : PlaceClaims.safeParse(read.claims);
  if (!parsed?.success || parsed.data.p !== kind || parsed.data.a !== place.accountId) return { why: NOT_HERE };
  return parsed.data.s === place.subAccountId ? { id: parsed.data.id } : { why: OTHER_PLACE };
}

async function copyCourse(context: ToolContext, deps: CourseCopyDeps, definition: Definition, options: { name?: string | undefined; into?: string | undefined; certificateTemplateId?: string | null | undefined }) {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const at = context.now();
  const notCopied: Skipped[] = [];
  let changed = false;
  const log = (before: ObjectRow<unknown> | null, after: ObjectRow<unknown>) => {
    logObject(context, before, after);
    changed = true;
  };
  const name = nameOf(options.name ?? definition.name, options.name === undefined ? 'definition.name' : 'name');
  let course: ObjectRow<Partial<CourseData> & CopyState>;
  const was: CopyState = {};
  if (options.into === undefined) {
    course = await insertObject<Partial<CourseData> & CopyState>(db, place, at, {
      kind: 'course',
      name,
      status: 'draft',
      data: { ...DEFAULT_COURSE, description: definition.description, comments: definition.comments, autoAdvance: definition.autoAdvance },
    });
  } else {
    course = await getObject<Partial<CourseData> & CopyState>(db, place, 'course', options.into, { lock: true });
    Object.assign(was, { copyParts: course.data.copyParts ?? {}, copyVideos: course.data.copyVideos ?? {} }, course.data.copyCertificate === undefined ? {} : { copyCertificate: course.data.copyCertificate });
  }
  const parts: Record<string, string> = {};
  const videos: Record<string, string> = { ...(was.copyVideos ?? {}) };
  const outline = await outlineOf(db, place, course);
  const existingModules = new Map(outline.modules.map((m) => [m.id, m]));
  const existingLessons = new Map(outline.lessons.map((l) => [l.id, l]));
  const kept = new Set<string>();
  const before = <T>(key: string, existing: Map<string, ObjectRow<T>>): ObjectRow<T> | undefined => {
    const id = was.copyParts?.[key];
    return id === undefined ? undefined : existing.get(id);
  };
  const releaseHere = (rule: ReleaseRule, path: string): ReleaseRule => {
    if (rule.kind !== 'after-lesson') return rule;
    const lessonId = parts[rule.lessonId];
    if (lessonId === undefined) throw invalid(path, 'A lesson can wait only for an earlier lesson of the course, named by its key.');
    return { ...rule, lessonId };
  };
  for (const [i, m] of definition.modules.entries()) {
    const path = `definition.modules.${i}`;
    const moduleKey = m.key ?? `module-${i}`;
    const data: ModuleData = { release: releaseHere(m.release, `${path}.release`) };
    const moduleName = nameOf(m.name, `${path}.name`);
    let moduleRow = before<Partial<ModuleData>>(moduleKey, existingModules);
    if (moduleRow === undefined) {
      moduleRow = await insertObject<Partial<ModuleData>>(db, place, at, { kind: 'module', parentId: course.id, position: i, status: 'live', name: moduleName, data });
      log(null, moduleRow);
    } else {
      const patch: ObjectPatch<Partial<ModuleData>> = { name: moduleName, position: i, data: { ...moduleData(moduleRow), ...data } };
      if (!patchHolds(moduleRow, patch)) {
        const after = await updateObject(db, place, moduleRow, at, patch);
        log(moduleRow, after);
        moduleRow = after;
      }
    }
    kept.add(moduleRow.id);
    parts[moduleKey] = moduleRow.id;
    for (const [j, l] of m.lessons.entries()) {
      const lpath = `${path}.lessons.${j}`;
      const lessonKey = l.key ?? `lesson-${i}-${j}`;
      const lessonName = nameOf(l.name, `${lpath}.name`);
      let videoId: string | null = null;
      if (l.video !== null) {
        const placed = await placeVideo(context, deps, db, place, l.video.ref, videos, () => {
          changed = true;
        });
        if ('id' in placed) videoId = placed.id;
        else notCopied.push({ lesson: lessonName, what: 'video', name: l.video.name, why: placed.why });
      }
      const fileIds: string[] = [];
      for (const f of l.files) {
        const placed = placedHere(deps, place, f.ref, 'course-file');
        if ('id' in placed && (await context.tools.call('media.files.get', { id: placed.id })).ok) fileIds.push(placed.id);
        else notCopied.push({ lesson: lessonName, what: 'file', name: f.name, why: 'why' in placed ? placed.why : 'The file was deleted.' });
      }
      let pageId: string | null = null;
      if (l.page !== null) {
        const placed = placedHere(deps, place, l.page.ref, 'course-page');
        if ('id' in placed && (await isMemberPage(db, place, placed.id))) pageId = placed.id;
        else notCopied.push({ lesson: lessonName, what: 'page', name: lessonName, why: 'why' in placed ? placed.why : 'The member page was deleted.' });
      }
      const content = { kind: l.kind, body: l.body, videoId, fileIds, pageId, release: releaseHere(l.release, `${lpath}.release`), quiz: l.quiz, assignment: l.assignment };
      let lessonRow = before<Partial<LessonData>>(lessonKey, existingLessons);
      if (lessonRow === undefined) {
        lessonRow = await insertObject<Partial<LessonData>>(db, place, at, { kind: 'lesson', parentId: moduleRow.id, position: j, status: 'live', name: lessonName, data: lessonFrom(content) });
        log(null, lessonRow);
      } else {
        const patch: ObjectPatch<Partial<LessonData>> = { parentId: moduleRow.id, position: j, name: lessonName, data: lessonFrom(content, lessonData(lessonRow)) };
        if (!patchHolds(lessonRow, patch)) {
          const after = await updateObject(db, place, lessonRow, at, patch);
          log(lessonRow, after);
          lessonRow = after;
        }
      }
      kept.add(lessonRow.id);
      parts[lessonKey] = lessonRow.id;
    }
  }
  for (const row of [...outline.lessons, ...outline.modules]) {
    if (kept.has(row.id)) continue;
    const gone = await updateObject(db, place, row, at, { deletedAt: new Date(at) });
    log(row, gone);
  }
  const certificate: Partial<Pick<CourseData, 'certificateTemplateId'>> & CopyState = {};
  if (options.certificateTemplateId !== undefined) certificate.certificateTemplateId = options.certificateTemplateId;
  else if (definition.certificate !== undefined) {
    const id = await placeCertificate(context, db, place, at, definition.certificate, was.copyCertificate, notCopied, log);
    Object.assign(certificate, { certificateTemplateId: id, copyCertificate: id });
  } else if (was.copyCertificate !== undefined && courseData(course).certificateTemplateId === was.copyCertificate) certificate.certificateTemplateId = null;
  const data: Partial<CourseData> & CopyState = { ...course.data, description: definition.description, comments: definition.comments, autoAdvance: definition.autoAdvance, copyParts: parts, copyVideos: videos, ...certificate };
  const patch: ObjectPatch<Partial<CourseData> & CopyState> = { name, data };
  if (!patchHolds(course, patch)) {
    const after = await updateObject(db, place, course, at, patch);
    log(options.into === undefined ? null : course, after);
    course = after;
  } else if (options.into === undefined) log(null, course);
  return { outline: await outlineOf(db, place, course), notCopied, parts, changed };
}

export function courseCopyTools(deps: CourseCopyDeps): AnyTool[] {
  const exportTool = recordTool({
    name: 'memberships.courses.export',
    title: 'Export a course',
    description:
      "A course as Snapshots carry it: its options, modules and lessons with their text, schedule, quizzes and assignments, and references to its videos, files and builder pages that only a copy within this Account can follow, and the certificate it issues on completion (its template's words, expiry and reminder, and its print layout), absent when it issues none. Never its Members, entitlements, progress, issued certificates or comments. memberships.courses.copy makes a course from it.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, definition: CourseDefinition }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    includes: ['media.files.get', DESIGN_READ],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => ({ id: input.id, definition: await exportCourse(context, deps, input.id) }),
  });

  const copy = recordTool({
    name: 'memberships.courses.copy',
    title: 'Copy a course',
    description:
      "Makes a course here as a private draft: a copy of one of this Sub-account's courses (id), or from a definition memberships.courses.export answered (a Snapshot's), with its modules, lessons, content, schedule and options. A video from another Sub-account of the same Account is copied as a new video, which processes again; a file or builder page from another Sub-account is not copied, and notCopied lists what was left out and why. A copy of a course here issues the same certificate; a definition's certificate is made here as a certificate template with its print layout. Never Members, entitlements, progress, issued certificates or comments. With into, the definition replaces that course's modules and lessons instead (a Snapshot applied again): parts it copied before change in place, so Members' progress on them stays, the certificate an earlier copy made is changed in place, and the course keeps its status; that needs edit in Memberships, as memberships.courses.update does. Undo takes the copy away.",
    input: z.object({ id: Id.optional(), definition: CourseDefinition.optional(), name: z.string().max(200).optional(), into: Id.optional() }),
    output: CourseOut.extend({ notCopied: z.array(NotCopied), parts: z.record(z.string(), Id) }),
    tables: ['membership_objects', 'membership_videos'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    needs: [{ action: 'edit', for: 'changing a course (into)', when: (input) => input.into !== undefined }],
    copy: CONFIG_COPY,
    includes: ['media.files.get', DESIGN_READ, ...DESIGN_SAVE],
    examples: [{ id: EXAMPLE_ID }, { definition: { name: 'Yoga basics', modules: [{ name: 'Start here', lessons: [{ name: 'Welcome', kind: 'text', body: 'Hello' }] }] } }],
    handler: async (input, context) => {
      if ((input.id === undefined) === (input.definition === undefined)) throw invalid(input.id === undefined ? 'definition' : 'id', 'Name the course to copy (id) or give its definition, not both.');
      const source = input.id === undefined ? null : await getObject<Partial<CourseData>>(dbOf(context), placeOf(context.tenant), 'course', input.id);
      const definition = input.definition ?? (await exportCourse(context, deps, input.id ?? ''));
      const made = await copyCourse(context, deps, definition, {
        name: input.name ?? (input.id === undefined ? undefined : `${definition.name} (copy)`),
        into: input.into,
        ...(source === null ? {} : { certificateTemplateId: courseData(source).certificateTemplateId }),
      });
      const out = { ...courseOut(made.outline), notCopied: made.notCopied, parts: made.parts };
      return made.changed ? out : kept(context, out);
    },
  });

  return [exportTool, copy];
}

