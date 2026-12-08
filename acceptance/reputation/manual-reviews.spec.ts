// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { BIRCH_ADMIN, DAY, M, SAM, asLacking, call, connectSite, done, handReview, loggedBy, published, shown, mentions, now, refused, rest, reviewsOf, undoLast } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'reputation.review.add.ac1': ['reviews.list'],
  'reputation.review.add.ac4': ['review-sources.connect', 'review-widgets.create', 'review-widgets.update', 'review-widgets.show'],
  'reputation.review.add.ac5': ['reviews.get', 'activity-log.undo'],
  'reputation.review.add.ac6': ['reviews.get'],
};

function lastFriday(ms: number): string {
  const d = new Date(ms);
  const back = ((d.getUTCDay() + 7 - 5) % 7) || 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back, 12)).toISOString();
}

export default {
  'reputation.review.add.ac1': async ({ h, expect }) => {
    const leftAt = lastFriday(now(h));
    const made = await handReview(h, expect, { rating: 5, body: 'Lovely service on Friday.', author: 'Bob', leftAt });
    const listed = (await reviewsOf(h, expect, { site: 'manual' })).find((r) => r.id === made.id);
    expect.ok(listed !== undefined, 'it shows in the list');
    expect.equal({ addedByHand: listed?.addedByHand, label: listed?.siteLabel, rating: listed?.rating, author: listed?.author, day: listed?.leftAt.slice(0, 10) }, { addedByHand: true, label: 'Added by hand', rating: 5, author: 'Bob', day: leftAt.slice(0, 10) }, 'labelled as added by hand, from Bob, dated last Friday');
    await loggedBy(h, expect, made.id, SAM, 'adding it');
  },

  'reputation.review.add.ac2': async ({ h, expect }) => {
    await asLacking(h, 'reputation', ['create'], async (d) => refused(expect, await call(d, M.ReviewCreate, { rating: 4, body: 'Nice.' }), 'forbidden', 'adding a review'));
  },

  'reputation.review.add.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, SAM), M.ReviewCreate, { rating: 6, body: 'Off the scale.' }), 'invalid_input', 'adding a 6-star review', 'rating');
    mentions(expect, message, ['1 to 5'], 'it says ratings run from 1 to 5');
  },

  'reputation.review.add.ac5': async ({ h, expect }) => {
    const made = await handReview(h, expect, { rating: 4, body: 'Quick and friendly.', author: 'Bob', leftAt: new Date(now(h) - DAY).toISOString() });
    await done(expect, rest(h, SAM), M.ReviewUpdate, { id: made.id, body: 'Quick, friendly, and cheap.' }, 'changing its text');
    await undoLast(h, expect, rest(h, SAM), made.id, 'undoing the change');
    const after = await done(expect, rest(h, SAM), M.ReviewGet, { id: made.id }, 'reading the review');
    expect.equal(after.body, 'Quick and friendly.', 'the previous text is back');
  },

  'reputation.review.add.ac6': async ({ h, expect }) => {
    const made = await handReview(h, expect, { rating: 3, body: 'Comment card from the desk.' });
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.ReviewUpdate, { id: made.id, body: 'Changed by Birch.' }), 'not_found', "Birch's Admin editing Acme's review by id");
    const after = await done(expect, rest(h, SAM), M.ReviewGet, { id: made.id }, 'reading the review');
    expect.equal(after.body, 'Comment card from the desk.', 'the review is unchanged');
  },
  'reputation.review.add.ac4': async ({ h, expect }) => {
    const { source } = await connectSite(h, expect, { reviews: [{ rating: 5, body: 'From the site.' }] });
    const made = await handReview(h, expect, { rating: 5, body: 'From a comment card.', author: 'Bob' });
    const widget = await published(h, expect, [source.id], 1);
    const seen = await shown(h, expect, widget.url);
    const mine = seen.reviews.find((r) => r.id === made.id);
    expect.equal(mine?.siteLabel ?? null, 'Added by hand', 'the review shows with its added-by-hand label');
  },

} satisfies Bindings;

export const failing: Bindings = {};
