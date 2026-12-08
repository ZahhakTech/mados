// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as N from '../contracts/snapshots.ts';
import { apply } from '../_support/setup.ts';
import {
  BIRCH_ADMIN, KIM, M, MISSING, OWNER, USER, asKim, asMissing, assistant, call, course, done, entries, forbidden, home, lessonsOf, loggedByAssistant, member, mentions, named, offer,
  openPortal, portalOf, refused, rest, undo, userId, visitor, without, type SignedIn,
} from '../_support/memberships.ts';
import { firstPage, heading, project, savePage, section, web } from '../_support/sites.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.get', 'memberships.courses.list', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.portal.home', 'memberships.lessons.get',
];

export const uses: BindingFile['uses'] = {
  'memberships.course.create.ac1': [...BASE, 'memberships.videos.upload'],
  'memberships.course.create.ac2': BASE,
  'memberships.course.create.ac3': BASE,
  'memberships.course.create.ac4': BASE,
  'memberships.course.create.ac6': [...BASE, 'memberships.progress.update', 'memberships.progress.get', 'activity-log.undo'],
  'memberships.course.create.ac7': [...BASE, 'memberships.courses.copy', 'memberships.courses.export'],
  'memberships.course.create.ac8': [...BASE, 'grants.create'],
  'memberships.course.create.ac5': [...BASE, 'sites.projects.create', 'sites.pages.update', 'memberships.pages.create', 'memberships.pages.publish', 'memberships.courses.create', 'memberships.courses.publish'],
  'memberships.course.create.ac9': [...BASE, 'snapshots.create', 'snapshots.apply', 'memberships.members.list', 'memberships.entitlements.list'],
};


const PNG_VIDEO = Buffer.from('fake mp4 bytes for the stub transcoder').toString('base64');

async function memberBrowser(h: Harness, m: SignedIn, slug: string): Promise<BrowserPage> {
  const page = await (await h.browser()).page({ member: { contactId: m.contact.id, portal: slug, subject: m.subject }, subAccount: 'Acme' });
  const answered: string[] = [];
  edgeAnswers.set(page, answered);
  await page.context().route(/^https:\/\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const what = `${request.method()} ${url.host}${url.pathname}`;
    answered.push(`asked ${what}`);
    try {
      const headers = new Headers(await request.allHeaders());
      headers.set('host', url.host);
      const body = request.postDataBuffer();
      const answer = await h.api.fetch(new Request(url.href, { method: request.method(), headers, ...(body === null ? {} : { body }) }));
      const bytes = Buffer.from(await answer.arrayBuffer());
      answered.push(`${answer.status} (${bytes.length} bytes) ${what}`);
      await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: bytes });
    } catch (error) {
      answered.push(`no answer (${error instanceof Error ? error.message : String(error)}) ${what}`);
      await route.abort().catch(() => undefined);
    }
  });
  return page;
}

const edgeAnswers = new WeakMap<BrowserPage, string[]>();

async function lessonPage(page: BrowserPage, slug: string, courseId: string, lessonId: string): Promise<string | null> {
  await page.goto(`/portal/${slug}/courses/${courseId}/lessons/${lessonId}`);
  const screen = page.locator('[data-testid="member-lesson"]');
  if (!(await screen.waitFor({ state: 'visible', timeout: 150_000 }).then(() => true, () => false))) return '(the lesson screen never showed)';
  await screen.locator('[aria-busy="true"]').first().waitFor({ state: 'detached', timeout: 150_000 }).catch(() => undefined);
  if ((await page.locator('[data-testid="member-lesson-page"]').count()) === 0) return null;
  const frame = page.frameLocator('[data-testid="member-lesson-page"]');
  await frame.locator('body', { hasText: /\S/ }).waitFor({ state: 'attached', timeout: 150_000 }).catch(() => undefined);
  const text = (await frame.locator('body').innerText()).replace(/\s+/g, ' ');
  if (text.trim() !== '') return text;
  const src = await page.locator('[data-testid="member-lesson-page"]').getAttribute('src').catch(() => null);
  return `(the page frame stayed empty; it points at ${src ?? 'nothing'}; the hosts answered: ${(edgeAnswers.get(page) ?? []).slice(-12).join(' | ') || 'no request'})`;
}

