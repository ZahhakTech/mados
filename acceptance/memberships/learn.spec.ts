// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as W from '../contracts/workflows.ts';
import { chain, enrolled, enrollmentsOf, live, note, trigger } from '../_support/workflows.ts';
import {
  BIRCH_ADMIN, M, MISSING, USER, asMissing, call, done, lessonsOf, mailsTo, member, named, offer, refused, rest, settle, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.lessons.get',
];

export const uses: BindingFile['uses'] = {
  'memberships.course.learn.ac1': [...BASE, 'memberships.videos.upload', 'memberships.videos.stream', 'memberships.videos.events'],
  'memberships.course.learn.ac3': BASE,
  'memberships.course.learn.ac4': [...BASE, 'workflows.create', 'workflows.publish'],
  'memberships.course.learn.ac5': [...BASE, 'memberships.courses.update'],
  'memberships.course.learn.ac6': [...BASE, 'memberships.posts.list'],
  'memberships.course.learn.ac7': [...BASE, 'memberships.posts.list'],
  'memberships.course.learn.ac8': BASE,
};

export const pending: BindingFile['pending'] = {
  'memberships.course.learn.ac2': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

const VIDEO = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(256, 7)]).toString('base64');

async function adaLearning(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], lessons = ['Welcome', 'Breathing', 'Balance', 'Flow', 'Rest'], comments = true) {
  const made = await done(expect, rest(h, USER), M.CoursesCreate, { name: named('Yoga basics'), comments, modules: [{ name: 'Start here', lessons: lessons.map((l) => ({ name: l, kind: 'text' as const, body: `${l}.` })) }] }, "the course 'Yoga basics'");
  const yoga = await done(expect, rest(h, USER), M.CoursesPublish, { id: made.id }, 'publishing it');
  const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
  const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
  return { yoga, gold: g, ada };
}

const complete = (expect: Parameters<typeof done>[0], m: SignedIn, lessonId: string, what: string) => done(expect, m.d, M.ProgressUpdate, { lessonId, completed: true }, what);

