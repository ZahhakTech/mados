// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, fresh } from '../_support/messaging.ts';
import { ADMIN, call, done, forbidden, refused, rest, undoLast } from '../_support/steps.ts';
import { H, article, centreOf, visitor } from './helpers.ts';

const WRITE = ['help-articles.create'];

export const uses: BindingFile['uses'] = {
  'helpdesk.centre.public.ac1': [...WRITE],
  'helpdesk.centre.public.ac2': [...WRITE],
  'helpdesk.centre.public.ac4': [...WRITE, 'help-articles.update'],
  'helpdesk.centre.public.ac5': [...WRITE, 'help-articles.list'],
  'helpdesk.centre.public.ac6': [...WRITE],
  'helpdesk.centre.public.ac7': ['activity-log.undo'],
};

export default {
  'helpdesk.centre.public.ac1': async ({ h, expect }) => {
    const centre = await centreOf(h, expect);
    const published = await article(h, expect, 'How to return an item', { category: 'Orders' });
    const draft = await article(h, expect, 'Refund rules', { category: 'Orders', draft: true });
    const home = await done(expect, visitor(h), H.HelpCentreHome, { centre: centre.slug }, 'opening the help centre');
    const orders = home.categories.find((c) => c.name === 'Orders');
    expect.ok(orders?.articles.some((a) => a.slug === published.slug && a.title === published.title), "'Orders' holds 'How to return an item'");
    expect.ok(!JSON.stringify(home).includes(draft.title), "nothing of 'Refund rules' shows");
  },

  'helpdesk.centre.public.ac2': async ({ h, expect }) => {
    const centre = await centreOf(h, expect);
    const words = `Pack it in its box ${fresh('and bring it back')}`;
    const published = await article(h, expect, 'How to return an item', { body: `<p>${words}</p>` });
    const found = await done(expect, visitor(h), H.HelpCentreHome, { centre: centre.slug, query: 'return' }, "searching for 'return'");
    const hit = found.results?.find((a) => a.slug === published.slug);
    expect.ok(hit, `'How to return an item' is found, got ${JSON.stringify(found.results)}`);
    const page = await done(expect, visitor(h), H.HelpCentreArticleGet, { centre: centre.slug, article: hit?.slug ?? '' }, 'opening the article');
    expect.equal(page.title, published.title, 'it opens on its own page');
    expect.ok(page.body.includes(words), 'with its text');
  },

  'helpdesk.centre.public.ac3': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, USER), H.HelpCentreUpdate, { public: false }), 'a User without manage settings in the help centre makes it private');
    expect.equal((await centreOf(h, expect)).public, true, 'it stays public');
  },

  'helpdesk.centre.public.ac4': async ({ h, expect }) => {
    const centre = await centreOf(h, expect);
    const published = await article(h, expect, 'How to return an item');
    await done(expect, rest(h, ADMIN), H.HelpArticleUpdate, { id: published.id, status: 'draft' }, 'unpublishing the article');
    const opened = await call(visitor(h), H.HelpCentreArticleGet, { centre: centre.slug, article: published.slug ?? '' });
    refused(expect, opened, 'not_found', 'opening its old link');
    const home = await done(expect, visitor(h), H.HelpCentreHome, { centre: centre.slug, query: 'return' }, 'the help centre after the unpublish');
    expect.ok(!JSON.stringify(home).includes(published.title), 'nothing of the article shows');
  },

  'helpdesk.centre.public.ac5': async ({ h, expect }) => {
    const centre = await centreOf(h, expect);
    const published = await article(h, expect, 'How to return an item');
    const admin = rest(h, ADMIN);
    await done(expect, admin, H.HelpCentreUpdate, { public: false }, 'making the help centre private');
    try {
      refused(expect, await call(visitor(h), H.HelpCentreHome, { centre: centre.slug }), 'not_found', 'a visitor opens the private help centre');
      refused(expect, await call(visitor(h), H.HelpCentreArticleGet, { centre: centre.slug, article: published.slug ?? '' }), 'not_found', 'a visitor opens the article');
      const listed = await done(expect, rest(h, USER), H.HelpArticleList, { status: 'published', limit: 200 }, 'Sam lists published articles');
      expect.ok(listed.articles.some((a) => a.id === published.id), 'Users still see the article listed');
    } finally {
      await done(expect, admin, H.HelpCentreUpdate, { public: true }, 'making the help centre public again for the next steps');
    }
  },

  'helpdesk.centre.public.ac6': async ({ h, expect }) => {
    const published = await article(h, expect, 'How to return an item');
    const birch = await centreOf(h, expect, 'Birch');
    const found = await done(expect, visitor(h, 'Birch'), H.HelpCentreHome, { centre: birch.slug, query: 'return' }, "searching Birch's help centre for 'return'");
    expect.ok(!JSON.stringify(found).includes(published.title), "nothing of Acme's is found");
    refused(expect, await call(visitor(h, 'Birch'), H.HelpCentreArticleGet, { centre: birch.slug, article: published.slug ?? '' }), 'not_found', "opening Acme's article address on Birch's help centre");
  },

  'helpdesk.centre.public.ac7': async ({ h, expect }) => {
    const before = await centreOf(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, H.HelpCentreUpdate, { name: fresh('Acme help') }, "renaming the help centre 'Acme help'");
    await undoLast(h, expect, admin, before.id, 'undoing the rename');
    expect.equal((await centreOf(h, expect)).name, before.name, 'the help centre has its old name');
    const home = await done(expect, visitor(h), H.HelpCentreHome, { centre: before.slug }, 'opening the help centre');
    expect.equal(home.name, before.name, 'on its home page too');
  },
} satisfies Bindings;
