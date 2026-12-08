// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { waits } from '../_support/platform.ts';
import {
  ADMIN,
  BIRCH_ADMIN,
  HOUR,
  M,
  SAM,
  after,
  asLacking,
  assistantOf,
  attentionAbout,
  call,
  connectPages,
  done,
  draft,
  entries,
  fakeNetwork,
  fifteenMinutes,
  logText,
  mentions,
  page,
  pass,
  postOf,
  refused,
  rest,
  sentTo,
} from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.social.connect.ac1': ['social-accounts.list'],
  'marketing.social.connect.ac2': ['social-accounts.list'],
  'marketing.social.connect.ac3': ['social-accounts.list'],
  'marketing.social.connect.ac4': ['social.posts.create', 'social.posts.schedule', 'social.posts.get', 'needs-attention.list'],
  'marketing.social.connect.ac5': ['social.posts.create'],
  'marketing.social.connect.ac6': ['social.posts.create'],
  'marketing.social.connect.ac7': ['social-accounts.list'],
};

const accountCount = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) => (await done(expect, rest(h, ADMIN), M.AccountList, {}, 'listing social accounts')).accounts.length;

export default {
  'marketing.social.connect.ac1': async ({ h, expect }) => {
    const fake = fakeNetwork(h);
    const refs = [fake.account({ name: 'Acme Bakery' }).ref, fake.account({ name: 'Acme Cafe' }).ref];
    const out = await done(expect, rest(h, ADMIN), M.AccountConnect, { network: 'fake-social', code: fake.approve(refs).code }, 'connecting two pages');
    expect.equal(out.accounts.map((a) => [a.name, a.status]), [['Acme Bakery', 'connected'], ['Acme Cafe', 'connected']], 'two Channel accounts appear, ready for posting');
    for (const a of out.accounts) expect.ok((await entries(h, a.id)).length >= 1, `the Activity log records ${a.name}`);
    expect.ok(!JSON.stringify(out).includes('stok-'), 'no response holds an access token');
    expect.ok(!(await logText(h, out.accounts.map((a) => a.id))).includes('stok-'), 'no log entry holds an access token');
  },

  'marketing.social.connect.ac2': async ({ h, expect }) => {
    const before = await accountCount(h, expect);
    const fake = fakeNetwork(h);
    const { code } = fake.account();
    await asLacking(h, 'marketing', ['manage-settings'], async (d) => refused(expect, await call(d, M.AccountConnect, { network: 'fake-social', code }), 'forbidden', 'connecting a page'));
    expect.equal(await accountCount(h, expect), before, 'nothing is saved');
  },

  'marketing.social.connect.ac3': async ({ h, expect }) => {
    const before = await accountCount(h, expect);
    const { code } = fakeNetwork(h).account({ rights: ['read'] });
    const message = refused(expect, await call(rest(h, ADMIN), M.AccountConnect, { network: 'fake-social', code }), 'invalid_input', 'finishing the connection', 'code');
    mentions(expect, message, ['publish'], 'the refusal names the missing posting right');
    expect.equal(await accountCount(h, expect), before, 'nothing is saved');
  },

  'marketing.social.connect.ac4': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const posts = [];
    for (const [i, hours] of [2, 3, 4].entries()) {
      const p = await draft(h, expect, { accountIds: [account.id], text: `Scheduled post ${i + 1}.` });
      await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: after(h, hours * HOUR) }, `scheduling post ${i + 1}`);
      posts.push(p.id);
    }
    fakeNetwork(h).revoke(ref);
    await fifteenMinutes(h);
    const items = await attentionAbout(h, expect, [account.name]);
    expect.ok(items.some((i) => i.fix.tool === 'social-accounts.connect'), `Needs attention lists the page with a reconnect link (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
    await pass(h, 5 * HOUR);
    expect.equal(sentTo(h, ref).length, 0, 'the 3 posts are not attempted');
    for (const id of posts) {
      const p = await postOf(h, expect, id);
      expect.ok(p.targets.every((t) => t.status === 'waiting-reconnect'), `each waits for the page (${JSON.stringify(p.targets)})`);
    }
    await done(expect, rest(h, ADMIN), M.AccountConnect, { network: 'fake-social', code: fakeNetwork(h).approve([ref]).code }, 'connecting the page again');
    await pass(h, 60_000);
    expect.equal(sentTo(h, ref).length, 3, 'once it is reconnected, the 3 posts go');
  },

  'marketing.social.connect.ac5': async ({ h, expect }) => {
    const { accounts } = await connectPages(h, expect, 3);
    const group = await done(expect, rest(h, ADMIN), M.GroupUpdate, { name: 'all pages', accountIds: accounts.map((a) => a.id) }, "grouping them as 'all pages'");
    const p = await draft(h, expect, { groupId: group.id, text: 'For every page.' });
    expect.equal([...p.accountIds].sort(), accounts.map((a) => a.id).sort(), 'the post has all three Channel accounts');
  },

  'marketing.social.connect.ac6': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.PostCreate, { accountIds: [account.id], text: 'From Birch.' }), 'not_found', "Birch's Admin adding Acme's page to a Birch post");
  },

  'marketing.social.connect.ac7': async ({ h, expect }) => {
    const before = await accountCount(h, expect);
    const { driver } = assistantOf(h, ADMIN);
    const asked = await done(expect, driver, M.AccountConnect, { network: 'fake-social' }, 'the assistant asking to connect a page');
    expect.ok(asked.signInUrl !== null && asked.accounts.length === 0, 'it gets a link for a person to finish the network\'s sign-in');
    waits(expect, await call(driver, M.AccountConnect, { network: 'fake-social', code: fakeNetwork(h).account().code }), 'the assistant finishing the sign-in itself');
    expect.equal(await accountCount(h, expect), before, 'no account is connected until a person does');
  },
} satisfies Bindings;
