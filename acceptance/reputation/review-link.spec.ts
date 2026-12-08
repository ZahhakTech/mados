// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, BIRCH_ADMIN, M, OWNER, SAM, SMS_TOOLS, ada, asLacking, bob, call, connectSite, done, forbidden, ident, number, onlyNewSites, pageSlug, readyToAsk, refused, requestSlug, rest, visitor } from './helpers.ts';
import { MISSING } from '../_support/steps.ts';
import { CollectorCreate, CollectorOpen, RequestSettingsUpdate, Send, plainRequests, requestSettings, requestSettingsNow, requestsOf, send, textsTo } from './support-a.ts';
import { reviewLinkBalancingNeedsTwo, reviewLinkStartsOnPage } from './screens.ts';

const ASK = [...SMS_TOOLS, 'review-sources.list', 'review-sources.connect', 'review-sources.disconnect'];

export const uses: BindingFile['uses'] = {
  'reputation.review-link.ac1': [...ASK, 'review-pages.publish', 'review-pages.get', 'review-pages.click'],
  'reputation.review-link.ac2': ASK,
  'reputation.review-link.ac3': ASK,
  'reputation.review-link.ac4': [...ASK, 'testimonials.collectors.create', 'testimonials.collectors.open'],
  'reputation.review-link.ac5': [],
  'reputation.review-link.ac6': [],
  'reputation.review-link.ac7': [...ASK, 'review-requests.list'],
  'reputation.review-link.ac8': ['review-sources.list', 'review-requests.settings.get'],
  'reputation.review-link.ac9': ['review-sources.list', 'review-requests.settings.get'],
};

const CUSTOM = 'https://acme.example/review';

export const pending: BindingFile['pending'] = {};

