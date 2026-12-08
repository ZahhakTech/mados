// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { HOUR, M, SAM, asLacking, attentionAbout, call, done, mentions, now, page, pass, refused, rest } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.social.rss.ac1': ['social-accounts.connect', 'social.posts.list'],
  'marketing.social.rss.ac2': ['social-accounts.connect'],
  'marketing.social.rss.ac3': ['social-accounts.connect', 'social.feeds.list'],
  'marketing.social.rss.ac4': ['social-accounts.connect', 'social.posts.list'],
  'marketing.social.rss.ac5': ['social-accounts.connect', 'social.feeds.list'],
  'marketing.social.rss.ac6': ['social-accounts.connect', 'needs-attention.list'],
};

interface Item { key: string; title: string; date: string }
let hosts = 0;

function feed(h: Parameters<typeof rest>[0]): { url: string; items: Item[]; host: string } {
  const host = `blog-${now(h).toString(36)}-${++hosts}.example`;
  const items: Item[] = [];
  h.fakes.http.serve(host, () => ({
    status: 200,
    headers: { 'content-type': 'application/rss+xml' },
    body:
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Acme blog</title><link>https://${host}</link>` +
      items.map((i) => `<item><guid>${i.key}</guid><title>${i.title}</title><link>https://${host}/${i.key}</link><pubDate>${i.date}</pubDate></item>`).join('') +
      '</channel></rss>',
  }));
  return { url: `https://${host}/feed.xml`, items, host };
}

const item = (key: string, title: string, at: number): Item => ({ key, title, date: new Date(at).toUTCString() });

function slots(h: Parameters<typeof rest>[0]) {
  const today = new Date(now(h)).getUTCDay();
  return [{ weekday: (today + 1) % 7, time: '10:00' }, { weekday: (today + 2) % 7, time: '10:00' }];
}

export default {
  'marketing.social.rss.ac1': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const f = feed(h);
    f.items.push(item('old', 'An old post', now(h) - 3 * 86_400_000));
    await done(expect, rest(h, SAM), M.FeedCreate, { url: f.url, accountIds: [account.id], mode: 'schedule', slots: slots(h) }, "linking the feed to Acme's page, set to schedule");
    f.items.push(item('spring', 'Spring menu is here', now(h)), item('summer', 'Summer hours', now(h)));
    await pass(h, HOUR + 60_000);
    const posts = (await done(expect, rest(h, SAM), M.PostList, { accountId: account.id, limit: 50 }, "listing the page's posts")).posts;
    expect.equal(posts.length, 2, '2 posts are made, the old item not posted');
    for (const [key, title] of [['spring', 'Spring menu is here'], ['summer', 'Summer hours']] as const) {
      const p = posts.find((x) => x.text.includes(title));
      expect.ok(p !== undefined && p.status === 'scheduled' && (p.text.includes(`/${key}`) || (p.link ?? '').includes(`/${key}`)), `'${title}' is scheduled with its title and link (${JSON.stringify(p)})`);
    }
    const times = posts.map((p) => p.scheduledAt).sort();
    expect.ok(times[0] !== times[1], 'at the next free slots, one each');
  },

  'marketing.social.rss.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const f = feed(h);
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.FeedCreate, { url: f.url, accountIds: [account.id] }), 'forbidden', "linking the feed to Acme's page"));
  },

  'marketing.social.rss.ac3': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const host = `site-${now(h).toString(36)}.example`;
    h.fakes.http.route(host, [{ status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><html><head><title>Acme</title></head><body><h1>Welcome</h1></body></html>' }]);
    const before = (await done(expect, rest(h, SAM), M.FeedList, {}, 'listing feeds')).feeds.length;
    const message = refused(expect, await call(rest(h, SAM), M.FeedCreate, { url: `https://${host}/`, accountIds: [account.id] }), 'invalid_input', 'adding a web page', 'url');
    mentions(expect, message, ['feed'], 'it says it is not a feed');
    expect.equal((await done(expect, rest(h, SAM), M.FeedList, {}, 'listing feeds again')).feeds.length, before, 'nothing is saved');
  },

  'marketing.social.rss.ac4': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const f = feed(h);
    await done(expect, rest(h, SAM), M.FeedCreate, { url: f.url, accountIds: [account.id], mode: 'draft' }, 'linking the feed as drafts');
    const posted = item('weekly', 'Our weekly news', now(h));
    f.items.push(posted);
    await pass(h, HOUR + 60_000);
    const count = async () => (await done(expect, rest(h, SAM), M.PostList, { accountId: account.id, limit: 50 }, "listing the page's posts")).posts.filter((p) => p.text.includes('Our weekly news')).length;
    expect.equal(await count(), 1, 'the item was posted');
    posted.date = new Date(now(h) + 60_000).toUTCString();
    await pass(h, HOUR + 60_000);
    expect.equal(await count(), 1, 'republished with a new date, no second post is made');
  },

  'marketing.social.rss.ac5': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const host = `intranet-${now(h).toString(36)}.example`;
    h.fakes.http.resolve(host, '10.0.0.5');
    h.fakes.http.route('10.0.0.5', [{ status: 200, headers: { 'content-type': 'application/rss+xml' }, body: '<rss version="2.0"><channel><title>Inside</title></channel></rss>' }]);
    const mark = h.fakes.http.requests.length;
    refused(expect, await call(rest(h, SAM), M.FeedCreate, { url: `https://${host}/feed.xml`, accountIds: [account.id] }), 'invalid_input', 'adding a feed on a private address', 'url');
    expect.equal(h.fakes.http.requests.slice(mark).filter((r) => r.address === '10.0.0.5').length, 0, 'nothing is fetched from that address');
  },

  'marketing.social.rss.ac6': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const f = feed(h);
    const made = await done(expect, rest(h, SAM), M.FeedCreate, { url: f.url, accountIds: [account.id], mode: 'draft' }, 'linking the feed');
    h.fakes.http.serve(f.host, () => ({ status: 503, body: 'down' }));
    for (let hour = 0; hour < 26; hour++) await pass(h, HOUR);
    const items = await attentionAbout(h, expect, ['feed'], SAM);
    const mine = items.find((i) => JSON.stringify(i).includes(made.id) || JSON.stringify(i).includes(f.host));
    expect.ok(mine !== undefined, `the feed is listed in Needs attention (${JSON.stringify(items.map((i) => i.title))})`);
    expect.ok(/503|down|fail|error/i.test(`${mine?.detail ?? ''} ${mine?.title ?? ''}`), 'with its error');
    expect.ok(/social\.feeds\.(update|delete)/.test(mine?.fix.tool ?? ''), 'and a way to fix or remove it');
  },
} satisfies Bindings;
