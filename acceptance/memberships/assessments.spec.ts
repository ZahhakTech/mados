// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import {
  KIM, M, MISSING, USER, asKim, asMissing, call, course, done, forbidden, lessonsOf, loggedBy, member, mentions, named, offer, refused, rest, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.courses.schedule.update', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.lessons.get', 'memberships.progress.get',
];

export const uses: BindingFile['uses'] = {
  'memberships.course.assessment.ac1': BASE,
  'memberships.course.assessment.ac2': BASE,
  'memberships.course.assessment.ac4': BASE,
  'memberships.course.assessment.ac5': BASE,
  'memberships.course.assessment.ac6': BASE,
};

const QUESTIONS = Array.from({ length: 10 }, (_, i) => ({ id: `q${i + 1}`, text: `Question ${i + 1}`, choices: ['Right', 'Wrong', 'Also wrong'], answer: 0 }));
const answers = (right: number, key: readonly { id: string; answer: number }[] = QUESTIONS) => Object.fromEntries(key.map((q, i) => [q.id, i < right ? q.answer : (q.answer + 1) % 3]));

interface Yoga {
  course: Awaited<ReturnType<typeof course>>;
  gold: Awaited<ReturnType<typeof offer>>;
  lessons: string[];
}

async function yoga(h: Harness, expect: Expect): Promise<Yoga> {
  const made = await course(h, expect, 'Yoga basics', ['Welcome', 'Breathing', 'Check your breathing', 'Balance', 'Film your pose', 'Flow'], { publish: false });
  const lessons = lessonsOf(made).map((l) => l.id);
  const [, , quiz, four, assignment, six] = lessons;
  const d = rest(h, USER);
  await done(expect, d, M.AssessmentsUpdate, { lessonId: quiz ?? MISSING, quiz: { questions: QUESTIONS, passPercent: 80, retakes: 2 } }, 'the quiz on lesson three');
  await done(expect, d, M.AssessmentsUpdate, { lessonId: assignment ?? MISSING, assignment: { instructions: 'Film your tree pose and upload it.' } }, 'the assignment on lesson five');
  await done(expect, d, M.ScheduleUpdate, { id: four ?? MISSING, release: { kind: 'after-lesson', lessonId: quiz ?? MISSING, needs: 'quiz-passed' } }, 'lesson four waiting for the quiz');
  await done(expect, d, M.ScheduleUpdate, { id: six ?? MISSING, release: { kind: 'after-lesson', lessonId: assignment ?? MISSING, needs: 'assignment-approved' } }, 'lesson six waiting for the assignment');
  const published = await done(expect, d, M.CoursesPublish, { id: made.id }, "publishing 'Yoga basics'");
  const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: made.id }]);
  return { course: published, gold, lessons };
}

const lesson = (y: Yoga, n: number): string => y.lessons[n - 1] ?? MISSING;
const opens = async (m: SignedIn, id: string) => (await call(m.d, M.LessonsGet, { id })).ok;

async function submitted(h: Harness, expect: Expect) {
  const y = await yoga(h, expect);
  const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
  const attempt = await done(expect, ada.d, M.AssessmentsSubmit, { lessonId: lesson(y, 5), text: 'Here is my tree pose.' }, 'Ada submitting her assignment');
  expect.equal(attempt.status, 'submitted', 'it waits for review');
  return { y, ada, attempt };
}