export default {
  'reputation.review-link.ac3': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    await plainRequests(h, expect);
    try {
      const one = await connectSite(h, expect, { name: 'Acme first site' });
      const two = await connectSite(h, expect, { name: 'Acme other site' });
      await requestSettings(h, expect, { balancing: true, shares: { [one.source.id]: 50, [two.source.id]: 50 } });
      const sources: (string | null)[] = [];
      for (let i = 0; i < 10; i++) {
        const c = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: ['Hana', 'Ivo', 'Jade', 'Karl', 'Lina', 'Milo', 'Nell', 'Otto', 'Pia', 'Rex'][i] ?? 'Guest', phone: ident(h, `+120255502${String(i).padStart(2, '0')}`) }, `adding Contact ${i + 1}`);
        const out = await send(h, expect, { contactId: c.id, channel: 'sms' });
        expect.equal(out.status, 'sent', `request ${i + 1} goes (${out.statusDetail ?? ''})`);
        sources.push(out.request?.sourceId ?? null);
      }
      const counts = [one, two].map((s) => sources.filter((id) => id === s.source.id).length);
      expect.ok(counts.every((n) => n >= 3 && n <= 7), `each site gets about half (${counts.join(' and ')})`);
      expect.ok(counts.every((n) => n < 10), 'neither gets all 10');
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.review-link.ac4': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    const collector = await done(expect, rest(h, ADMIN), CollectorCreate, { name: 'Happy customers' }, "making Acme's Video collector");
    expect.equal(collector.status, 'published', 'the collector is published');
    const a = await ada(h, expect);
    const sent = await send(h, expect, { contactId: a.id, channel: 'sms', collectorId: collector.id });
    expect.equal(sent.request?.link, collector.url, "Ada's link is the collector's");
    const slug = decodeURIComponent(new URL(collector.url).pathname.split('/').filter(Boolean).at(-1) ?? '');
    const opened = await done(expect, visitor(h), CollectorOpen, { collector: slug }, 'Ada opening her link');
    expect.ok(Object.keys(opened).length > 0, 'and it opens the collector');
  },

  'reputation.review-link.ac6': async ({ h, expect }) => {
    await plainRequests(h, expect);
    const before = await requestSettingsNow(h, expect);
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => forbidden(expect, await call(d, RequestSettingsUpdate, { customLink: CUSTOM }), 'changing the review link'));
    expect.equal((await requestSettingsNow(h, expect)).customLink, before.customLink, 'nothing is saved');
  },
  'reputation.review-link.ac7': async ({ h, expect }) => {
    const birch = await connectSite(h, expect, { name: 'Birch on Fake Reviews', who: BIRCH_ADMIN, subAccount: 'Birch' });
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const theirs = await call(rest(h, SAM), Send, { contactId: a.id, channel: 'sms', sourceId: birch.source.id });
    const none = await call(rest(h, SAM), Send, { contactId: a.id, channel: 'sms', sourceId: MISSING });
    expect.ok(!theirs.ok, "Sam's request favouring Birch's site by id is refused");
    const said = (o: typeof theirs) => (o.ok ? null : { code: o.error.code, message: o.error.message, fields: o.error.fields ?? [] });
    expect.equal(said(theirs), said(none), 'just as for a review site that does not exist: the same code, field and message');
    expect.equal((await requestsOf(h, expect, { contactId: a.id })).length, 0, 'no request is made');
    expect.equal(textsTo(h, mark, a.phone).length, 0, 'nothing is sent');
  },

  'reputation.review-link.ac1': async ({ h, expect }) => {
    await number(h, expect);
    await onlyNewSites(h, expect);
    await plainRequests(h, expect);
    try {
      await connectSite(h, expect, { name: 'Acme on Fake Reviews' });
      const second = await connectSite(h, expect, { name: 'Acme second page' });
      await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
      await requestSettings(h, expect, { balancing: false, primarySourceId: second.source.id });
      const a = await ada(h, expect);
      const sent = await send(h, expect, { contactId: a.id, channel: 'sms' });
      expect.equal(sent.request?.sourceId ?? null, second.source.id, 'the request favours the second site');
      const link = sent.request?.link ?? '';
      if (link === second.source.reviewUrl) return;
      const page = await done(expect, visitor(h), M.PageGet, { page: pageSlug(link), request: requestSlug(link) }, 'Ada opening her link');
      expect.equal(
        page.sites.map((s) => s.sourceId),
        [second.source.id],
        `Ada's link opens the second site (it opens the review page offering ${page.sites.map((s) => s.name).join(' and ')})`,
      );
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.review-link.ac2': async ({ h, expect }) => {
    await readyToAsk(h, expect);
    await plainRequests(h, expect);
    try {
      const set = await requestSettings(h, expect, { customLink: CUSTOM });
      expect.equal(set.customLink, CUSTOM, 'the custom link is set');
      const b = await bob(h, expect);
      const mark = h.fakes.sms.sent.length;
      const sent = await send(h, expect, { contactId: b.id, channel: 'sms' });
      const link = sent.request?.link ?? '';
      const texts = textsTo(h, mark, b.phone);
      expect.ok(texts.length === 1 && texts[0]?.body.includes(link) === true, `the text Bob gets carries his link (${texts[0]?.body ?? 'none'})`);
      expect.ok(link !== CUSTOM && new URL(link).host !== new URL(CUSTOM).host, `Bob's link is a tracked one (${link})`);
      const opened = await h.fetch(link, { method: 'GET', headers: {} });
      const lands = opened.headers.get('location') ?? '';
      expect.equal(lands, CUSTOM, `Bob's tracked link ends at that address (status ${opened.status}, location ${lands || 'none'})`);
    } finally {
      await plainRequests(h, expect);
    }
  },

  'reputation.review-link.ac5': async ({ h, expect }) => {
    await plainRequests(h, expect);
    try {
      const before = await requestSettingsNow(h, expect);
      refused(expect, await call(rest(h, ADMIN), RequestSettingsUpdate, { customLink: 'http://acme.example/review' }), 'invalid_input', 'a custom link that is not an https address', 'customLink');
      expect.equal((await requestSettingsNow(h, expect)).customLink, before.customLink, 'the review link is unchanged');
    } finally {
      await plainRequests(h, expect);
    }
  },
  'reputation.review-link.ac8': reviewLinkStartsOnPage,
  'reputation.review-link.ac9': reviewLinkBalancingNeedsTwo,
} satisfies Bindings;

export const failing: Bindings = {};
