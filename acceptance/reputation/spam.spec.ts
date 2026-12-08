// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { BIRCH_ADMIN, MINUTE, SAM, asLacking, call, connectSite, done, fakeSite, fifteenMinutes, forbidden, pass, published, refused, rest, shown, undoLast } from './helpers.ts';
import { MISSING } from '../_support/steps.ts';
import { RevUpdate, aiPlain, aiSettings, reviewIn, reviewList, reviewNow, siteFigureReaches } from './support-a.ts';

const SITE = ['review-sources.connect', 'reviews.list', 'reviews.get'];
const SPAMMY = 'great deals at cheap-pills.shop';

export const uses: BindingFile['uses'] = {
  'reputation.review.spam.ac1': SITE,
  'reputation.review.spam.ac2': [...SITE, 'metrics.query'],
  'reputation.review.spam.ac3': [...SITE, 'review-widgets.create', 'review-widgets.update', 'review-widgets.show'],
  'reputation.review.spam.ac4': SITE,
  'reputation.review.spam.ac5': SITE,
  'reputation.review.spam.ac6': [],
  'reputation.review.spam.ac7': [...SITE, 'activity-log.undo'],
  'reputation.review.spam.ac8': SITE,
};

export default {
  'reputation.review.spam.ac2': async ({ h, expect }) => {
    const body = 'Quick and friendly, will come back.';
    const connected = await connectSite(h, expect, { name: 'Acme tea room' });
    fakeSite(h).leave(connected.ref, { rating: 4, body, author: 'Wren' });
    await fifteenMinutes(h);
    const review = await reviewIn(h, expect, connected.source.id, body);
    await done(expect, rest(h, SAM), RevUpdate, { id: review.id, spam: true }, 'marking the review as spam');
    expect.equal(await siteFigureReaches(h, expect, 'reputation.reviews', connected.source.id, 0), 0, 'while spam, the overview leaves it out');
    const unmarked = await done(expect, rest(h, SAM), RevUpdate, { id: review.id, spam: false }, 'Sam unmarking it');
    expect.equal(unmarked.spam, false, 'it is no longer spam');
    expect.ok((await reviewList(h, expect, { sourceId: connected.source.id, spam: false })).some((r) => r.id === review.id), 'it shows in the list again');
    expect.equal(await siteFigureReaches(h, expect, 'reputation.reviews', connected.source.id, 1), 1, 'and counts in the overview');
  },

  'reputation.review.spam.ac3': async ({ h, expect }) => {
    const connected = await connectSite(h, expect, {
      name: 'Acme ice cream bar',
      reviews: [
        { rating: 4, body: 'Good flavours.', author: 'Lena' },
        { rating: 5, body: 'Best shop in town, visit my page!', author: 'Max' },
      ],
    });
    const spam = await reviewIn(h, expect, connected.source.id, 'Best shop in town, visit my page!');
    await done(expect, rest(h, SAM), RevUpdate, { id: spam.id, spam: true }, 'marking the 5-star review as spam');
    const widget = await published(h, expect, [connected.source.id], 1);
    const seen = await shown(h, expect, widget.url);
    expect.ok(!seen.reviews.some((r) => r.id === spam.id || r.body === spam.body), 'the spam review is not shown');
    expect.equal([seen.averageRating, seen.reviewCount], [4, 1], 'the average and count leave it out');
  },

  'reputation.review.spam.ac4': async ({ h, expect }) => {
    await aiPlain(h, expect);
    const connected = await connectSite(h, expect, { name: 'Acme news stand' });
    fakeSite(h).leave(connected.ref, { rating: 5, body: SPAMMY, author: 'Promo' });
    await fifteenMinutes(h);
    const review = await reviewIn(h, expect, connected.source.id, SPAMMY);
    expect.equal([review.spam, review.spamReason], [false, null], 'it is not marked as spam');
  },

  'reputation.review.spam.ac5': async ({ h, expect }) => {
    const body = 'Nice place for lunch.';
    const connected = await connectSite(h, expect, { name: 'Acme lunch bar' });
    fakeSite(h).leave(connected.ref, { rating: 4, body, author: 'Tess' });
    await fifteenMinutes(h);
    const review = await reviewIn(h, expect, connected.source.id, body);
    await asLacking(h, 'reputation', ['edit'], async (d) => forbidden(expect, await call(d, RevUpdate, { id: review.id, spam: true }), 'marking it as spam'));
    expect.equal((await reviewNow(h, expect, review.id)).spam, false, 'it is unchanged');
  },

  'reputation.review.spam.ac6': async ({ h, expect }) => {
    refused(expect, await call(rest(h, SAM), RevUpdate, { id: MISSING, spam: true }), 'not_found', 'Sam marking as spam a review id that does not exist');
  },

  'reputation.review.spam.ac7': async ({ h, expect }) => {
    const body = 'Fresh bread every morning.';
    const connected = await connectSite(h, expect, { name: 'Acme bread shop' });
    fakeSite(h).leave(connected.ref, { rating: 5, body, author: 'Uri' });
    await fifteenMinutes(h);
    const review = await reviewIn(h, expect, connected.source.id, body);
    await done(expect, rest(h, SAM), RevUpdate, { id: review.id, spam: true }, 'Sam marking it as spam');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), review.id, 'Sam undoing it');
    expect.equal((await reviewNow(h, expect, review.id)).spam, false, 'the review is no longer spam');
  },

  'reputation.review.spam.ac8': async ({ h, expect }) => {
    const body = 'Lovely garden seating.';
    const connected = await connectSite(h, expect, { name: 'Acme cafe' });
    fakeSite(h).leave(connected.ref, { rating: 5, body, author: 'Vera' });
    await fifteenMinutes(h);
    const review = await reviewIn(h, expect, connected.source.id, body);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), RevUpdate, { id: review.id, spam: true }), 'not_found', "Birch's Admin marking Acme's review as spam by id");
    expect.equal((await reviewNow(h, expect, review.id)).spam, false, 'it is unchanged');
  },

  'reputation.review.spam.ac1': async ({ h, expect }) => {
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { spamCheck: true });
      const connected = await connectSite(h, expect, { name: 'Acme corner shop' });
      fakeSite(h).leave(connected.ref, { rating: 5, body: SPAMMY, author: 'Promo' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, connected.source.id, SPAMMY);
      expect.ok(review.spam, `it is marked as spam (${JSON.stringify({ spam: review.spam, spamReason: review.spamReason })})`);
      expect.ok((review.spamReason ?? '').length > 0, `with the reason (${review.spamReason ?? 'none'})`);
      expect.ok((await reviewList(h, expect, { sourceId: connected.source.id, spam: true })).some((r) => r.id === review.id), 'the spam filter finds it');
      expect.ok(!(await reviewList(h, expect, { sourceId: connected.source.id, spam: false })).some((r) => r.id === review.id), 'and leaving spam out hides it');
    } finally {
      await aiPlain(h, expect);
    }
  },
} satisfies Bindings;
