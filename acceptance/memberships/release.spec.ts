// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import {
  DAY, KIM, M, MISSING, USER, asKim, call, done, forbidden, mailsTo, member, named, offer, refused, rest, settle, userId, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.courses.schedule.update', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.lessons.get', 'memberships.progress.get',
];

export const uses: BindingFile['uses'] = {
  'memberships.course.release.ac1': BASE,
  'memberships.course.release.ac2': [...BASE, 'memberships.videos.upload', 'memberships.videos.stream'],
  'memberships.course.release.ac3': [...BASE, 'memberships.courses.get'],
  'memberships.course.release.ac4': [...BASE, 'memberships.lessons.unlock'],
  'memberships.course.release.ac5': [...BASE, 'memberships.lessons.unlock'],
  'memberships.course.release.ac6': [...BASE, 'memberships.progress.update'],
  'memberships.course.release.ac7': [...BASE, 'memberships.entitlements.grant', 'memberships.entitlements.revoke'],
};

const SECRET = 'Module two: the long exhale, step by step.';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(256, 7)]).toString('base64');

type Lesson = { name: string; kind: 'text' | 'video'; body?: string; videoId?: string };

async function yoga(h: Harness, expect: Expect, release: { days: number } | null, two: Lesson = { name: 'Long exhale', kind: 'text', body: SECRET }) {
  const d = rest(h, USER);
  const made = await done(expect, d, M.CoursesCreate, {
    name: named('Yoga basics'),
    modules: [
      { name: 'Module one', lessons: [{ name: 'Welcome', kind: 'text', body: 'Hello.' }, { name: 'Breathing', kind: 'text', body: 'In and out.' }, { name: 'Balance', kind: 'text', body: 'Stand tall.' }] },
      { name: 'Module two', lessons: [two] },
      { name: 'Module three', lessons: [{ name: 'Flow', kind: 'text', body: 'Move.' }] },
    ],
  }, "'Yoga basics'");
  const [one, mTwo, three] = made.modules;
  void one;
  if (release !== null) await done(expect, d, M.ScheduleUpdate, { id: mTwo?.id ?? MISSING, release: { kind: 'days', days: release.days } }, 'scheduling module two');
  const published = await done(expect, d, M.CoursesPublish, { id: made.id }, "publishing 'Yoga basics'");
  const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: made.id }]);
  return { course: published, gold, one: published.modules[0], two: mTwo, three, twoLesson: mTwo?.lessons[0]?.id ?? MISSING };
}

const opens = async (m: SignedIn, lessonId: string) => (await call(m.d, M.LessonsGet, { id: lessonId })).ok;

async function outlineOf(expect: Expect, m: SignedIn, courseId: string, lessonId: string) {
  const mine = await done(expect, m.d, M.ProgressGet, { courseId }, 'Ada reading her course');
  return mine.courses.flatMap((c) => c.modules).flatMap((x) => x.lessons).find((l) => l.id === lessonId);
}