export default {
  'memberships.course.assessment.ac3': async ({ h, expect }) => {
    const { y, ada, attempt } = await submitted(h, expect);
    const comment = 'Lovely balance, keep your hips level.';
    const reviewed = await done(expect, rest(h, USER), M.AssignmentsReview, { id: attempt.id, approve: true, comment }, 'Sam approving it with a comment');
    expect.equal([reviewed.status, reviewed.comment], ['approved', comment], 'approved with the comment');
    const five = await done(expect, ada.d, M.LessonsGet, { id: lesson(y, 5) }, 'Ada opening lesson five');
    expect.equal([five.attempt?.status, five.attempt?.comment], ['approved', comment], 'Ada sees the approval and comment on lesson five');
    expect.ok(await opens(ada, lesson(y, 6)), 'lesson six opens');
    await loggedBy(h, expect, attempt.id, USER, 'the approval');
  },
  'memberships.course.assessment.ac1': async ({ h, expect }) => {
    const y = await yoga(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    expect.ok(!(await opens(ada, lesson(y, 4))), 'lesson four waits for the quiz');
    const attempt = await done(expect, ada.d, M.AssessmentsSubmit, { lessonId: lesson(y, 3), answers: answers(9) }, 'Ada scoring 90 percent');
    expect.equal([attempt.status, attempt.passed, attempt.scorePercent], ['marked', true, 90], 'the quiz shows passed with her score');
    expect.ok(await opens(ada, lesson(y, 4)), 'lesson four opens');
  },
  'memberships.course.assessment.ac2': async ({ h, expect }) => {
    const y = await yoga(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    for (const n of [1, 2, 3]) {
      const attempt = await done(expect, ada.d, M.AssessmentsSubmit, { lessonId: lesson(y, 3), answers: answers(5) }, `Ada's try ${n}`);
      expect.equal(attempt.passed, false, `try ${n} fails`);
    }
    const message = refused(expect, await call(ada.d, M.AssessmentsSubmit, { lessonId: lesson(y, 3), answers: answers(10) }), 'forbidden', 'Ada starting another attempt');
    mentions(expect, message, ['retake'], 'the refusal says she has no retakes left and how to ask for more');
    expect.ok(!(await opens(ada, lesson(y, 4))), 'lesson four stays locked');
  },
  'memberships.course.assessment.ac4': async ({ h, expect }) => {
    const { y, ada, attempt } = await submitted(h, expect);
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.AssignmentsReview, { id: attempt.id, approve: true }), 'Kim approving the assignment'));
    expect.ok(!(await opens(ada, lesson(y, 6))), 'the assignment stays in review: lesson six stays locked');
  },
  'memberships.course.assessment.ac5': async ({ h, expect }) => {
    const y = await yoga(h, expect);
    const bob = await member(h, expect, 'Bob');
    asMissing(expect, await call(bob.d, M.AssessmentsSubmit, { lessonId: lesson(y, 3), answers: answers(10) }), await call(bob.d, M.AssessmentsSubmit, { lessonId: MISSING, answers: answers(10) }), 'Bob submitting answers to the lesson three quiz');
    const progress = await done(expect, rest(h, USER), M.ProgressGet, { contactId: bob.contact.id }, "reading Bob's progress");
    expect.ok(!progress.courses.some((c) => c.id === y.course.id && c.completed > 0), 'nothing is recorded');
  },
  'memberships.course.assessment.ac6': async ({ h, expect }) => {
    const y = await yoga(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    await done(expect, ada.d, M.AssessmentsSubmit, { lessonId: lesson(y, 3), answers: answers(9) }, 'Ada passing with 90 percent');
    const changed = QUESTIONS.map((q, i) => (i === 0 ? { ...q, answer: 2 } : q));
    await done(expect, rest(h, USER), M.AssessmentsUpdate, { lessonId: lesson(y, 3), quiz: { questions: changed, passPercent: 80, retakes: 2 } }, 'Sam changing one answer in the key');
    const three = await done(expect, ada.d, M.LessonsGet, { id: lesson(y, 3) }, 'Ada opening lesson three');
    expect.equal([three.attempt?.status, three.attempt?.passed, three.attempt?.scorePercent], ['marked', true, 90], "Ada's recorded pass stands, at her score");
    expect.ok(await opens(ada, lesson(y, 4)), 'and lesson four stays open for her');
    const bob = await member(h, expect, 'Bob', { offers: [y.gold.id] });
    const old = await done(expect, bob.d, M.AssessmentsSubmit, { lessonId: lesson(y, 3), answers: answers(10) }, 'Bob answering by the old key');
    expect.equal(old.scorePercent, 90, 'new attempts use the new key: the old answer to question one now counts wrong');
  },
} satisfies Bindings;

void KIM;

