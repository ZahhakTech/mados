// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as AI from '../contracts/ai.ts';
import { aiReservationIds, aiUsage, askFor, cardOf, charged, mark, newSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { reservation } from '../_support/wallet-tools.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { M, USER, approvalOf, asKim, assistant, call, done, forbidden, mentions, refused, rest, undo, without, type Course } from '../_support/memberships.ts';
import { only } from '../_support/platform.ts';

const BASE = ['memberships.courses.list', 'memberships.courses.get', 'wallet.usage.list', 'wallet.topups.create'];

export const uses: BindingFile['uses'] = {
  'memberships.course.ai.ac1': BASE,
  'memberships.course.ai.ac2': BASE,
  'memberships.course.ai.ac3': BASE,
  'memberships.course.ai.ac4': [...BASE, 'wallet.reservations.get'],
  'memberships.course.ai.ac5': [...BASE, 'grants.create'],
  'memberships.course.ai.ac6': [...BASE, 'assistant.messages.send', 'assistant.previews.confirm'],
  'memberships.course.ai.ac7': [...BASE, 'activity-log.undo'],
};

function outline(h: Harness, name: string, lessons: number): void {
  const half = Math.ceil(lessons / 2);
  const module = (title: string, from: number, count: number) => ({
    name: title,
    lessons: Array.from({ length: count }, (_, i) => ({ name: `${name}: lesson ${from + i}`, body: `What lesson ${from + i} of ${name} teaches, in plain paragraphs.` })),
    quiz: { questions: [{ text: `What does ${title} cover?`, choices: ['Breath', 'Balance', 'Both'], answer: 2 }] },
  });
  script(h, [{ text: JSON.stringify({ name, description: `${name}, drafted with AI.`, modules: [module('Getting started', 1, half), module('Going further', half + 1, lessons - half)] }) }]);
}

const YOGA = { description: 'A beginner yoga course for office workers', lessons: 6 };

const fallback = (c: Course): boolean => c.modules.length === 1 && c.modules[0]?.name === 'Lessons';

const courseCount = async (h: Harness, expect: Expect) => (await done(expect, rest(h, USER), M.CoursesList, {}, 'listing the courses')).courses.length;

export default {
  'memberships.course.ai.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    const count = await courseCount(h, expect);
    const calls = mark(h);
    const asked = await askFor(h, expect, USER, 'Draft a course on breathing', [{ tool: 'memberships.courses.generate', input: { description: 'Breathing for beginners', lessons: 4 } }], { reply: 'Here is the draft course to create.' });
    const card = cardOf(expect, asked, 'memberships.courses.generate', 'the course draft');
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, ['breathing'], 'the card shows what the course is about');
    expect.ok(card.cost !== null && card.cost.amountMicros > 0, `and the cost (${JSON.stringify(card.cost)})`);
    await settleUsage();
    const turns = sent(h, calls).filter((c) => c.tools.length > 0).length;
    const drafting = sent(h, calls).filter((c) => c.tools.length === 0).length;
    expect.equal([await courseCount(h, expect), drafting], [count, 0], 'nothing is generated before the User picks Create');
    expect.ok(charged(newSince(await aiUsage(h, expect), before)).length <= turns, `nor charged beyond the assistant's own turns (${turns})`);
    outline(h, 'Breathing for beginners', 4);
    const confirmed = await done(expect, rest(h, USER), AI.PreviewConfirm, { id: card.id }, "picking 'Create'");
    expect.equal((confirmed.result as { status?: string } | null)?.status, 'draft', "'Create' drafts the course");
    expect.equal(await courseCount(h, expect), count + 1, 'one course is drafted');
  },
  'memberships.course.ai.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    outline(h, 'Yoga at your desk', 6);
    const calls = mark(h);
    const draft = await done(expect, rest(h, USER), M.CoursesGenerate, YOGA, 'asking for a six-lesson beginner yoga course');
    const asked = sent(h, calls);
    expect.equal(asked.map((c) => c.tools.length), [0], 'the draft is one model call, offered no tools');
    mentions(expect, asked[0]?.prompt ?? '', [YOGA.description, '6 lessons', 'quiz', 'JSON', 'right choice'], 'the model is asked for the course described, as JSON with its quizzes');
    const lessons = draft.modules.flatMap((m) => m.lessons);
    expect.equal(lessons.filter((l) => l.kind === 'text').length, 6, 'a draft course with six lessons appears');
    expect.ok(lessons.some((l) => l.kind === 'quiz' && (l.quiz?.questions.length ?? 0) > 0), 'with quiz questions');
    expect.equal(draft.status, 'draft', 'and the course is not published');
    await settleUsage();
    const spent = charged(newSince(await aiUsage(h, expect), before));
    expect.equal(spent.length, 1, `the Wallet shows one settled charge for it (${JSON.stringify(spent.map((u) => u.item))})`);
    expect.ok((spent[0]?.charge?.amountMicros ?? 0) > 0, 'for what it cost');
  },
  'memberships.course.ai.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const before = await aiUsage(h, expect);
    const count = await courseCount(h, expect);
    await asKim(h, without('create'), async (kim) => forbidden(expect, await call(kim, M.CoursesGenerate, YOGA), 'Kim asking for a course draft'));
    await settleUsage();
    expect.equal(newSince(await aiUsage(h, expect), before).length, 0, 'nothing is charged');
    expect.equal(await courseCount(h, expect), count, 'and nothing is drafted');
    script(h, []);
    const drafted = await asKim(h, only({ memberships: ['view', 'create'] }), async (kim) => expect.done<Course>(await call(kim, M.CoursesGenerate, YOGA), 'Kim, with rights in Memberships alone, asking for a course draft'));
    expect.equal(drafted.status, 'draft', 'a Role with create in Memberships and no other right gets the draft');
    expect.ok(!fallback(drafted), `drafted from the outline the model answered (${JSON.stringify(drafted.modules.map((m) => m.name))})`);
  },
  'memberships.course.ai.ac3': async ({ h, expect }) => {
    const count = await courseCount(h, expect);
    await withEmptyWallet(h, async () => {
      const message = refused(expect, await call(rest(h, USER), M.CoursesGenerate, YOGA), 'quota_exceeded', 'asking for a course draft with an empty Wallet');
      mentions(expect, message, ['wallet', 'fund'], 'the screen says the Wallet is short, with a way to fund it');
    });
    expect.equal(await courseCount(h, expect), count, 'nothing is generated');
  },
  'memberships.course.ai.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    const holds = await aiReservationIds(h);
    const before = await aiUsage(h, expect);
    const count = await courseCount(h, expect);
    script(h, [{ fail: true }]);
    const message = refused(expect, await call(rest(h, USER), M.CoursesGenerate, YOGA), 'internal', 'a generation whose model gateway fails');
    mentions(expect, message, ['try again'], 'the error says to try again');
    expect.equal(await courseCount(h, expect), count, 'no partial course is saved');
    for (const id of (await aiReservationIds(h)).filter((r) => !holds.includes(r))) expect.ok((await reservation(h, expect, id)).state !== 'held', 'the Reservation is released');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
    const holdsNow = await aiReservationIds(h);
    script(h, [{ text: '   ' }]);
    mentions(expect, refused(expect, await call(rest(h, USER), M.CoursesGenerate, YOGA), 'internal', 'a generation the model answers with nothing'), ['try again'], 'the error says to try again');
    expect.equal(await courseCount(h, expect), count, 'no course is saved from an empty answer');
    for (const id of (await aiReservationIds(h)).filter((r) => !holdsNow.includes(r))) expect.ok((await reservation(h, expect, id)).state !== 'held', 'and its Reservation is not left held');
  },
  'memberships.course.ai.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const { driver } = await assistant(h, expect, { spendingCap: { amountMicros: 1, currency: 'USD' } });
    const before = await aiUsage(h, expect);
    const count = await courseCount(h, expect);
    approvalOf(expect, await call(driver, M.CoursesGenerate, YOGA), 'the assistant asking for a course draft past its cap');
    await settleUsage();
    expect.equal(newSince(await aiUsage(h, expect), before).length, 0, 'nothing is charged while the request waits for a person');
    expect.equal(await courseCount(h, expect), count, 'and nothing is generated');
  },
  'memberships.course.ai.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    outline(h, 'Breathing', 4);
    const draft = await done(expect, rest(h, USER), M.CoursesGenerate, { description: 'Breathing', lessons: 4 }, "generating the 'Breathing' draft");
    await settleUsage();
    const spent = charged(await aiUsage(h, expect)).length;
    await h.clock.advance(60_000);
    await undo(h, expect, draft.id);
    const listed = (await done(expect, rest(h, USER), M.CoursesList, {}, 'listing the courses')).courses;
    expect.ok(!listed.some((c) => c.id === draft.id), 'the draft goes to the trash');
    await settleUsage();
    expect.equal(charged(await aiUsage(h, expect)).length, spent, 'and the charge stays, because the generation ran');
  },
} satisfies Bindings;

