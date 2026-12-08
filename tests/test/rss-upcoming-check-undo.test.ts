// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { entryOf, ok, OWNER, rest } from './attack-account.ts';

it('a renamed daily digest keeps its overdue check when staff restore its name', async () => {
  let now = Date.parse('2027-02-03T07:40:00Z');
  const h = await boot({ now: () => now });
  try {
    const operator = rest(h, OWNER, 'Acme');
    const host = 'garden-news.example';
    let requests = 0;
    h.fakes.http.serve(host, () => {
      requests++;
      return { status: 200, headers: { 'content-type': 'application/rss+xml' }, body: '<rss version="2.0"><channel><title>Garden news</title><link>https://garden-news.example</link></channel></rss>' };
    });
    const draft = ok<{ id: string }>(await operator.call('email-templates.create', {
      name: 'Market news', subject: 'This week at the market', document: [{ type: 'text', props: { text: '{{rss.items}}' } }],
    }), 'save a digest template');
    const channel = ok<{ id: string; nextCheckAt: string }>(await operator.call('email-campaigns.rss.create', {
      name: 'Daily market bulletin', feedUrl: 'https://' + host + '/rss', templateId: draft.id,
      purpose: 'informational:market', audience: { tags: ['market-bulletin-subscribers'] }, mode: 'digest', schedule: { every: 'day', time: '09:00' },
    }), 'schedule the daily feed');
    const renamed = entryOf(await operator.call('email-campaigns.rss.update', { id: channel.id, name: 'Weekly display name' }), 'change the newsletter name');
    now = Date.parse(channel.nextCheckAt) + 5 * 60_000;
    ok(await operator.call('activity-log.undo', { entryId: renamed }), 'restore the newsletter name while the worker is offline');
    const state = ok<{ name: string; nextCheckAt: string }>(await operator.call('email-campaigns.rss.get', { id: channel.id }), 'read the scheduled digest');
    expect(state).toMatchObject({ name: 'Daily market bulletin', nextCheckAt: channel.nextCheckAt });
    expect(requests).toBe(1);
    expect(h.fakes.email.sent).toHaveLength(0);
  } finally { await h.close(); }
}, 120_000);

it('the first hourly check still picks up a short-lived feed item after an unrelated format Undo', async () => {
  const h = await boot({ engine: true, now: () => Date.parse('2027-02-03T08:00:00Z') });
  try {
    const staff = rest(h, OWNER, 'Acme');
    const social = h.fakes.marketing.social.account();
    const { accounts } = ok<{ accounts: { id: string }[] }>(await staff.call('social-accounts.connect', { network: 'fake-social', code: social.code }), 'attach the local social page');
    const account = accounts[0];
    if (!account) throw new Error('Expected a test social page');
    let item = '';
    h.fakes.http.serve('garden-classes.example', () => ({
      status: 200, headers: { 'content-type': 'application/rss+xml' },
      body: '<rss version="2.0"><channel><title>Classes</title><link>https://garden-classes.example</link>' + item + '</channel></rss>',
    }));
    const feed = ok<{ id: string }>(await staff.call('social.feeds.create', { url: 'https://garden-classes.example/rss', accountIds: [account.id], mode: 'draft' }), 'save the hourly draft feed');
    await h.clock.advance(50 * 60_000);
    const edit = entryOf(await staff.call('social.feeds.update', { id: feed.id, format: 'Events: {{title}} {{link}}' }), 'edit the format');
    ok(await staff.call('activity-log.undo', { entryId: edit }), 'restore the original format');
    item = '<item><guid>seed-class-1</guid><title>Seed saving workshop</title><link>https://garden-classes.example/workshop</link></item>';
    await h.clock.advance(11 * 60_000);
    item = '';
    await h.clock.advance(60 * 60_000);
    const { posts } = ok<{ posts: { text: string; status: string }[] }>(await staff.call('social.posts.list', { accountId: account.id }), 'read the saved drafts');
    expect(posts.filter(post => post.text.includes('Seed saving workshop')).map(post => post.status)).toEqual(['draft']);
  } finally { await h.close(); }
}, 120_000);
