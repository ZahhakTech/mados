// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, fresh } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, call, done, forbidden, lastEntry, loggedBy, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { CENTRE_TOOLS, H, article, centreOf, lacking, visitor } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'helpdesk.article.write.ac4': [...CENTRE_TOOLS],
  'helpdesk.article.write.ac5': ['activity-log.undo'],
};

export default {
  'helpdesk.article.write.ac1': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const title = fresh('How to return an item');
    const draft = await done(expect, admin, H.HelpArticleCreate, { title, body: '<p>Bring it back within 30 days.</p>', category: 'Orders' }, 'writing the article');
    expect.equal({ status: draft.status, url: draft.url }, { status: 'draft', url: null }, 'it starts as a draft, with no public link');
    await done(expect, admin, H.HelpArticleUpdate, { id: draft.id, status: 'published' }, 'publishing it');
    const listed = await done(expect, admin, H.HelpArticleList, { status: 'published', category: 'Orders', limit: 200 }, "listing published articles under 'Orders'");
    const found = listed.articles.find((a) => a.id === draft.id);
    expect.ok(found, "the article is listed as published under 'Orders'");
    expect.equal({ title: found?.title, category: found?.category, status: found?.status }, { title, category: 'Orders', status: 'published' }, 'with its title and category');
    expect.ok(typeof found?.url === 'string' && found.url.startsWith('http'), `with a public link, got ${String(found?.url)}`);
    await loggedBy(h, expect, draft.id, ADMIN, 'publishing the article');
  },

  'helpdesk.article.write.ac2': async ({ h, expect }) => {
    const title = fresh('Shipping times');
    await withRole(h, USER, lacking('help-centre', ['create']), async () => {
      forbidden(expect, await call(rest(h, USER), H.HelpArticleCreate, { title }), 'writing an article without create in the help centre');
    });
    const found = await done(expect, rest(h, ADMIN), H.HelpArticleList, { query: title }, 'searching for the article');
    expect.equal(found.articles.filter((a) => a.title === title).length, 0, 'nothing is stored');
  },

  'helpdesk.article.write.ac3': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const untitled = await done(expect, admin, H.HelpArticleCreate, { body: '<p>Notes for later.</p>' }, 'a draft with no title');
    refused(expect, await call(admin, H.HelpArticleUpdate, { id: untitled.id, status: 'published' }), 'invalid_input', 'publishing a draft with no title', 'title');
    expect.equal((await done(expect, admin, H.HelpArticleGet, { id: untitled.id }, 'reading the draft')).status, 'draft', 'it stays a draft');
  },

  'helpdesk.article.write.ac4': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const published = await article(h, expect, 'How to return an item');
    const renamed = fresh('Returns and exchanges');
    const after = await done(expect, admin, H.HelpArticleUpdate, { id: published.id, title: renamed }, "renaming it 'Returns and exchanges'");
    expect.equal({ slug: after.slug, url: after.url }, { slug: published.slug, url: published.url }, 'its link stays the same');
    const centre = await centreOf(h, expect);
    const page = await done(expect, visitor(h), H.HelpCentreArticleGet, { centre: centre.slug, article: published.slug ?? '' }, 'opening the old link');
    expect.equal(page.title, renamed, 'it opens under the new title');
  },

  'helpdesk.article.write.ac5': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const published = await article(h, expect, 'How to return an item');
    await done(expect, admin, H.HelpArticleDelete, { id: published.id }, 'deleting the article');
    refused(expect, await call(admin, H.HelpArticleGet, { id: published.id }), 'not_found', 'the article is in the trash');
    await undoLast(h, expect, admin, published.id, 'undoing the delete');
    const back = await done(expect, admin, H.HelpArticleGet, { id: published.id }, 'reading the article');
    expect.equal({ status: back.status, url: back.url, deletedAt: back.deletedAt }, { status: 'published', url: published.url, deletedAt: null }, 'the article is back, published at the same link');
  },

  'helpdesk.article.write.ac6': async ({ h, expect }) => {
    const published = await article(h, expect, 'How to return an item');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    refused(expect, await call(birch, H.HelpArticleGet, { id: published.id }), 'not_found', "the Admin of Birch reads Acme's article");
    refused(expect, await call(birch, H.HelpArticleUpdate, { id: published.id, title: 'Taken over' }), 'not_found', "the Admin of Birch changes Acme's article");
    refused(expect, await call(birch, H.HelpArticleDelete, { id: published.id }), 'not_found', "the Admin of Birch deletes Acme's article");
    const now = await done(expect, rest(h, ADMIN), H.HelpArticleGet, { id: published.id }, 'reading the article in Acme');
    expect.equal(now, published, 'the article is unchanged');
  },

  'helpdesk.article.write.ac7': async ({ h, expect }) => {
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const title = fresh('Shipping times');
    const drafted = await done(expect, assistant, H.HelpArticleCreate, { title, body: '<p>Orders leave within 2 days.</p>' }, 'the assistant drafts the article');
    const drafts = await done(expect, rest(h, USER), H.HelpArticleList, { status: 'draft', limit: 200 }, 'listing drafts');
    const found = drafts.articles.find((a) => a.id === drafted.id);
    expect.equal({ status: found?.status, url: found?.url, publishedAt: found?.publishedAt }, { status: 'draft', url: null, publishedAt: null }, 'the draft is listed and not published');
    const last = await lastEntry(h, drafted.id);
    expect.equal({ kind: last.principalKind, onBehalfOf: last.onBehalfOf }, { kind: 'connected-assistant', onBehalfOf: userId(h, USER) }, 'the Activity log names the assistant and the User who gave the Grant');
  },
} satisfies Bindings;
