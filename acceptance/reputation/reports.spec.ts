// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN,
  M,
  PROFILE,
  SAM,
  asLacking,
  assistantOf,
  call,
  connectSite,
  done,
  fakeSite,
  fifteenMinutes,
  leftAndRead,
  mentions,
  now,
  refused,
  rest,
  reviewByBody,
  words,
} from './helpers.ts';

const BASE = ['review-sources.connect', 'reviews.list'];

export const uses: BindingFile['uses'] = {
  'reputation.review.report.ac1': [...BASE, 'reviews.get'],
  'reputation.review.report.ac2': BASE,
  'reputation.review.report.ac3': BASE,
  'reputation.review.report.ac4': BASE,
  'reputation.review.report.ac5': BASE,
  'reputation.review.report.ac6': BASE,
};

export default {
  'reputation.review.report.ac1': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const left = fakeSite(h).leave(connected.ref, { rating: 1, body: 'Buy cheap watches at spam.example', author: 'Bot' });
    await fifteenMinutes(h);
    const review = await reviewByBody(h, expect, connected.source.id, left.body);
    const out = await done(expect, rest(h, SAM), M.ReviewReport, { id: review.id, reason: 'spam' }, 'reporting it as spam');
    expect.equal(out.review.report.status, 'reported', 'the review shows as reported');
    expect.equal(fakeSite(h).reports(connected.ref).map((r) => [r.reviewId, r.reason]), [[left.id, 'spam']], 'the report reaches the site');
    fakeSite(h).remove(connected.ref, left.id);
    await fifteenMinutes(h);
    const after = await done(expect, rest(h, SAM), M.ReviewGet, { id: review.id }, 'reading the review');
    expect.equal({ removed: after.removed, status: after.report.status }, { removed: true, status: 'removed' }, 'then as removed after the next sync');
  },

  'reputation.review.report.ac2': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 1, body: 'Rude remarks here.', author: 'Troll' });
    await asLacking(h, 'reputation', ['edit'], async (d) => refused(expect, await call(d, M.ReviewReport, { id: review.id, reason: 'offensive' }), 'forbidden', 'reporting it'));
    expect.equal(fakeSite(h).reports(connected.ref).length, 0, 'nothing is sent');
  },

  'reputation.review.report.ac3': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 1, body: 'Fake review from a rival.', author: 'Rival' });
    const day = new Date(now(h)).toISOString().slice(0, 10);
    await done(expect, rest(h, SAM), M.ReviewReport, { id: review.id, reason: 'conflict-of-interest' }, 'reporting it the first time');
    const message = refused(expect, await call(rest(h, SAM), M.ReviewReport, { id: review.id, reason: 'spam' }), 'invalid_input', 'reporting it again');
    mentions(expect, message, ['already reported', day], 'the error says it is already reported and gives the date');
    expect.equal(fakeSite(h).reports(connected.ref).length, 1, 'no second report reaches the site');
  },

  'reputation.review.report.ac4': async ({ h, expect }) => {
    const connected = await connectSite(h, expect, { site: PROFILE, reviews: [{ rating: 1, body: 'Off-topic rant about parking.', author: 'Quinn' }] });
    const review = await reviewByBody(h, expect, connected.source.id, 'Off-topic rant about parking.');
    const out = await done(expect, rest(h, SAM), M.ReviewReport, { id: review.id, reason: 'off-topic' }, 'reporting it');
    expect.ok(out.reportUrl !== null && out.reportUrl.startsWith('https://'), `they get a link to the site's own reporting page (${String(out.reportUrl)})`);
    const recorded = await done(expect, rest(h, SAM), M.ReportUpdate, { id: review.id, status: 'reported-outside' }, 'recording the report made on the site');
    expect.equal(recorded.report.status, 'reported-outside', 'the review shows as reported outside the app once they record it');
  },

  'reputation.review.report.ac5': async ({ h, expect }) => {
    const connected = await connectSite(h, expect, { site: PROFILE, reviews: [{ rating: 1, body: 'Spammy words.', author: 'Spam' }] });
    const review = await reviewByBody(h, expect, connected.source.id, 'Spammy words.');
    const outcome = await call(assistantOf(h).driver, M.ReviewReport, { id: review.id, reason: 'spam' });
    expect.refused(outcome, 'closed_to_surface', 'the assistant reporting the review');
    mentions(expect, words(outcome), ['outside agents'], 'the response says the provider closes this to outside agents');
  },

  'reputation.review.report.ac6': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 1, body: 'Report me from Birch.', author: 'Anon' });
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.ReviewReport, { id: review.id, reason: 'spam' }), 'not_found', "Birch's Admin reporting Acme's review by id");
    expect.equal(fakeSite(h).reports(connected.ref).length, 0, 'nothing reaches the site');
  },
} satisfies Bindings;
