// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, O, OWNER, R, T, VIEW_ONLY, ada, call, done, forbidden, getContact, loggedBy, mentions, notFound, opportunity, pipeline, project, refused, rest, task, undoLast, userId, withRole,
} from '../_support/crm.ts';

export const uses: BindingFile['uses'] = {
  'records.follower.manage.ac1': ['contacts.get', 'contacts.list', 'contacts.create'],
  'records.follower.manage.ac2': ['contacts.get', 'contacts.create'],
  'records.follower.manage.ac3': ['contacts.get', 'contacts.create'],
  'records.follower.manage.ac4': ['contacts.get', 'contacts.create'],
  'records.follower.manage.ac5': ['contacts.get', 'activity-log.undo', 'contacts.create'],
  'records.follower.manage.ac6': ['contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.get'],
  'records.follower.manage.ac7': ['projects.create', 'projects.get', 'tasks.create', 'tasks.get', 'tasks.list'],
};


export default {
  'records.follower.manage.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      const added = await done(expect, d, R.FollowersAdd, { recordId: a.id, userIds: [userId(h, 'Kim')] }, `adding Kim over ${d.surface}`);
      expect.equal(added.followerIds, [userId(h, 'Kim')], 'Kim is listed as a follower');
      await loggedBy(h, expect, a.id, 'Sam', 'adding a follower');
      const following = await done(
        expect,
        rest(h, 'Kim'),
        C.ContactList,
        { filter: { field: 'followerIds', op: 'is', value: userId(h, 'Kim') } },
        "Kim's following filter",
      );
      expect.ok(following.contacts.some((c) => c.id === a.id), "Ada shows in Kim's 'following' filter");
    }
  },
  'records.follower.manage.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const kim = rest(h, 'Kim');
      await notFound(expect, kim, a.id, 'before Kim follows Ada');
      await done(expect, rest(h, ADMIN), R.FollowersAdd, { recordId: a.id, userIds: [userId(h, 'Kim')] }, 'making Kim a follower');
      await getContact(expect, kim, a.id, 'while Kim follows Ada');
      await done(expect, rest(h, ADMIN), R.FollowersRemove, { recordId: a.id, userIds: [userId(h, 'Kim')] }, 'removing Kim');
      await notFound(expect, kim, a.id, 'after Kim is removed');
    });
  },
  'records.follower.manage.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.FollowersAdd, { recordId: a.id, userIds: [userId(h, 'Kim')] }), `over ${d.surface}`);
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).followerIds, [], 'Ada has no followers');
  },
  'records.follower.manage.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), R.FollowersAdd, { recordId: a.id, userIds: [userId(h, 'Lee')] }), 'invalid_input', 'adding Lee', 'userIds');
    mentions(expect, message, ['Lee'], 'the error names Lee');
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).followerIds, [], 'nothing changes');
  },
  'records.follower.manage.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, R.FollowersAdd, { recordId: a.id, userIds: [userId(h, 'Kim')] }, 'adding Kim');
    await done(expect, sam, R.FollowersRemove, { recordId: a.id, userIds: [userId(h, 'Kim')] }, 'removing Kim');
    await undoLast(h, expect, sam, a.id, 'undoing the removal');
    expect.equal((await getContact(expect, sam, a.id)).followerIds, [userId(h, 'Kim')], 'Kim follows Ada again');
  },
  'records.follower.manage.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: 'Ada website', contactId: a.id, ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const kim = rest(h, 'Kim');
      expect.refused(await call(kim, O.OpportunityGet, { id: deal.id }), 'not_found', "Kim cannot see 'Ada website' before");
      await done(expect, rest(h, ADMIN), R.FollowersAdd, { recordId: deal.id, userIds: [userId(h, 'Kim')] }, "making Kim a follower of 'Ada website'");
      expect.equal((await done(expect, kim, O.OpportunityGet, { id: deal.id }, "Kim opens 'Ada website'")).id, deal.id, "Kim can open 'Ada website' at once");
    });
  },
  'records.follower.manage.ac7': async ({ h, expect }) => {
    const site = await project(h, expect, 'Website rebuild', { ownerId: userId(h, 'Sam') });
    const tasks = [
      await task(h, expect, 'Wireframes', { projectId: site.id, assigneeIds: [userId(h, 'Sam')] }),
      await task(h, expect, 'Copy', { projectId: site.id, assigneeIds: [userId(h, 'Sam')] }),
    ];
    const byProject = async (who: string) => (await done(expect, rest(h, who), T.TaskList, { projectId: site.id }, `${who} lists the Project's Tasks`)).tasks.map((t) => t.id).sort();
    expect.equal(await byProject(OWNER), tasks.map((t) => t.id).sort(), 'the Project holds both Tasks');
    await withRole(h, 'Kim', 'assigned', async () => {
      const kim = rest(h, 'Kim');
      expect.refused(await call(kim, T.ProjectGet, { id: site.id }), 'not_found', 'Kim cannot see the Project before');
      await done(expect, rest(h, ADMIN), R.FollowersAdd, { recordId: site.id, userIds: [userId(h, 'Kim')] }, "making Kim a follower of 'Website rebuild'");
      expect.equal((await done(expect, kim, T.ProjectGet, { id: site.id }, 'Kim opens the Project')).id, site.id, 'Kim sees the Project');
      expect.equal(await byProject('Kim'), tasks.map((t) => t.id).sort(), 'and its Tasks');
      for (const t of tasks) await done(expect, kim, T.TaskGet, { id: t.id }, `Kim opens the Task ${t.title}`);
    });
  },
} satisfies Bindings;
