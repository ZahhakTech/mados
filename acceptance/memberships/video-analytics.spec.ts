// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as C from '../contracts/contacts.ts';
import type { In } from '../contracts/shared.ts';
import {
  ADMIN, BIRCH_ADMIN, M, MISSING, USER, asKim, asMissing, assistant, call, done, forbidden, lessonsOf, member, named, offer, rest, settle, visitor, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish',
  'memberships.videos.upload', 'memberships.videos.get', 'memberships.videos.stream', 'memberships.videos.events', 'memberships.videos.analytics.get',
];

export const uses: BindingFile['uses'] = {
  'memberships.video.analytics.ac1': BASE,
  'memberships.video.analytics.ac2': BASE,
  'memberships.video.analytics.ac3': BASE,
  'memberships.video.analytics.ac4': [...BASE, 'contacts.erase'],
  'memberships.video.analytics.ac5': BASE,
  'memberships.video.analytics.ac6': [...BASE, 'grants.create'],
};

const VIDEO = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(256, 7)]).toString('base64');

async function yogaWithVideo(h: Harness, expect: Expect, lessons = 1) {
  const video = await done(expect, rest(h, USER), M.VideosUpload, { name: 'Lesson one', contentType: 'video/mp4', contentBase64: VIDEO }, 'uploading the lesson video');
  await settle(h);
  const made = await done(expect, rest(h, USER), M.CoursesCreate, {
    name: named('Yoga basics'),
    modules: [{ name: 'Start here', lessons: Array.from({ length: lessons }, (_, i) => ({ name: `Lesson ${i + 1}`, kind: 'video' as const, videoId: video.id })) }],
  }, "'Yoga basics' with video lessons");
  const yoga = await done(expect, rest(h, USER), M.CoursesPublish, { id: made.id }, 'publishing it');
  const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
  const end = (await done(expect, rest(h, USER), M.VideosGet, { id: video.id }, 'reading the video')).durationSeconds ?? 1;
  return { video, yoga, gold, end, lessonIds: lessonsOf(yoga).map((l) => l.id) };
}

async function watch(expect: Expect, m: SignedIn, videoId: string, lessonId: string, end: number, fraction: number): Promise<void> {
  const stream = await done(expect, m.d, M.VideosStream, { lessonId }, `${m.contact.firstName ?? 'the Member'} opening the lesson video`);
  const events = [{ kind: 'play' as const, positionSeconds: 0 }, { kind: 'progress' as const, positionSeconds: end * fraction }, ...(fraction >= 1 ? [{ kind: 'ended' as const, positionSeconds: end }] : [])];
  await done(expect, m.d, M.VideosEvents, { videoId, session: stream.session, events }, `${m.contact.firstName ?? 'the Member'} watching ${fraction >= 1 ? 'to the end' : `${fraction * 100}% of it`}`);
}

async function watched(h: Harness, expect: Expect) {
  const y = await yogaWithVideo(h, expect);
  const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
  const bob = await member(h, expect, 'Bob', { offers: [y.gold.id], open: false });
  const lessonId = y.lessonIds[0] ?? MISSING;
  await watch(expect, ada, y.video.id, lessonId, y.end, 1);
  await watch(expect, bob, y.video.id, lessonId, y.end, 0.5);
  return { ...y, ada, bob, lessonId };
}

const figures = (h: Harness, expect: Expect, input: In<typeof M.VideoAnalytics>, who = USER) => done(expect, rest(h, who), M.VideoAnalytics, input, 'opening the video analytics');

export default {
  'memberships.video.analytics.ac1': async ({ h, expect }) => {
    const { ada, lessonId } = await watched(h, expect);
    const shown = await figures(h, expect, { lessonId });
    expect.equal([shown.starts, shown.completions], [2, 1], '2 starts and 1 completion');
    expect.equal(shown.dropOff.find((d) => d.fromPercent === 50)?.viewers, 1, 'a drop-off at the half-way mark');
    const hers = await figures(h, expect, { contactId: ada.contact.id });
    expect.ok(hers.history.some((x) => x.lessonId === lessonId && x.finished && x.watchedPercent === 100), "Ada's Contact shows she watched it all");
  },
  'memberships.video.analytics.ac2': async ({ h, expect }) => {
    const { lessonId } = await watched(h, expect);
    await asKim(h, without('view'), async (kim) => forbidden(expect, await call(kim, M.VideoAnalytics, { lessonId }), "opening the lesson's video analytics"));
  },
  'memberships.video.analytics.ac3': async ({ h, expect }) => {
    const { video, lessonId, end } = await watched(h, expect);
    const before = await figures(h, expect, { lessonId });
    const forged = await call(visitor(h), M.VideosEvents, { videoId: video.id, session: `made-up-${Date.now().toString(36)}`, events: [{ kind: 'play', positionSeconds: 0 }, { kind: 'ended', positionSeconds: end }] });
    expect.ok(!forged.ok, `the made-up events are rejected (${JSON.stringify(forged).slice(0, 160)})`);
    expect.equal(await figures(h, expect, { lessonId }), before, 'and the analytics do not change');
  },
  'memberships.video.analytics.ac4': async ({ h, expect }) => {
    const { ada, lessonId } = await watched(h, expect);
    const before = await figures(h, expect, { lessonId });
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: ada.contact.id }, 'erasing Ada');
    await settle(h);
    const hers = await call(rest(h, ADMIN), M.VideoAnalytics, { contactId: ada.contact.id });
    expect.ok(!hers.ok || (hers.data as { history: unknown[] }).history.length === 0, `no watch history is shown for Ada (${JSON.stringify(hers).slice(0, 160)})`);
    const after = await figures(h, expect, { lessonId }, ADMIN);
    expect.equal([after.starts, after.completions, after.dropOff], [before.starts, before.completions, before.dropOff], "the lesson's totals keep the counts");
    expect.ok(!JSON.stringify(after).includes(ada.contact.id), 'without her identity');
  },
  'memberships.video.analytics.ac5': async ({ h, expect }) => {
    const { video } = await watched(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.VideoAnalytics, { videoId: video.id }), await call(birch, M.VideoAnalytics, { videoId: MISSING }), "Birch's Admin reading Acme's video analytics by its id");
  },
  'memberships.video.analytics.ac6': async ({ h, expect }) => {
    const y = await yogaWithVideo(h, expect, 3);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [y.gold.id] });
    const bob = await member(h, expect, 'Bob', { offers: [y.gold.id], open: false });
    const [one, two, three] = y.lessonIds as [string, string, string];
    await watch(expect, ada, y.video.id, one, y.end, 1);
    await watch(expect, bob, y.video.id, one, y.end, 1);
    await watch(expect, ada, y.video.id, two, y.end, 1);
    await watch(expect, bob, y.video.id, two, y.end, 0.3);
    await watch(expect, ada, y.video.id, three, y.end, 0.6);
    await watch(expect, bob, y.video.id, three, y.end, 0.2);
    const { driver } = await assistant(h, expect, { access: 'read-draft' });
    for (const lessonId of [one, two, three]) {
      const screen = await figures(h, expect, { lessonId });
      const asked = await done(expect, driver, M.VideoAnalytics, { lessonId }, 'the assistant asking for the drop-off');
      expect.equal([asked.starts, asked.completions, asked.dropOff], [screen.starts, screen.completions, screen.dropOff], 'it gets the same drop-off figures the screen shows');
    }
  },
} satisfies Bindings;
