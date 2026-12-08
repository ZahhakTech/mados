// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { DAY, S, USER, VIEW_ONLY, acmeNews, addressOf, asKim, call, done, forbiddenEach, open, post, rest } from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.projects.publish', 'sites.blog.posts.create', 'sites.blog.posts.publish', 'sites.blog.posts.update'];

export const uses: BindingFile['uses'] = {
  'sites.blog.rss.ac1': BASE,
  'sites.blog.rss.ac2': BASE,
  'sites.blog.rss.ac3': BASE,
  'sites.blog.rss.ac4': BASE,
};

const items = (xml: string): string[] => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1] ?? '');

export default {
  'sites.blog.rss.ac1': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    for (let i = 1; i <= 12; i++) {
      const written = await post(h, expect, blog, `Tip number ${i}`);
      await done(expect, rest(h, USER), S.PostUpdate, { id: written.id, description: `Summary of tip ${i}`, image: `https://cdn.acme.example/tip-${i}.png` }, 'adding a summary and image');
      await done(expect, rest(h, USER), S.PostPublish, { id: written.id }, `publishing tip ${i}`);
    }
    const feed = await open(h, addressOf(blog, '/feed'));
    expect.ok(/xml/.test(feed.response.headers.get('content-type') ?? '') && /<rss[^>]+version=["']2\.0["']/.test(feed.body), 'it gets a valid RSS feed');
    const all = items(feed.body);
    expect.ok(all.length > 0 && all.every((x) => /<title>/.test(x) && /<description>/.test(x) && /<pubDate>/.test(x) && /(enclosure|media:content)/.test(x)), 'of the latest posts with titles, summaries, images and dates');
    expect.ok(feed.body.includes('Tip number 12'), 'the newest included');
  },
  'sites.blog.rss.ac2': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    const live = await post(h, expect, blog, 'Published tip');
    await done(expect, rest(h, USER), S.PostPublish, { id: live.id }, 'publishing one');
    const later = await post(h, expect, blog, 'Tomorrow tip');
    await done(expect, rest(h, USER), S.PostPublish, { id: later.id, at: new Date(h.clock.now() + DAY).toISOString() }, 'scheduling one for tomorrow');
    await post(h, expect, blog, 'Draft tip');
    const body = (await open(h, addressOf(blog, '/feed'))).body;
    expect.ok(body.includes('Published tip') && !body.includes('Tomorrow tip') && !body.includes('Draft tip'), 'neither post is in the feed until it publishes');
  },
  'sites.blog.rss.ac3': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FeedUpdate, { projectId: blog.id, on: false }), 'switching the feed off'));
    expect.equal((await done(expect, rest(h, USER), S.FeedGet, { projectId: blog.id }, 'reading the feed setting')).on, true, 'the feed stays on');
  },
  'sites.blog.rss.ac4': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    expect.equal((await open(h, addressOf(blog, '/feed/category/nope'))).status, 404, '/feed/category/nope answers not found');
  },
} satisfies Bindings;
