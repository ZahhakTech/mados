// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { W, enrolled, enrollmentsOf, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, handed, listening, publishRefusedAfter, viewOnlyAddsTrigger } from './helpers-triggers.ts';
import { ADMIN, M, USER, community, course, done, lessonsOf, member, named, offer, openPortal, rest } from '../_support/memberships.ts';
import * as R from '../contracts/records.ts';

const OFFER_TOOLS = ['memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.portal.update', 'memberships.portal.publish', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.portal.ac1': [...LISTEN_TOOLS, ...OFFER_TOOLS, 'memberships.entitlements.grant'],
  'workflows.trigger.portal.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.portal.ac3': ['workflows.create', 'workflows.publish', 'workflows.get', 'memberships.courses.create', 'memberships.courses.delete'],
  'workflows.trigger.portal.ac4': [...LISTEN_TOOLS, ...OFFER_TOOLS, 'memberships.progress.update'],
  'workflows.trigger.portal.ac5': [...LISTEN_TOOLS, ...OFFER_TOOLS, 'memberships.communities.create', 'memberships.communities.join'],
  'workflows.trigger.portal.ac6': [...LISTEN_TOOLS, ...OFFER_TOOLS, 'memberships.points.rules.update', 'memberships.communities.create', 'memberships.communities.join', 'memberships.posts.create'],
  'workflows.trigger.portal.ac7': [...LISTEN_TOOLS, ...OFFER_TOOLS, 'records.files.folders.create', 'memberships.portal.files.upload'],
};

export default {
  'workflows.trigger.portal.ac1': async ({ h, expect }) => {
    const starter = await course(h, expect, named('Starter'));
    const bundle = await offer(h, expect, named('Course bundle'), [{ kind: 'course', id: starter.id }]);
    const wf = await listening(h, expect, named('Course welcome'), trigger(W.TRIGGERS.offerGranted, { offerId: bundle.id }));
    await openPortal(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    await done(expect, rest(h, USER), M.EntitlementsGrant, { offerId: bundle.id, contactIds: [ada.contact.id] }, "Ada getting 'Course bundle'");
    await enrolled(h, expect, wf.id, ada.contact.id, "Ada enrolled in 'Course welcome'");
  },

  'workflows.trigger.portal.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Course welcome', trigger(W.TRIGGERS.offerGranted, {}));
  },

  'workflows.trigger.portal.ac3': async ({ h, expect }) => {
    const basics = await course(h, expect, named('Basics'));
    const text = await publishRefusedAfter(h, expect, named('Certificate'), trigger(W.TRIGGERS.courseCompleted, { courseId: basics.id }), async () => {
      await done(expect, rest(h, ADMIN), M.CoursesDelete, { id: basics.id }, "deleting the course 'Basics'");
    });
    expect.ok(/course/i.test(text), `the refusal names the trigger's course filter: ${text}`);
  },

  'workflows.trigger.portal.ac4': async ({ h, expect }) => {
    const basics = await course(h, expect, named('Basics'), ['Welcome', 'Last one']);
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: basics.id }]);
    const wf = await listening(h, expect, named('Certificate'), trigger(W.TRIGGERS.courseCompleted, { courseId: basics.id }));
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [gold.id] });
    for (const lesson of lessonsOf(basics)) await done(expect, ada.d, M.ProgressUpdate, { lessonId: lesson.id, completed: true }, `Ada completing '${lesson.name}'`);
    await enrolled(h, expect, wf.id, ada.contact.id, "Ada enrolled in 'Certificate' once she completes the last lesson");
  },

  'workflows.trigger.portal.ac5': async ({ h, expect }) => {
    const insiders = await community(h, expect, 'Insiders', { joinPolicy: 'open' });
    const wf = await listening(h, expect, named('Group welcome'), trigger(W.TRIGGERS.groupJoined, { groupId: insiders.id }));
    const ada = await member(h, expect, 'Ada Lovelace');
    await done(expect, ada.d, M.CommunitiesJoin, { id: insiders.id }, "Ada joining 'Insiders'");
    await enrolled(h, expect, wf.id, ada.contact.id, "Ada enrolled in 'Group welcome'");
  },

  'workflows.trigger.portal.ac6': async ({ h, expect }) => {
    await done(
      expect,
      rest(h, USER),
      M.PointsRulesUpdate,
      { post: 50, comment: 0, reactionReceived: 0, lessonCompleted: 0, quizPassed: 0, levels: [{ level: 2, points: 50 }, { level: 3, points: 100 }] },
      '50 points a post; level 2 at 50 points and level 3 at 100',
    );
    const insiders = await community(h, expect, 'Insiders', { joinPolicy: 'open' });
    const wf = await listening(h, expect, named('Level 3'), trigger(W.TRIGGERS.levelReached, { groupId: insiders.id, level: 3 }));
    const ada = await member(h, expect, 'Ada Lovelace');
    await done(expect, ada.d, M.CommunitiesJoin, { id: insiders.id }, "Ada joining 'Insiders'");
    const channel = insiders.channels[0]?.id ?? '';
    for (const n of [1, 2]) await done(expect, ada.d, M.PostsCreate, { channelId: channel, body: `Post ${n}`, acceptTerms: true }, `Ada's post ${n} in 'Insiders'`);
    await enrolled(h, expect, wf.id, ada.contact.id, "Ada enrolled in 'Level 3' once she reaches level 3");
    for (const n of [3, 4]) await done(expect, ada.d, M.PostsCreate, { channelId: channel, body: `Post ${n}`, acceptTerms: true }, `Ada's post ${n} in 'Insiders'`);
    await h.engine?.settle();
    expect.equal((await enrollmentsOf(h, expect, wf.id, ada.contact.id)).length, 1, 'Ada is enrolled once, however many points she earns after');
  },

  'workflows.trigger.portal.ac7': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    const folder = await done(expect, rest(h, USER), R.FileFolderCreate, { recordId: ada.contact.id, name: 'Uploads' }, "Ada's Uploads folder");
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { uploads: { folderId: folder.id, limitMb: 1 } }, 'letting Members upload to Uploads');
    await done(expect, rest(h, ADMIN), M.PortalPublish, {}, 'publishing the portal');
    const wf = await listening(h, expect, named('Document received'), trigger(W.TRIGGERS.portalFile, {}));
    const name = `${named('Lease')}.pdf`.replace(/\s+/g, '-');
    const uploaded = await done(expect, ada.d, M.PortalFilesUpload, { name, contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4 lease').toString('base64') }, 'Ada uploading a file in the Client portal');
    const e = await enrolled(h, expect, wf.id, ada.contact.id, "Ada enrolled in 'Document received'");
    await handed(h, expect, e.id, [uploaded.fileId], 'the uploaded file');
  },
} satisfies Bindings;
