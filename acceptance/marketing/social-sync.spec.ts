// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN,
  HOUR,
  M,
  SAM,
  after,
  asLacking,
  calendar,
  call,
  done,
  draft,
  fakeNetwork,
  fifteenMinutes,
  mentions,
  page,
  pass,
  postOf,
  refused,
  rest,
} from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.social.sync.ac1': ['social-accounts.connect', 'campaigns.list'],
  'marketing.social.sync.ac2': ['social-accounts.connect'],
  'marketing.social.sync.ac3': ['social-accounts.connect', 'social.posts.update', 'social.posts.get'],
  'marketing.social.sync.ac4': ['social-accounts.connect', 'social.posts.create', 'social.posts.publish'],
  'marketing.social.sync.ac5': ['social-accounts.connect', 'social.posts.get'],
  'marketing.social.sync.ac6': ['social-accounts.connect'],
};

async function captured(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], accountId: string, text: string, who = SAM, subAccount = 'Acme') {
  const listed = await done(expect, rest(h, who, subAccount), M.PostList, { accountId, limit: 200 }, "listing the page's posts");
  return listed.posts.filter((p) => p.text === text);
}

export default {
  'marketing.social.sync.ac1': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    fakeNetwork(h).postDirectly(ref, { text: 'Posted on the network itself.' });
    await fifteenMinutes(h);
    const found = await captured(h, expect, account.id, 'Posted on the network itself.');
    expect.equal(found.map((p) => [p.outside, p.status]), [[true, 'published']], 'it appears within 15 minutes as published outside the app');
    const cal = await calendar(h, expect, { from: after(h, -2 * HOUR), to: after(h, HOUR), accountId: account.id });
    expect.ok(cal.campaigns.some((c) => c.id === found[0]?.id && c.outside), "and on Acme's calendar");
  },

  'marketing.social.sync.ac2': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    fakeNetwork(h).postDirectly(ref, { text: 'Captured for the permission step.' });
    await fifteenMinutes(h);
    await asLacking(h, 'marketing', ['view'], async (d) => refused(expect, await call(d, M.PostList, { accountId: account.id }), 'forbidden', "listing Acme's posts"));
  },

  'marketing.social.sync.ac3': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    fakeNetwork(h).postDirectly(ref, { text: 'Made outside the app.' });
    await fifteenMinutes(h);
    const [post] = await captured(h, expect, account.id, 'Made outside the app.');
    if (!post) throw new Error('the post was not captured');
    const message = refused(expect, await call(rest(h, SAM), M.PostUpdate, { id: post.id, text: 'Edited here.' }), 'invalid_input', 'editing its text');
    mentions(expect, message, ['read-only'], 'posts made outside the app are read-only here');
    expect.equal((await postOf(h, expect, post.id)).text, 'Made outside the app.', 'nothing changes');
  },

  'marketing.social.sync.ac4': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Published from the app.' });
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    await pass(h, 60_000);
    await fifteenMinutes(h);
    expect.equal((await captured(h, expect, account.id, 'Published from the app.')).map((q) => q.id), [p.id], 'the calendar still holds one copy of it');
  },

  'marketing.social.sync.ac5': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const made = fakeNetwork(h).postDirectly(ref, { text: 'Soon deleted on the network.' });
    await fifteenMinutes(h);
    const [post] = await captured(h, expect, account.id, 'Soon deleted on the network.');
    if (!post) throw new Error('the post was not captured');
    fakeNetwork(h).removePost(ref, made.id);
    await fifteenMinutes(h);
    expect.equal((await postOf(h, expect, post.id)).status, 'removed', 'it shows as removed after the next sync');
  },

  'marketing.social.sync.ac6': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    fakeNetwork(h).postDirectly(ref, { text: 'Acme only, captured.' });
    await fifteenMinutes(h);
    const acme = await captured(h, expect, account.id, 'Acme only, captured.');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.PostList, { limit: 200 }, "listing Birch's posts");
    expect.ok(acme.length === 1 && !birch.posts.some((p) => p.id === acme[0]?.id), "none of Acme's posts appear in Birch's");
  },
} satisfies Bindings;