export default {
  'memberships.course.create.ac1': async ({ h, expect }) => {
    const video = await done(expect, rest(h, USER), M.VideosUpload, { name: 'Welcome video', contentType: 'video/mp4', contentBase64: PNG_VIDEO }, 'uploading the welcome video');
    const yoga = await course(h, expect, named('Yoga basics'), [], {
      publish: false,
      modules: [
        { name: 'Start here', lessons: [{ name: 'Welcome', kind: 'video', videoId: video.id }] },
        { name: 'Going deeper', lessons: [{ name: 'Notes', kind: 'text', body: 'Breathe in for four.' }] },
      ],
    });
    expect.equal([yoga.status, yoga.modules.length, lessonsOf(yoga).map((l) => l.kind)], ['draft', 2, ['video', 'text']], "'Yoga basics' is a draft with two modules, a video lesson and a text lesson");
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    expect.ok(!(await home(expect, ada)).courses.some((c) => c.id === yoga.id), 'no Member can open it');
    expect.ok(!(await call(ada.d, M.LessonsGet, { id: lessonsOf(yoga)[1]?.id ?? MISSING })).ok, 'not even a lesson by its address');
    expect.ok(!(await call(visitor(h), M.LessonsGet, { id: lessonsOf(yoga)[1]?.id ?? MISSING })).ok, 'nor a visitor');
    const logged = await entries(h, yoga.id);
    expect.equal(logged.map((e) => [e.principalKind, e.principalId]), [['user', userId(h, USER)]], 'one Activity log entry names the User');
  },
  'memberships.course.create.ac2': async ({ h, expect }) => {
    const yoga = await course(h, expect, named('Yoga basics'), ['Welcome'], { publish: false });
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const bob = await member(h, expect, 'Bob');
    await done(expect, rest(h, USER), M.CoursesPublish, { id: yoga.id }, "publishing 'Yoga basics'");
    expect.ok((await home(expect, ada)).courses.some((c) => c.id === yoga.id), 'Ada sees it in her portal');
    expect.ok(!(await home(expect, bob)).courses.some((c) => c.id === yoga.id), 'Bob does not');
  },
  'memberships.course.create.ac3': async ({ h, expect }) => {
    const name = named('Pilates');
    await asKim(h, without('create'), async (kim) => forbidden(expect, await call(kim, M.CoursesCreate, { name }), 'Kim creating a course'));
    expect.ok(!(await done(expect, rest(h, USER), M.CoursesList, {}, 'listing the courses')).courses.some((c) => c.name === name), 'nothing is written');
  },
  'memberships.course.create.ac4': async ({ h, expect }) => {
    const pilates = await done(expect, rest(h, USER), M.CoursesCreate, { name: named('Pilates') }, "'Pilates' with no lessons");
    const message = refused(expect, await call(rest(h, USER), M.CoursesPublish, { id: pilates.id }), 'invalid_input', 'publishing it');
    mentions(expect, message, ['empty'], 'refused, saying the course is empty');
    expect.equal((await done(expect, rest(h, USER), M.CoursesGet, { id: pilates.id }, "reading 'Pilates'")).status, 'draft', 'it stays a draft');
  },
  'memberships.course.create.ac5': async ({ h, expect }) => {
    const funnel = await project(h, expect, 'funnel', 'Bonus');
    const bonusPage = firstPage(funnel);
    const say = (words: string) => web([section(heading('Bonus'), heading(words))]);
    await savePage(h, expect, funnel, bonusPage.id, { document: say('Morning stretch routine') });
    const memberPage = await done(expect, rest(h, USER), M.PagesCreate, { name: named('Bonus'), projectId: funnel.id, pageId: bonusPage.id }, "'Bonus' as a member page");
    await done(expect, rest(h, USER), M.PagesPublish, { id: memberPage.id }, 'publishing it');
    const yoga = await course(h, expect, named('Yoga basics'), [], { modules: [{ name: 'Start', lessons: [{ name: 'Welcome', kind: 'text', body: 'Hello.' }, { name: 'Bonus', kind: 'page', pageId: memberPage.id }] }] });
    const lesson = lessonsOf(yoga).find((l) => l.name === 'Bonus')?.id ?? MISSING;
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [gold.id] });
    const bob = await member(h, expect, 'Bob', { open: false });
    const slug = (await portalOf(h, expect)).slug;
    const adas = await memberBrowser(h, ada, slug);
    const first = await lessonPage(adas, slug, yoga.id, lesson);
    expect.ok(first?.includes('Morning stretch routine') === true, `Ada's lesson shows the page 'Bonus' inside the course (it shows ${JSON.stringify(first?.slice(0, 900) ?? null)})`);
    expect.equal(await lessonPage(await memberBrowser(h, bob, slug), slug, yoga.id, lesson), null, "for Members only: Bob, without the course, sees no page");
    await savePage(h, expect, funnel, bonusPage.id, { document: say('Evening wind-down routine') });
    const saved = await lessonPage(adas, slug, yoga.id, lesson);
    expect.ok(saved?.includes('Morning stretch routine') === true && !saved.includes('Evening wind-down routine'), `an edit saved in the builder does not show yet (it shows ${JSON.stringify(saved?.slice(0, 600) ?? null)})`);
    await done(expect, rest(h, USER), M.PagesPublish, { id: memberPage.id }, 'publishing the edit');
    const published = await lessonPage(adas, slug, yoga.id, lesson);
    expect.ok(published?.includes('Evening wind-down routine') === true, `the lesson shows the edit once the page is published (it shows ${JSON.stringify(published?.slice(0, 900) ?? null)})`);
  },
  'memberships.course.create.ac6': async ({ h, expect }) => {
    const yoga = await course(h, expect, named('Yoga basics'), ['Welcome', 'Breathing', 'Balance']);
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const breathing = lessonsOf(yoga)[1];
    await done(expect, ada.d, M.ProgressUpdate, { lessonId: breathing?.id ?? MISSING, completed: true }, "Ada completing 'Breathing'");
    await done(expect, rest(h, USER), M.CoursesDelete, { id: breathing?.id ?? MISSING }, "deleting the 'Breathing' lesson");
    await undo(h, expect, breathing?.id ?? MISSING, USER);
    const back = await done(expect, rest(h, USER), M.CoursesGet, { id: yoga.id }, "reading 'Yoga basics'");
    expect.equal(lessonsOf(back).map((l) => l.id), lessonsOf(yoga).map((l) => l.id), 'the lesson is back in its place');
    const progress = await done(expect, rest(h, USER), M.ProgressGet, { contactId: ada.contact.id, courseId: yoga.id }, "reading Ada's progress");
    const done2 = progress.courses[0]?.modules.flatMap((m) => m.lessons).find((l) => l.id === breathing?.id);
    expect.ok(done2?.completedAt !== null && done2 !== undefined, "Ada's completion on it is intact");
  },
  'memberships.course.create.ac7': async ({ h, expect }) => {
    const yoga = await course(h, expect, named('Yoga basics'));
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.CoursesCopy, { id: yoga.id }), await call(birch, M.CoursesCopy, { id: MISSING }), "Birch's Admin copying 'Yoga basics' by its id");
    asMissing(expect, await call(birch, M.CoursesExport, { id: yoga.id }), await call(birch, M.CoursesExport, { id: MISSING }), 'or exporting it');
    asMissing(expect, await call(birch, M.CoursesUpdate, { id: yoga.id, name: 'Copied' }), await call(birch, M.CoursesUpdate, { id: MISSING, name: 'Copied' }), 'or changing it');
  },
  'memberships.course.create.ac8': async ({ h, expect }) => {
    await openPortal(h, expect);
    const { grant: g, driver } = await assistant(h, expect);
    const pilates = await done(expect, driver, M.CoursesCreate, { name: named('Pilates'), modules: [{ name: 'Mat work', lessons: [1, 2, 3, 4, 5].map((n) => ({ name: `Lesson ${n}`, kind: 'text' as const, body: `Part ${n}.` })) }] }, 'the assistant building Pilates');
    expect.equal([pilates.status, pilates.lessonCount], ['draft', 5], 'the course is saved as a draft with five lessons, never published by the build');
    await loggedByAssistant(h, expect, pilates.id, g.id, USER, 'the build');
  },
  'memberships.course.create.ac9': async ({ h, expect }) => {
    const yoga = await course(h, expect, 'Yoga basics');
    const g = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    await member(h, expect, 'Ada Lovelace', { offers: [g.id] });
    const owner = h.as(OWNER, { subAccount: null }).driver('rest');
    const snap = await done(expect, owner, N.SnapshotCreate, { name: named('Courses'), fromSubAccountId: h.world.subAccount('Acme').id, items: [{ kind: 'course' as never, id: yoga.id }] }, 'a Snapshot of Acme holding the course');
    await apply(h, expect, { id: snap.id, subAccountIds: [h.world.subAccount('Cedar').id] }, 'applying it to Cedar');
    const cedar = (await done(expect, rest(h, OWNER, 'Cedar'), M.CoursesList, {}, "listing Cedar's courses")).courses.find((c) => c.name === yoga.name);
    expect.ok(cedar !== undefined && cedar.status === 'draft' && cedar.lessonCount === yoga.lessonCount, 'Cedar gets the course as a draft with its lessons');
    expect.equal((await done(expect, rest(h, OWNER, 'Cedar'), M.MembersList, { includeRemoved: true }, "listing Cedar's Members")).members.length, 0, "and none of Acme's Members, progress or entitlements");
  },
} satisfies Bindings;

void KIM;