export default {
  'memberships.course.release.ac1': async ({ h, expect }) => {
    const y = await yoga(h, expect, { days: 7 });
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    const began = h.clock.now();
    await h.clock.advance(DAY);
    const tuesday = await outlineOf(expect, ada, y.course.id, y.twoLesson);
    expect.ok(tuesday !== undefined && !tuesday.open && tuesday.opensAt !== null, 'the next day module two shows as locked, with its opening date');
    expect.ok(Math.abs(new Date(tuesday?.opensAt ?? 0).getTime() - (began + 7 * DAY)) < DAY, `opening 7 days after her access began (${tuesday?.opensAt})`);
    const locked = await call(ada.d, M.LessonsGet, { id: y.twoLesson });
    expect.ok(!locked.ok && !JSON.stringify(locked).includes(SECRET), 'and none of its content');
    const mark = h.fakes.email.sent.length;
    await h.clock.advance(6 * DAY + 60 * 60_000);
    await settle(h);
    expect.ok(await opens(ada, y.twoLesson), 'a week after her access began module two opens');
    expect.equal(mailsTo(h, ada.contact.email ?? '', mark).length, 1, 'and she gets one email');
  },
  'memberships.course.release.ac2': async ({ h, expect }) => {
    const video = await done(expect, rest(h, USER), M.VideosUpload, { name: 'Long exhale', contentType: 'video/mp4', contentBase64: MP4 }, 'uploading the module two video');
    await settle(h);
    const y = await yoga(h, expect, { days: 7 }, { name: 'Long exhale', kind: 'video', videoId: video.id });
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    const asked = await call(ada.d, M.VideosStream, { lessonId: y.twoLesson });
    expect.ok(!asked.ok, 'Ada asking for the locked module two video is refused');
    expect.ok(!JSON.stringify(asked).includes('URLPrefix') && !JSON.stringify(asked).includes('m3u8'), 'and no media link is issued');
  },
  'memberships.course.release.ac3': async ({ h, expect }) => {
    const y = await yoga(h, expect, null);
    const before = await done(expect, rest(h, USER), M.CoursesGet, { id: y.course.id }, "reading 'Yoga basics'");
    const later = y.three?.lessons[0]?.id ?? MISSING;
    refused(expect, await call(rest(h, USER), M.ScheduleUpdate, { id: y.two?.id ?? MISSING, release: { kind: 'after-lesson', lessonId: later } }), 'invalid_input', 'making module two wait for a lesson in module three', 'release');
    const after = await done(expect, rest(h, USER), M.CoursesGet, { id: y.course.id }, "reading 'Yoga basics' again");
    expect.equal(after.modules.map((m) => m.release), before.modules.map((m) => m.release), 'nothing changes');
  },
  'memberships.course.release.ac4': async ({ h, expect }) => {
    const y = await yoga(h, expect, { days: 7 });
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    const bob = await member(h, expect, 'Bob', { offers: [y.gold.id], open: false });
    expect.ok(!(await opens(ada, y.twoLesson)) && !(await opens(bob, y.twoLesson)), 'module two is locked for both');
    const opened = await done(expect, rest(h, USER), M.LessonsUnlock, { id: y.two?.id ?? MISSING, contactId: ada.contact.id }, 'Sam opening module two early for Ada');
    expect.ok(opened.lessonIds.includes(y.twoLesson), 'its lesson opens for her');
    expect.ok(await opens(ada, y.twoLesson), 'Ada sees module two at once');
    expect.ok(!(await opens(bob, y.twoLesson)), "Bob's schedule is unchanged");
    const { rows } = await h.pools.migrator.query<{ principalKind: string; principalId: string; lines: string | null }>(
      `SELECT e.principal_kind AS "principalKind", e.principal_id AS "principalId",
              (SELECT string_agg(l.after::text, ' ') FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id) AS lines
         FROM activity_log e WHERE e.action = 'memberships.lessons.unlock' ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    );
    const logged = rows[0];
    expect.ok(logged !== undefined && (logged.lines ?? '').includes(ada.contact.id), 'the Activity log records the early opening for Ada');
    expect.equal({ kind: logged?.principalKind, id: logged?.principalId }, { kind: 'user', id: userId(h, USER) }, 'the early opening: the Activity log names Sam');
  },
  'memberships.course.release.ac5': async ({ h, expect }) => {
    const y = await yoga(h, expect, { days: 7 });
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.LessonsUnlock, { id: y.two?.id ?? MISSING, contactId: ada.contact.id }), 'Kim opening module two early for Ada'));
    expect.ok(!(await opens(ada, y.twoLesson)), 'module two stays locked');
  },
  'memberships.course.release.ac6': async ({ h, expect }) => {
    const y = await yoga(h, expect, null);
    const lessons = y.one?.lessons.map((l) => l.id) ?? [];
    const [, two = MISSING, three = MISSING] = lessons;
    await done(expect, rest(h, USER), M.ScheduleUpdate, { id: three, release: { kind: 'after-previous' } }, 'lesson three waiting for lesson two');
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    expect.ok(!(await opens(ada, three)), 'lesson three is locked');
    await done(expect, ada.d, M.ProgressUpdate, { lessonId: two, completed: true }, 'Ada completing lesson two');
    expect.ok(await opens(ada, three), 'lesson three opens at once');
  },
  'memberships.course.release.ac7': async ({ h, expect }) => {
    const y = await yoga(h, expect, { days: 7 });
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    await h.clock.advance(10 * DAY);
    await done(expect, rest(h, USER), M.EntitlementsRevoke, { offerId: y.gold.id, contactIds: [ada.contact.id] }, "Ada losing 'Gold'");
    await h.clock.advance(20 * DAY);
    await done(expect, rest(h, USER), M.EntitlementsGrant, { offerId: y.gold.id, contactIds: [ada.contact.id] }, "granting 'Gold' again a month after she first had it");
    await h.clock.advance(6 * DAY);
    expect.ok(!(await opens(ada, y.twoLesson)), 'six days into her current access, module two is still locked (counting from the first access it would be open)');
    await h.clock.advance(DAY + 60 * 60_000);
    expect.ok(await opens(ada, y.twoLesson), 'seven days into her current access it opens');
  },
} satisfies Bindings;

void KIM;