export default {
  'memberships.course.learn.ac7': async ({ h, expect }) => {
    const { yoga, ada } = await adaLearning(h, expect);
    const one = lessonsOf(yoga)[0]?.id ?? MISSING;
    const asked = await done(expect, ada.d, M.CommentsCreate, { lessonId: one, body: 'Should I breathe through my nose?' }, 'Ada commenting on lesson one');
    const mark = h.fakes.email.sent.length;
    const reply = await done(expect, rest(h, USER), M.CommentsCreate, { lessonId: one, parentId: asked.id, body: 'Yes, in through the nose.' }, 'Sam replying from the main app');
    const hers = await done(expect, ada.d, M.PostsList, { lessonId: one }, "Ada reading lesson one's comments");
    expect.ok(hers.posts.some((p) => p.id === asked.id && p.comments.some((c) => c.id === reply.id)) || hers.posts.some((p) => p.id === reply.id && p.parentId === asked.id), 'Ada sees the reply under her comment');
    await settle(h);
    expect.ok(mailsTo(h, ada.contact.email ?? '', mark).length >= 1, 'and gets an email she can turn off');
  },
  'memberships.course.learn.ac1': async ({ h, expect }) => {
    const video = await done(expect, rest(h, USER), M.VideosUpload, { name: 'Lesson one', contentType: 'video/mp4', contentBase64: VIDEO }, 'uploading the lesson one video');
    await settle(h);
    const made = await done(expect, rest(h, USER), M.CoursesCreate, {
      name: named('Yoga basics'),
      autoAdvance: true,
      modules: [{ name: 'Start here', lessons: [{ name: 'Lesson one', kind: 'video', videoId: video.id }, { name: 'Lesson two', kind: 'text', body: 'Next.', release: { kind: 'after-previous' } }] }],
    }, "'Yoga basics' with a video lesson");
    const yoga = await done(expect, rest(h, USER), M.CoursesPublish, { id: made.id }, 'publishing it');
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const [one, two] = lessonsOf(yoga).map((l) => l.id);
    const stream = await done(expect, ada.d, M.VideosStream, { lessonId: one ?? MISSING }, 'Ada opening the lesson one video');
    const ready = await done(expect, rest(h, USER), M.VideosGet, { id: video.id }, 'reading the video');
    const end = ready.durationSeconds ?? 60;
    const watched = await done(expect, ada.d, M.VideosEvents, { videoId: video.id, session: stream.session, events: [{ kind: 'play', positionSeconds: 0 }, { kind: 'progress', positionSeconds: end / 2 }, { kind: 'ended', positionSeconds: end }] }, 'watching it to the end');
    expect.equal(watched.lessonCompleted, true, 'lesson one shows complete');
    expect.ok((await call(ada.d, M.LessonsGet, { id: two ?? MISSING })).ok, 'the next lesson opens automatically');
    const shown = await done(expect, rest(h, USER), M.ProgressGet, { contactId: ada.contact.id, courseId: yoga.id }, "reading Ada's progress on her Contact");
    expect.equal(shown.courses[0]?.completed, 1, 'her progress shows on her Contact');
  },
  'memberships.course.learn.ac3': async ({ h, expect }) => {
    const { yoga } = await adaLearning(h, expect);
    const bob = await member(h, expect, 'Bob');
    const one = lessonsOf(yoga)[0]?.id ?? MISSING;
    asMissing(expect, await call(bob.d, M.ProgressUpdate, { lessonId: one, completed: true }), await call(bob.d, M.ProgressUpdate, { lessonId: MISSING, completed: true }), 'Bob marking lesson one complete through its address');
    const progress = await done(expect, rest(h, USER), M.ProgressGet, { contactId: bob.contact.id }, "reading Bob's progress");
    expect.ok(!progress.courses.some((c) => c.id === yoga.id && c.completed > 0), 'no progress is recorded');
  },
  'memberships.course.learn.ac4': async ({ h, expect }) => {
    const { yoga, ada } = await adaLearning(h, expect, ['Welcome', 'Last one']);
    const workflow = await live(h, expect, named('Course done'), chain([trigger(W.TRIGGERS.courseCompleted, { courseId: yoga.id })], [note('Finished the course')]));
    const [one, last] = lessonsOf(yoga).map((l) => l.id);
    await complete(expect, ada, one ?? MISSING, 'Ada completing lesson one');
    const finished = await complete(expect, ada, last ?? MISSING, 'Ada completing the last lesson');
    expect.equal(finished.courseCompleted, true, 'the course is completed');
    await enrolled(h, expect, workflow.id, ada.contact.id, 'the workflow to start for Ada');
    await done(expect, ada.d, M.ProgressUpdate, { lessonId: last ?? MISSING, completed: false }, 'Ada unmarking the last lesson');
    await complete(expect, ada, last ?? MISSING, 'completing it again later');
    await settle(h);
    expect.equal((await enrollmentsOf(h, expect, workflow.id, ada.contact.id)).length, 1, 'the workflow starts once for Ada, not twice');
  },
  'memberships.course.learn.ac5': async ({ h, expect }) => {
    const { yoga, ada } = await adaLearning(h, expect);
    for (const lesson of lessonsOf(yoga).slice(0, 3)) await complete(expect, ada, lesson.id, `Ada completing '${lesson.name}'`);
    await done(expect, rest(h, USER), M.CoursesUpdate, { id: yoga.id, operations: [{ op: 'add-lesson', moduleId: yoga.modules[0]?.id ?? MISSING, name: 'Cool down', kind: 'text', body: 'Slowly.' }] }, 'adding a sixth lesson');
    const progress = await done(expect, rest(h, USER), M.ProgressGet, { contactId: ada.contact.id, courseId: yoga.id }, "reading Ada's progress");
    expect.equal([progress.courses[0]?.completed, progress.courses[0]?.lessons], [3, 6], 'Ada keeps her 3 completions, and her progress shows 3 of 6');
  },
  'memberships.course.learn.ac6': async ({ h, expect }) => {
    const { yoga, ada } = await adaLearning(h, expect, ['Welcome', 'Breathing'], false);
    const one = lessonsOf(yoga)[0]?.id ?? MISSING;
    expect.ok(!(await call(ada.d, M.CommentsCreate, { lessonId: one, body: 'Great start!' })).ok, 'Ada posting a comment on lesson one is refused');
    const posts = await done(expect, rest(h, USER), M.PostsList, { lessonId: one }, "reading lesson one's comments");
    expect.equal(posts.posts.length, 0, 'nothing is posted');
  },
  'memberships.course.learn.ac8': async ({ h, expect }) => {
    const { yoga, ada } = await adaLearning(h, expect);
    await complete(expect, ada, lessonsOf(yoga)[0]?.id ?? MISSING, 'Ada completing lesson one');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.ProgressGet, { contactId: ada.contact.id }), await call(birch, M.ProgressGet, { contactId: MISSING }), "Birch's Admin reading Ada's progress by her Member id");
  },
} satisfies Bindings;

void refused;


