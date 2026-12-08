// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, DAY, KIM, M, MISSING, USER, approvalOf, asKim, assistant, asMissing, call, done, entries, forbidden, loggedBy, member, mentions, named, offer, refused, rest, settle, undo, without,
} from '../_support/memberships.ts';
import { aiUsage, charged, newSince, script, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

const BASE = ['memberships.videos.upload', 'memberships.videos.get', 'memberships.videos.list'];
const LESSON = [
  ...BASE, 'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.videos.stream',
];

export const uses: BindingFile['uses'] = {
  'memberships.video.upload.ac1': BASE,
  'memberships.video.upload.ac2': BASE,
  'memberships.video.upload.ac3': BASE,
  'memberships.video.upload.ac5': LESSON,
  'memberships.video.upload.ac6': BASE,
  'memberships.video.upload.ac7': [...LESSON, 'memberships.videos.delete', 'activity-log.undo'],
  'memberships.video.captions.ac1': [...LESSON, 'memberships.videos.captions.upload', 'memberships.videos.captions.publish'],
  'memberships.video.captions.ac2': [...LESSON, 'memberships.videos.captions.generate', 'memberships.videos.captions.publish', 'wallet.usage.list', 'wallet.topups.create'],
  'memberships.video.captions.ac3': [...BASE, 'memberships.videos.captions.generate', 'wallet.usage.list', 'wallet.topups.create'],
  'memberships.video.captions.ac4': [...BASE, 'memberships.videos.captions.upload', 'memberships.videos.captions.publish'],
  'memberships.video.captions.ac5': [...BASE, 'memberships.videos.captions.generate', 'wallet.usage.list'],
  'memberships.video.captions.ac6': [...BASE, 'memberships.videos.captions.generate', 'grants.create', 'wallet.usage.list', 'wallet.topups.create'],
  'memberships.video.captions.ac7': [...BASE, 'memberships.videos.captions.upload', 'memberships.videos.captions.publish', 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {
  'memberships.video.upload.ac4':
    "checked in the deployed image, not in the harness: the real transcoder (ffmpeg in its sandbox) runs only in the deployed image, which a crafted file that probes the network and eats memory needs, and the harness transcodes with a stub",
};

const mp4 = (size = 4096) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(size, 7)]).toString('base64');
const VTT = (line: string) => `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${line}\n`;

async function upload(h: Harness, expect: Expect, name = 'Lesson one', content = mp4(), who = USER) {
  return done(expect, rest(h, who), M.VideosUpload, { name: named(name), contentType: 'video/mp4', contentBase64: content }, `uploading '${name}'`);
}

async function ready(h: Harness, expect: Expect, id: string) {
  await settle(h);
  return done(expect, rest(h, USER), M.VideosGet, { id }, 'reading the video');
}

async function watching(h: Harness, expect: Expect, videoIds: readonly string[]) {
  const d = rest(h, USER);
  const made = await done(expect, d, M.CoursesCreate, { name: named('Yoga basics'), modules: [{ name: 'Start', lessons: videoIds.map((videoId, i) => ({ name: `Watch ${i + 1}`, kind: 'video' as const, videoId })) }] }, 'a course of video lessons');
  const course = await done(expect, d, M.CoursesPublish, { id: made.id }, 'publishing it');
  const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: course.id }]);
  const ada = await member(h, expect, 'Ada Lovelace', { offers: [gold.id] });
  return { course, gold, ada, lessons: course.modules.flatMap((m) => m.lessons.map((l) => l.id)) };
}

const plays = async (h: Harness, url: string) => (await h.fetch(url, { method: 'GET', headers: {} })).status === 200;

