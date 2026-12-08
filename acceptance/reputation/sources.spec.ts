// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN,
  ATTENTION_TOOLS,
  BIRCH_ADMIN,
  M,
  PROFILE,
  SAM,
  SMS_TOOLS,
  asLacking,
  assistantOf,
  attentionAbout,
  call,
  connectSite,
  done,
  entries,
  fakeSite,
  fifteenMinutes,
  ada,
  ask,
  mentions,
  number,
  onlyNewSites,
  refused,
  rest,
  reviewsOf,
  requestSlug,
  words,
} from './helpers.ts';

const BASE = ['review-sources.list', 'reviews.list'];

export const uses: BindingFile['uses'] = {
  'reputation.source.connect.ac1': BASE,
  'reputation.source.connect.ac2': BASE,
  'reputation.source.connect.ac3': BASE,
  'reputation.source.connect.ac4': [...BASE, ...SMS_TOOLS, ...ATTENTION_TOOLS, 'review-requests.send', 'review-pages.get'],
  'reputation.source.connect.ac5': BASE,
  'reputation.source.connect.ac6': [...BASE, 'review-sources.get'],
};

const sourceCount = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) => (await done(expect, rest(h, ADMIN), M.SourceList, {}, 'listing review sites')).sources.length;

export default {
  'reputation.source.connect.ac1': async ({ h, expect }) => {
    const reviews = Array.from({ length: 25 }, (_, i) => ({ rating: (i % 5) + 1, body: `Review number ${i + 1}.`, author: `Customer ${i + 1}` }));
    const { source, imported } = await connectSite(h, expect, { reviews, name: 'Acme on Fake Reviews' });
    expect.equal(imported, 25, 'the 25 reviews are brought in');
    const listed = await reviewsOf(h, expect, { sourceId: source.id });
    expect.equal(listed.length, 25, "the 25 reviews appear in Acme's list");
    expect.ok(source.status === 'connected' && source.reviewUrl.startsWith('https://') && source.share > 0, `the site's review link is ready for requests (${JSON.stringify(source)})`);
    const log = await entries(h, source.id);
    expect.ok(log.some((e) => e.principalKind === 'user' && e.principalId === h.world.user(ADMIN).id), 'the Activity log records the connection by the Admin');
  },

  'reputation.source.connect.ac2': async ({ h, expect }) => {
    const before = await sourceCount(h, expect);
    const { code } = fakeSite(h).profile({ reviews: [{ rating: 5, body: 'Lovely.' }] });
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => refused(expect, await call(d, M.SourceConnect, { site: 'fake-reviews', code }), 'forbidden', 'connecting a review site'));
    expect.equal(await sourceCount(h, expect), before, 'nothing is saved');
  },

  'reputation.source.connect.ac3': async ({ h, expect }) => {
    const before = await sourceCount(h, expect);
    const { code } = fakeSite(h).profile({ reviews: [{ rating: 4, body: 'Good.' }], rights: ['reply'] });
    const message = refused(expect, await call(rest(h, ADMIN), M.SourceConnect, { site: 'fake-reviews', code }), 'invalid_input', 'finishing the connection', 'code');
    mentions(expect, message, ['reviews'], 'the refusal names the missing right');
    expect.equal(await sourceCount(h, expect), before, 'nothing is saved');
  },

  'reputation.source.connect.ac4': async ({ h, expect }) => {
    await onlyNewSites(h, expect);
    await number(h, expect);
    const first = await connectSite(h, expect, { name: 'First site' });
    const second = await connectSite(h, expect, { name: 'Second site' });
    fakeSite(h).revoke(first.ref);
    await fifteenMinutes(h);
    const items = await attentionAbout(h, expect, ['First site']);
    expect.ok(items.length === 1 && items[0]?.fix.tool === 'review-sources.connect', `Needs attention lists that site with a reconnect link (${JSON.stringify(items)})`);
    const a = await ada(h, expect);
    const sent = await ask(h, expect, a.id);
    expect.equal(sent.request?.sourceId ?? null, second.source.id, 'the request favours only the other site');
    const page = await done(expect, rest(h, SAM), M.PageGet, { request: requestSlug(sent.request?.link ?? '') }, 'the page the link opens');
    expect.equal(page.sites.map((s) => s.sourceId), [second.source.id], 'and the page it opens links only to the other site');
  },

  'reputation.source.connect.ac5': async ({ h, expect }) => {
    await connectSite(h, expect, { site: PROFILE, reviews: [{ rating: 5, body: 'Best in town.' }] });
    const { driver } = assistantOf(h);
    const outcome = await call(driver, M.ReviewList, { site: PROFILE });
    expect.refused(outcome, 'closed_to_surface', "the assistant listing the business profile's reviews");
    mentions(expect, words(outcome), ['outside agents'], 'the response says the provider closes this to outside agents');
  },

  'reputation.source.connect.ac6': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.SourceDisconnect, { id: source.id }), 'not_found', "Birch's Admin disconnecting Acme's site by id");
    const after = await done(expect, rest(h, ADMIN), M.SourceGet, { id: source.id }, "reading Acme's site");
    expect.equal(after.status, 'connected', "Acme's site stays connected");
  },
} satisfies Bindings;

