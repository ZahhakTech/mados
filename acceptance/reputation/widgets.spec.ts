// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { BIRCH_ADMIN, M, SAM, TEN, asLacking, call, connectSite, done, fakeSite, fifteenMinutes, mentions, published, refused, rest, shown } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'reputation.widget.ac1': ['review-sources.connect', 'review-widgets.show'],
  'reputation.widget.ac2': ['review-sources.connect', 'review-widgets.show'],
  'reputation.widget.ac3': ['review-sources.connect'],
  'reputation.widget.ac4': [],
  'reputation.widget.ac5': ['review-sources.connect', 'review-widgets.show'],
  'reputation.widget.ac6': ['review-sources.connect', 'review-widgets.show'],
  'reputation.widget.ac7': ['review-sources.connect', 'review-widgets.get'],
  'reputation.widget.ac8': ['reviews.create', 'review-widgets.show'],
};

export default {
  'reputation.widget.ac1': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: TEN });
    const widget = await published(h, expect, [source.id]);
    expect.ok(widget.embedCode.includes(widget.url), 'the embed code frames the widget');
    const seen = await shown(h, expect, widget.url);
    expect.equal(seen.reviews.map((r) => r.rating).sort(), [4, 4, 4, 5, 5, 5], 'the widget shows the 6 reviews');
  },

  'reputation.widget.ac2': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: TEN });
    const seen = await shown(h, expect, (await published(h, expect, [source.id])).url);
    expect.equal([seen.averageRating, seen.reviewCount, seen.reviews.length], [3.8, 10, 6], 'it shows an average of 3.8 from 10 reviews, not the average of the 6 it shows');
  },

  'reputation.widget.ac3': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: [{ rating: 5, body: 'Lovely.' }] });
    await asLacking(h, 'reputation', ['create'], async (d) => refused(expect, await call(d, M.WidgetCreate, { name: 'Not allowed', sourceIds: [source.id] }), 'forbidden', 'building a widget'));
  },

  'reputation.widget.ac4': async ({ h, expect }) => {
    const made = await rest(h, SAM).call('review-widgets.create', { name: `No reviews ${Date.now().toString(36)}`, handReviews: false });
    expect.ok(made.ok, `a widget with no site and the hand-added reviews left out (${JSON.stringify(made).slice(0, 200)})`);
    const id = made.ok ? String((made.data as { id?: string }).id) : '';
    const message = refused(expect, await call(rest(h, SAM), M.WidgetUpdate, { id, status: 'published' }), 'invalid_input', 'publishing it', 'status');
    mentions(expect, message, ['no reviews', 'review site', 'added by hand'], 'it says the widget shows no reviews and how to give it some');
  },

  'reputation.widget.ac5': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const left = fakeSite(h).leave(connected.ref, { rating: 5, body: 'Soon gone from the widget.', author: 'Rae' });
    await fifteenMinutes(h);
    const widget = await published(h, expect, [connected.source.id]);
    expect.ok((await shown(h, expect, widget.url)).reviews.some((r) => r.body === left.body), 'the widget shows the review');
    fakeSite(h).remove(connected.ref, left.id);
    await fifteenMinutes(h);
    expect.ok(!(await shown(h, expect, widget.url)).reviews.some((r) => r.body === left.body), 'within an hour it no longer shows it');
  },

  'reputation.widget.ac6': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: TEN });
    const widget = await published(h, expect, [source.id]);
    const host = new URL(widget.url).host;
    const text = `${widget.embedCode} ${JSON.stringify(await shown(h, expect, widget.url))}`;
    const hosts = [...text.matchAll(/(?:https?:)?\/\/([a-z0-9.-]+)/gi)].map((m) => (m[1] ?? '').toLowerCase());
    expect.ok(hosts.length > 0 && hosts.every((x) => x === host), `the widget loads nothing from any third party (${[...new Set(hosts)].join(', ')})`);
    expect.ok(!/<script|<img|cookie/i.test(widget.embedCode), 'its embed code carries no script, image or cookie');
  },

  'reputation.widget.ac7': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: [{ rating: 5, body: 'Acme widget review.' }] });
    const widget = await published(h, expect, [source.id]);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.WidgetUpdate, { id: widget.id, name: 'Birch was here' }), 'not_found', "Birch's Admin editing Acme's widget by id");
    const after = await done(expect, rest(h, SAM), M.WidgetGet, { id: widget.id }, 'reading the widget');
    expect.equal([after.name, after.status], [widget.name, 'published'], 'the widget is unchanged');
  },

  'reputation.widget.ac8': async ({ h, expect }) => {
    const body = `Fixed our boiler the same day ${Date.now().toString(36)}.`;
    await done(expect, rest(h, SAM), M.ReviewCreate, { rating: 5, body, author: 'Ada' }, 'adding a review by hand');
    const made = await done(expect, rest(h, SAM), M.WidgetCreate, { name: `Hand reviews ${Date.now().toString(36)}` }, 'a widget with no site chosen');
    const live = await done(expect, rest(h, SAM), M.WidgetUpdate, { id: made.id, status: 'published' }, 'publishing it');
    const seen = await shown(h, expect, live.url);
    const review = seen.reviews.find((r) => r.body === body);
    expect.ok(review !== undefined, 'the visitor sees the review added by hand');
    expect.ok(/by hand/i.test(review?.siteLabel ?? ''), `labelled as added by hand (${review?.siteLabel ?? 'none'})`);
  },
} satisfies Bindings;
