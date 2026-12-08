// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import * as W from '../contracts/workflows.ts';
import { chain, live, trigger, wait } from '../_support/workflows.ts';
import {
  BIRCH_ADMIN,
  M,
  PROFILE,
  SAM,
  SMS_TOOLS,
  ada,
  asLacking,
  ask,
  call,
  connectSite,
  done,
  fakeSite,
  fifteenMinutes,
  mentions,
  number,
  pageSlug,
  poll,
  refused,
  requestSlug,
  rest,
  reviewByBody,
  reviewsOf,
  visitor,
} from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'reputation.review.list.ac1': ['review-sources.connect'],
  'reputation.review.list.ac2': ['review-sources.connect'],
  'reputation.review.list.ac3': ['review-sources.connect'],
  'reputation.review.list.ac4': ['review-sources.connect', 'workflows.create', 'workflows.publish', 'workflows.enrollments.list'],
  'reputation.review.list.ac5': ['review-sources.connect'],
  'reputation.review.list.ac6': ['review-sources.connect', ...SMS_TOOLS, 'review-requests.send', 'review-pages.click', 'records.timeline.list'],
  'reputation.review.list.ac7': ['review-sources.connect'],
};

export default {
  'reputation.review.list.ac1': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    fakeSite(h).leave(connected.ref, { rating: 5, body: 'Superb boots.', author: 'Iris' });
    fakeSite(h).leave(connected.ref, { rating: 2, body: 'Laces broke.', author: 'Omar' });
    fakeSite(h).leave(connected.ref, { rating: 4, body: 'Comfy.', author: 'Lena' });
    await fifteenMinutes(h);
    const all = await reviewsOf(h, expect, { sourceId: connected.source.id });
    expect.equal(all.map((r) => r.body).sort(), ['Comfy.', 'Laces broke.', 'Superb boots.'], 'all 3 are in the list');
    const low = await reviewsOf(h, expect, { sourceId: connected.source.id, minRating: 1, maxRating: 2 });
    expect.equal(low.map((r) => r.body), ['Laces broke.'], 'the filter shows only the 2-star review');
  },

  'reputation.review.list.ac2': async ({ h, expect }) => {
    await connectSite(h, expect, { reviews: [{ rating: 5, body: 'Great.' }] });
    await asLacking(h, 'reputation', ['view'], async (d) => refused(expect, await call(d, M.ReviewList, {}), 'forbidden', 'opening the list'));
  },

  'reputation.review.list.ac3': async ({ h, expect }) => {
    await connectSite(h, expect, { reviews: [{ rating: 5, body: 'Great.' }] });
    const message = refused(expect, await call(rest(h, SAM), M.ReviewList, { site: PROFILE }), 'invalid_input', 'filtering by a site that is not connected', 'site');
    mentions(expect, message, ['Fake Business Profile'], 'the error names the site');
  },

  'reputation.review.list.ac4': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const workflow = await live(h, expect, `New review ${Date.now()}`, chain([trigger('review.received', { sourceId: connected.source.id })], [wait(1)]));
    fakeSite(h).leave(connected.ref, { rating: 3, body: 'Arrived once.', author: 'Noor' });
    await fifteenMinutes(h);
    await fifteenMinutes(h);
    const listed = (await reviewsOf(h, expect, { sourceId: connected.source.id })).filter((r) => r.body === 'Arrived once.');
    expect.equal(listed.length, 1, 'the list holds it once');
    const runs = await poll(async () => {
      const list = await done(expect, rest(h, SAM), W.EnrollmentList, { workflowId: workflow.id, limit: 50 }, 'listing the workflow\'s runs');
      return list.enrollments.length > 0 ? list.enrollments : null;
    }, 'the workflow starting on the new review', 30_000);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const again = await done(expect, rest(h, SAM), W.EnrollmentList, { workflowId: workflow.id, limit: 50 }, 'listing the workflow\'s runs again');
    expect.equal(again.enrollments.length, 1, `the workflow starts once (${runs.length} at first)`);
  },

  'reputation.review.list.ac5': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const left = fakeSite(h).leave(connected.ref, { rating: 2, body: 'Took ages.', author: 'Pia' });
    await fifteenMinutes(h);
    expect.equal((await reviewByBody(h, expect, connected.source.id, 'Took ages.')).rating, 2, 'the 2-star review is in the list');
    fakeSite(h).edit(connected.ref, left.id, { rating: 4 });
    await fifteenMinutes(h);
    const after = await reviewByBody(h, expect, connected.source.id, 'Took ages.');
    expect.equal({ rating: after.rating, edited: after.edited }, { rating: 4, edited: true }, 'after the next sync the list shows 4 stars and marks it edited');
  },

  'reputation.review.list.ac6': async ({ h, expect }) => {
    await number(h, expect);
    const connected = await connectSite(h, expect);
    const a = await ada(h, expect);
    const sent = await ask(h, expect, a.id);
    expect.equal(sent.status, 'sent', `the request goes (${sent.statusDetail ?? ''})`);
    const link = sent.request?.link ?? '';
    const picked = await done(expect, visitor(h), M.PageClick, { page: pageSlug(link), request: requestSlug(link), sourceId: connected.source.id }, 'Ada picking the site on the review page');
    expect.equal(picked.recorded, true, 'her pick is recorded on her request');
    fakeSite(h).leave(connected.ref, { rating: 5, body: 'Lovely staff, thank you.', author: 'Ada Lovelace' });
    await fifteenMinutes(h);
    const review = await reviewByBody(h, expect, connected.source.id, 'Lovely staff, thank you.');
    expect.equal(review.contactId, a.id, 'the review is linked to Ada');
    const timeline = expect.done<{ entries: { type: string; refId: string | null }[] }>(await call(rest(h, SAM), R.TimelineList, { recordId: a.id, types: ['review'] }), "reading Ada's timeline");
    expect.ok(timeline.entries.some((e) => e.type === 'review' && e.refId === review.id), 'and shows on her timeline');
  },

  'reputation.review.list.ac7': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: [{ rating: 5, body: 'Acme only.' }] });
    const acme = await reviewByBody(h, expect, source.id, 'Acme only.');
    const birch = await reviewsOf(h, expect, {}, BIRCH_ADMIN, 'Birch');
    expect.ok(!birch.some((r) => r.id === acme.id), "Birch's list holds none of Acme's reviews");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.ReviewGet, { id: acme.id }), 'not_found', "Birch's Admin fetching Acme's review by id");
  },
} satisfies Bindings;

