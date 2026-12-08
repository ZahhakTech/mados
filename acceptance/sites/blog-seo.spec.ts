// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { S, USER, VIEW_ONLY, acmeNews, addressOf, asKim, call, done, forbiddenEach, mentions, open, post, refused, rest } from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.projects.publish', 'sites.blog.posts.create', 'sites.blog.posts.publish', 'sites.blog.posts.get'];

export const uses: BindingFile['uses'] = {
  'sites.blog.seo.ac1': BASE,
  'sites.blog.seo.ac2': BASE,
  'sites.blog.seo.ac3': BASE,
  'sites.blog.seo.ac4': BASE,
  'sites.blog.seo.ac5': BASE,
};

const ORIGINAL = 'https://boots-magazine.example/spring-care';

export default {
  'sites.blog.seo.ac1': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    const written = await post(h, expect, blog, 'Spring care', { author: 'Sam' });
    await done(expect, rest(h, USER), S.PostUpdate, { id: written.id, slug: `spring-care-${Date.now()}`, description: 'How to care for boots in spring.', canonical: ORIGINAL }, 'setting the slug, description and canonical address');
    const live = await done(expect, rest(h, USER), S.PostPublish, { id: written.id }, 'publishing it');
    const html = (await open(h, live.url ?? '')).body;
    expect.ok(new RegExp(`<link[^>]+rel=["']canonical["'][^>]+href=["']${ORIGINAL.replace(/[.]/g, '\\.')}["']`).test(html), 'the canonical tag points where it first appeared');
    const article = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => JSON.parse(m[1] ?? '{}') as Record<string, unknown>).find((x) => /Article/.test(String(x['@type'])));
    expect.ok(article !== undefined && JSON.stringify(article['author'] ?? '').includes('Sam') && typeof article['datePublished'] === 'string' && typeof article['dateModified'] === 'string', 'with article markup naming the author and dates');
  },
  'sites.blog.seo.ac2': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    const written = await post(h, expect, blog, 'Spring care');
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.PostUpdate, { id: written.id, slug: 'boot-care' }), 'changing its slug'));
  },
  'sites.blog.seo.ac3': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    await post(h, expect, blog, 'Older post', { slug: 'spring-care' });
    const written = await post(h, expect, blog, 'Spring care', { slug: 'spring-care-draft' });
    const message = refused(expect, await call(rest(h, USER), S.PostUpdate, { id: written.id, slug: 'spring-care' }), 'invalid_input', 'a slug another post uses', 'slug');
    mentions(expect, message, ['already'], 'the slug is already used on this blog');
  },
  'sites.blog.seo.ac4': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    const written = await post(h, expect, blog, 'Spring care', { slug: 'spring-care' });
    await done(expect, rest(h, USER), S.PostPublish, { id: written.id }, 'publishing it');
    await done(expect, rest(h, USER), S.PostUpdate, { id: written.id, slug: 'boot-care' }, 'changing the slug');
    await done(expect, rest(h, USER), S.PostPublish, { id: written.id }, 'publishing again');
    const old = await open(h, addressOf(blog, '/blog/spring-care'));
    expect.ok(old.status === 301 || old.status === 308, `/blog/spring-care redirects permanently (${old.status})`);
    expect.ok((old.response.headers.get('location') ?? '').endsWith('/blog/boot-care'), 'to /blog/boot-care');
  },
  'sites.blog.seo.ac5': async ({ h, expect }) => {
    const blog = await acmeNews(h, expect);
    const written = await post(h, expect, blog, 'Spring care');
    const read = await done(expect, rest(h, USER), S.PostGet, { id: written.id }, 'opening its SEO checks');
    expect.ok(read.checks.some((c) => /description/i.test(`${c.kind} ${c.message}`)), 'the checks flag the missing description');
    expect.equal((await done(expect, rest(h, USER), S.PostPublish, { id: written.id }, 'publishing it')).status, 'published', 'publishing still works');
  },
} satisfies Bindings;
