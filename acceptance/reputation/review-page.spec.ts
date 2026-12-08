// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import * as C from '../contracts/contacts.ts';
import * as V from '../contracts/conversations.ts';
import { PageFeedback } from '../contracts/reputation-ai.ts';
import { poll } from '../_support/steps.ts';
import {
  ADMIN,
  BIRCH_ADMIN,
  M,
  SAM,
  SMS_TOOLS,
  ada,
  asLacking,
  ask,
  call,
  connectSite,
  done,
  ident,
  number,
  onlyNewSites,
  pageSlug,
  readyToAsk,
  refused,
  requestSlug,
  rest,
  visitor,
} from './helpers.ts';
import { reviewPageDraftNotFound, reviewPageNamesBusiness, reviewPageNoSiteWording, reviewPagePublishedFromStart } from './screens.ts';

const BASE = ['review-sources.connect', 'review-sources.list', 'review-sources.disconnect', 'review-pages.update', 'review-pages.click'];

export const uses: BindingFile['uses'] = {
  'reputation.review-request.page.ac1': [...BASE, ...SMS_TOOLS, 'review-requests.send', 'review-requests.list'],
  'reputation.review-request.page.ac2': BASE,
  'reputation.review-request.page.ac3': [...BASE, 'review-pages.publish', 'review-pages.unpublish'],
  'reputation.review-request.page.ac4': [...BASE, ...SMS_TOOLS, 'review-requests.send'],
  'reputation.review-request.page.ac5': [...BASE, ...SMS_TOOLS, 'review-pages.publish', 'review-requests.send', 'review-pages.feedback', 'conversations.list', 'conversations.messages.list'],
  'reputation.review-request.page.ac6': [...BASE, ...SMS_TOOLS, 'review-requests.send', 'review-requests.list'],
  'reputation.review-request.page.ac7': ['settings.get', 'review-sources.list', 'review-sources.connect'],
  'reputation.review-request.page.ac8': ['review-sources.list', 'review-sources.connect', 'review-sources.disconnect', 'review-pages.update'],
  'reputation.review-request.page.ac9': [],
  'reputation.review-request.page.ac10': ['review-pages.unpublish', 'review-pages.publish'],
  'reputation.review-request.page.ac11': [...BASE, ...SMS_TOOLS, 'review-pages.publish', 'review-pages.unpublish', 'review-requests.send', 'review-requests.list', 'review-pages.feedback'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'reputation.review-request.page.ac1': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    const one = await connectSite(h, expect, { name: 'Acme on Fake Reviews' });
    const two = await connectSite(h, expect, { name: 'Acme second page' });
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
    const a = await ada(h, expect);
    const sent = await ask(h, expect, a.id);
    const link = sent.request?.link ?? '';
    const opened = await done(expect, visitor(h), M.PageGet, { page: pageSlug(link), request: requestSlug(link) }, 'Ada opening her link');
    expect.equal(opened.sites.map((s) => s.sourceId).sort(), [one.source.id, two.source.id].sort(), 'the page lists both sites');
    const picked = await done(expect, visitor(h), M.PageClick, { page: pageSlug(link), request: requestSlug(link), sourceId: two.source.id }, 'Ada picking the second site');
    expect.equal(picked.url, two.source.reviewUrl, 'she reaches the one she picked');
    const requests = await done(expect, rest(h, SAM), M.RequestList, { contactId: a.id }, "listing Ada's requests");
    const mine = requests.requests.find((r) => r.id === sent.request?.id);
    expect.equal(mine?.clickedSourceId ?? null, two.source.id, 'the click is recorded on her request');
  },

  'reputation.review-request.page.ac2': async ({ h, expect }) => {
    await connectSite(h, expect);
    await asLacking(h, 'reputation', ['edit'], async (d) => refused(expect, await call(d, M.PagePublish, {}), 'forbidden', 'publishing the review page'));
  },

  'reputation.review-request.page.ac3': async ({ h, expect }) => {
    await onlyNewSites(h, expect);
    await done(expect, rest(h, ADMIN), M.PageUpdate, { feedback: true }, 'the review page offering its private feedback form');
    const opened = async (slug: string, what: string) => {
      const page = await done(expect, visitor(h), M.PageGet, { page: slug }, what);
      expect.equal({ status: page.status, sites: page.sites.length, feedback: page.feedback }, { status: 'published', sites: 0, feedback: true }, `${what}: it is published and shows only the private feedback form`);
    };
    const published = await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page with no connected review site');
    expect.equal(published.status, 'published', 'publishing with no connected review site succeeds: the page reads published');
    await opened(published.slug, 'a visitor opening the page');
    const down = await done(expect, rest(h, ADMIN), M.PageUnpublish, {}, 'unpublishing the review page');
    expect.equal(down.status, 'draft', 'unpublished, the page reads draft');
    refused(expect, await call(visitor(h), M.PageGet, { page: published.slug }), 'not_found', 'a visitor opening the unpublished page');
    const again = await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing it again, still with no connected review site');
    expect.equal(again.status, 'published', 'publishing it again succeeds');
    await opened(published.slug, 'a visitor opening it again');
  },

  'reputation.review-request.page.ac4': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    const one = await connectSite(h, expect, { name: 'Public one' });
    const two = await connectSite(h, expect, { name: 'Public two' });
    await done(expect, rest(h, ADMIN), M.PageUpdate, { askRating: true, feedback: true }, 'asking a rating first, with a feedback form');
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
    const a = await ada(h, expect);
    const link = (await ask(h, expect, a.id)).request?.link ?? '';
    const opened = await done(expect, visitor(h), M.PageGet, { page: pageSlug(link), request: requestSlug(link) }, 'Ada on the page, giving 2 stars');
    expect.equal({ askRating: opened.askRating, feedback: opened.feedback }, { askRating: true, feedback: true }, 'the page asks a rating and has the feedback form');
    expect.equal(opened.sites.map((s) => s.sourceId).sort(), [one.source.id, two.source.id].sort(), 'she is still shown both public review sites, the form beside them');
  },

  'reputation.review-request.page.ac5': async ({ h, expect }) => {
    await number(h, expect);
    await connectSite(h, expect, { name: 'Acme feedback page' });
    await done(expect, rest(h, ADMIN), M.PageUpdate, { feedback: true }, 'the review page offering its feedback form');
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
    const a = await ada(h, expect);
    const link = (await ask(h, expect, a.id)).request?.link ?? '';
    const words = `The wait was too long today (${Date.now().toString(36)}).`;
    const sent = await done(expect, visitor(h), PageFeedback, { page: pageSlug(link), request: requestSlug(link), body: words, rating: 2 }, 'Ada sending feedback through the form');
    expect.equal(sent.received, true, 'the page takes her feedback');
    await h.engine?.settle();
    const arrived = await poll(async () => {
      const convs = await done(expect, rest(h, ADMIN), V.ConversationList, { filter: { contactId: a.id }, limit: 20 }, "Ada's conversations");
      for (const c of convs.conversations) {
        const page = await done(expect, rest(h, ADMIN), V.MessageList, { conversationId: c.id }, "reading Ada's conversation");
        const hit = page.messages.find((m) => m.body.includes(words));
        if (hit) return { conversation: c, message: hit };
      }
      return null;
    }, "the feedback in Ada's conversation", 30_000);
    expect.equal(arrived.conversation.contactId, a.id, "it arrives in Conversations on Ada's conversation");
    expect.equal(arrived.message.kind, 'feedback', 'as her feedback');
  },

  'reputation.review-request.page.ac6': async ({ h, expect }) => {
    await number(h, expect);
    const acme = await connectSite(h, expect, { name: 'Acme public page' });
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, "publishing Acme's review page");
    await readyToAsk(h, expect, 'Birch');
    const birchGuest = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), C.ContactCreate, { firstName: 'Birchguest', phone: ident(h, '+12025550188') }, 'a Contact of Birch');
    const birchRequest = await ask(h, expect, birchGuest.id, rest(h, BIRCH_ADMIN, 'Birch'));
    const birchSlug = requestSlug(birchRequest.request?.link ?? '');
    const acmePage = pageSlug((await ask(h, expect, (await ada(h, expect)).id)).request?.link ?? '');
    const opened = await done(expect, visitor(h), M.PageGet, { page: acmePage, request: birchSlug }, "opening Acme's page with Birch's request");
    expect.ok(opened.sites.some((s) => s.sourceId === acme.source.id) && opened.sites.every((s) => !s.favoured), "the page shows Acme's sites, favouring none");
    expect.ok(!JSON.stringify(opened).includes(birchGuest.id) && !JSON.stringify(opened).includes('Birchguest'), 'and reveals nothing about Birch');
    const picked = await done(expect, visitor(h), M.PageClick, { page: acmePage, request: birchSlug, sourceId: acme.source.id }, "picking a site with Birch's request");
    expect.equal(picked.recorded, false, 'nothing is recorded');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.RequestList, { contactId: birchGuest.id }, "Birch's request");
    expect.equal(birch.requests[0]?.clickedAt ?? null, null, "Birch's request records no click");
  },

  'reputation.review-request.page.ac7': reviewPageNamesBusiness,
  'reputation.review-request.page.ac8': reviewPageNoSiteWording,
  'reputation.review-request.page.ac9': reviewPagePublishedFromStart,
  'reputation.review-request.page.ac10': reviewPageDraftNotFound,

  'reputation.review-request.page.ac11': async ({ h, expect }) => {
    await number(h, expect);
    const site = await connectSite(h, expect, { name: 'Acme page taken down' });
    await done(expect, rest(h, ADMIN), M.PageUpdate, { feedback: true }, 'the review page offering its private feedback form');
    await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'the review page published');
    const a = await ada(h, expect);
    const sent = await ask(h, expect, a.id);
    const link = sent.request?.link ?? '';
    const page = pageSlug(link);
    const request = requestSlug(link);
    const title = (await done(expect, rest(h, ADMIN), M.PageGet, {}, 'reading the review page')).title;
    await done(expect, rest(h, ADMIN), M.PageUnpublish, {}, 'unpublishing the review page');
    try {
      const words = `The front desk forgot my appointment (${Date.now().toString(36)}).`;
      const tried: [string, Outcome][] = [
        ['Ada opening her link', await call(visitor(h), M.PageGet, { page, request })],
        ['Ada picking a review site', await call(visitor(h), M.PageClick, { page, request, sourceId: site.source.id })],
        ['Ada sending feedback', await call(visitor(h), PageFeedback, { page, request, body: words, rating: 2 })],
      ];
      for (const [what, answer] of tried) {
        const message = refused(expect, answer, 'not_found', what);
        expect.ok(!message.includes(title) && !JSON.stringify(answer).includes(page), `${what}: the answer shows nothing of the page (${message})`);
      }
      const mine = (await done(expect, rest(h, SAM), M.RequestList, { contactId: a.id }, "listing Ada's requests")).requests.find((r) => r.id === sent.request?.id);
      expect.equal(mine?.clickedSourceId ?? null, null, 'no pick is recorded on her request');
      await h.engine?.settle();
      const convs = await done(expect, rest(h, ADMIN), V.ConversationList, { filter: { contactId: a.id }, limit: 20 }, "Ada's conversations");
      for (const c of convs.conversations) {
        const said = await done(expect, rest(h, ADMIN), V.MessageList, { conversationId: c.id }, "reading Ada's conversation");
        expect.ok(!said.messages.some((m) => m.body.includes(words)), 'no feedback reaches Conversations');
      }
    } finally {
      await call(rest(h, ADMIN), M.PagePublish, {});
    }
  },
} satisfies Bindings;

export const failing: Bindings = {} satisfies Bindings;