export default {
  'memberships.video.upload.ac1': async ({ h, expect }) => {
    const made = await upload(h, expect, 'Lesson one', mp4(64 * 1024));
    expect.ok(made.status === 'processing' || made.status === 'uploading' || made.status === 'ready', `it shows processing first (${made.status})`);
    const done_ = await ready(h, expect, made.id);
    expect.equal(done_.status, 'ready', 'then ready');
    expect.ok(done_.renditions.length >= 2, 'with several stream qualities');
    const preview = await done(expect, rest(h, USER), M.VideosPreview, { id: made.id }, "staff's preview");
    expect.ok(await plays(h, preview.url), 'the streams play');
    expect.equal((await entries(h, made.id)).length >= 1, true, 'the Activity log has the upload');
    await loggedBy(h, expect, made.id, USER, 'the upload');
  },
  'memberships.video.upload.ac2': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, USER), M.VideosList, {}, 'listing the videos')).videos.length;
    await asKim(h, without('create'), async (kim) => forbidden(expect, await call(kim, M.VideosUpload, { name: named('Lesson'), contentType: 'video/mp4', contentBase64: mp4() }), 'Kim uploading a video'));
    expect.equal((await done(expect, rest(h, USER), M.VideosList, {}, 'listing the videos again')).videos.length, before, 'nothing is stored');
  },
  'memberships.video.upload.ac3': async ({ h, expect }) => {
    const one = await upload(h, expect, 'Good one');
    const two = await upload(h, expect, 'Good two');
    const bad = await call(rest(h, USER), M.VideosUpload, { name: named('lesson.mp4'), contentType: 'video/mp4', contentBase64: Buffer.from('this is a text file, not a video').toString('base64') });
    await settle(h);
    if (bad.ok) {
      const failed = await done(expect, rest(h, USER), M.VideosGet, { id: (bad.data as { id: string }).id }, "reading 'lesson.mp4'");
      expect.equal(failed.status, 'failed', "'lesson.mp4' fails processing");
      expect.ok((failed.failure ?? '').length > 0 && !/stack|Error:|ffmpeg/i.test(failed.failure ?? ''), `with a plain reason: ${failed.failure}`);
    } else {
      mentions(expect, bad.error.message, ['video'], "the upload is refused with a plain reason");
    }
    for (const v of [one, two]) expect.equal((await ready(h, expect, v.id)).status, 'ready', 'the good videos finish');
  },
  'memberships.video.upload.ac5': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const { ada, lessons } = await watching(h, expect, [v.id]);
    const saved = await done(expect, ada.d, M.VideosStream, { lessonId: lessons[0] ?? MISSING }, 'Ada opening the lesson video yesterday');
    expect.ok(await plays(h, saved.url), 'the link plays then');
    await h.clock.advance(DAY);
    expect.ok(!(await plays(h, saved.url)), 'the saved link is refused as expired today');
    const fresh = await done(expect, ada.d, M.VideosStream, { lessonId: lessons[0] ?? MISSING }, 'Ada opening the lesson again');
    expect.ok(await plays(h, fresh.url), 'the lesson page issues a fresh link while her entitlement opens it');
  },
  'memberships.video.upload.ac6': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.VideosGet, { id: v.id }), await call(birch, M.VideosGet, { id: MISSING }), "Birch's Admin fetching Acme's video by its id");
  },
  'memberships.video.upload.ac7': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const { ada, lessons } = await watching(h, expect, [v.id, v.id]);
    await done(expect, rest(h, USER), M.VideosDelete, { id: v.id }, 'deleting the video two lessons use');
    for (const lesson of lessons) expect.ok(!(await call(ada.d, M.VideosStream, { lessonId: lesson })).ok, 'the lessons stop playing it');
    await undo(h, expect, v.id);
    expect.equal((await done(expect, rest(h, USER), M.VideosGet, { id: v.id }, 'reading the video')).deletedAt, null, 'the video is back');
    for (const lesson of lessons) {
      const stream = await done(expect, ada.d, M.VideosStream, { lessonId: lesson }, 'Ada opening a lesson after the undo');
      expect.ok(await plays(h, stream.url), 'both lessons play it again');
    }
  },
  'memberships.video.captions.ac1': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    await done(expect, rest(h, USER), M.CaptionsUpload, { videoId: v.id, language: 'en', label: 'English', text: VTT('Breathe in.') }, 'uploading English captions');
    await done(expect, rest(h, USER), M.CaptionsUpload, { videoId: v.id, language: 'fr', label: 'Français', text: VTT('Inspirez.') }, 'uploading French captions');
    await done(expect, rest(h, USER), M.CaptionsPublish, { videoId: v.id }, 'publishing them');
    const { ada, lessons } = await watching(h, expect, [v.id]);
    const stream = await done(expect, ada.d, M.VideosStream, { lessonId: lessons[0] ?? MISSING }, 'Ada opening the lesson');
    expect.equal(stream.captions.map((c) => c.language).sort(), ['en', 'fr'], 'the player offers either language');
    for (const c of stream.captions) expect.ok(await plays(h, c.url), `the ${c.label} captions load`);
  },
  'memberships.video.captions.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const { ada, lessons } = await watching(h, expect, [v.id]);
    const before = await aiUsage(h, expect);
    script(h, [{ transcript: 'Breathe in slowly through the nose. Hold it. Now breathe out.', seconds: 60 }]);
    const made = await done(expect, rest(h, USER), M.CaptionsGenerate, { videoId: v.id, language: 'en', label: 'English' }, 'generating English captions');
    expect.ok(made.captions.some((c) => c.language === 'en' && c.status === 'draft' && c.source === 'generated'), 'the captions appear as a draft for review');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 1, 'the Wallet shows one settled charge');
    const unpublished = await done(expect, ada.d, M.VideosStream, { lessonId: lessons[0] ?? MISSING }, 'Ada opening the lesson before they are published');
    expect.equal(unpublished.captions.length, 0, 'Members see no captions while they are a draft');
    await done(expect, rest(h, USER), M.CaptionsPublish, { videoId: v.id }, 'publishing them');
    const published = await done(expect, ada.d, M.VideosStream, { lessonId: lessons[0] ?? MISSING }, 'Ada opening the lesson once they are published');
    expect.equal(published.captions.map((c) => c.language), ['en'], 'Members see them once published');
  },
  'memberships.video.captions.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const before = await aiUsage(h, expect);
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.CaptionsGenerate, { videoId: v.id }), 'Kim generating captions'));
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },
  'memberships.video.captions.ac5': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const before = await aiUsage(h, expect);
    await withEmptyWallet(h, async () => {
      const message = refused(expect, await call(rest(h, USER), M.CaptionsGenerate, { videoId: v.id, language: 'en' }), 'quota_exceeded', 'generating captions with an empty Wallet');
      mentions(expect, message, ['wallet'], 'the message says the Wallet is short');
    });
    const after = await done(expect, rest(h, USER), M.VideosGet, { id: v.id }, 'reading the video');
    expect.equal(after.captions.length, 0, 'nothing is generated');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },
  'memberships.video.captions.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    const before = await aiUsage(h, expect);
    const { driver } = await assistant(h, expect, { spendingCap: { amountMicros: 1, currency: 'USD' } });
    approvalOf(expect, await call(driver, M.CaptionsGenerate, { videoId: v.id, language: 'en' }), 'the assistant generating captions past its cap');
    const after = await done(expect, rest(h, USER), M.VideosGet, { id: v.id }, 'reading the video');
    expect.equal(after.captions.length, 0, 'nothing runs while the request waits for a person');
    await settleUsage();
    expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
  },
  'memberships.video.captions.ac4': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    await done(expect, rest(h, USER), M.CaptionsUpload, { videoId: v.id, language: 'en', label: 'English', text: VTT('Breathe in.') }, 'uploading English captions');
    await done(expect, rest(h, USER), M.CaptionsPublish, { videoId: v.id }, 'publishing them');
    const message = refused(expect, await call(rest(h, USER), M.CaptionsUpload, { videoId: v.id, language: 'en', label: 'English', text: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nBreathe in.\n\n00:00:05.000 --> 00:00:0x.500\nBreathe out.\n' }), 'invalid_input', 'uploading a caption file whose second cue timing is broken', 'text');
    mentions(expect, message, ['line 6'], 'the refusal names the first bad line');
    const after = await done(expect, rest(h, USER), M.VideosGet, { id: v.id }, 'reading the video');
    expect.ok(after.captions.some((c) => c.language === 'en' && c.status === 'published'), 'the published captions stay');
  },
  'memberships.video.captions.ac7': async ({ h, expect }) => {
    const v = await upload(h, expect);
    await ready(h, expect, v.id);
    await done(expect, rest(h, USER), M.CaptionsUpload, { videoId: v.id, language: 'en', label: 'English', text: VTT('First words.') }, 'the first captions');
    await done(expect, rest(h, USER), M.CaptionsPublish, { videoId: v.id }, 'publishing them');
    await done(expect, rest(h, USER), M.CaptionsUpload, { videoId: v.id, language: 'en', label: 'English', text: VTT('Second words.') }, 'replacing them');
    await done(expect, rest(h, USER), M.CaptionsPublish, { videoId: v.id }, 'publishing the replacement');
    const preview = async () => {
      const shown = await done(expect, rest(h, USER), M.VideosPreview, { id: v.id }, "staff's preview");
      const en = shown.captions.find((c) => c.language === 'en');
      return en ? (await h.fetch(en.url, { method: 'GET', headers: {} })).text() : '';
    };
    expect.ok((await preview()).includes('Second words.'), 'the player shows the replacement');
    await undo(h, expect, v.id);
    expect.ok((await preview()).includes('First words.'), 'after the undo the earlier captions are back in the player');
  },
} satisfies Bindings;

void KIM;
