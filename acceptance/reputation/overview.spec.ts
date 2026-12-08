// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as RP from '../contracts/reporting.ts';
import type { In } from '../contracts/shared.ts';
import { BIRCH_ADMIN, M, SAM, asLacking, assistantOf, call, connectSite, done, fakeSite, fifteenMinutes, mentions, poll, refused, rest, reviewsOf } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'reputation.overview.ac1': ['review-sources.connect', 'reviews.list', 'reviews.reply'],
  'reputation.overview.ac2': ['review-sources.connect'],
  'reputation.overview.ac3': [],
  'reputation.overview.ac4': ['review-sources.connect'],
  'reputation.overview.ac5': ['review-sources.connect', 'reviews.list', 'reviews.reply'],
  'reputation.overview.ac6': ['review-sources.connect'],
};

function month(h: Harness, back: number): { from: string; to: string; day: (d: number) => string } {
  const now = new Date(h.clock.now());
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + 1, 1));
  return { from: from.toISOString(), to: to.toISOString(), day: (d) => new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), d, 12)).toISOString() };
}

const bySource = (sourceId: string) => ({ field: 'sourceId', op: 'is', value: sourceId }) as const;

async function figure(h: Harness, expect: Expect, metric: string, period: { from: string; to: string }, extra: Partial<In<typeof RP.MetricQuery>> = {}, d = rest(h, SAM)): Promise<number | null> {
  const out = await done(expect, d, RP.MetricQuery, { metric, period: { from: period.from, to: period.to }, ...extra }, `reading ${metric}`);
  return out.total.value;
}

async function reaches(h: Harness, expect: Expect, metric: string, period: { from: string; to: string }, want: number, extra: Partial<In<typeof RP.MetricQuery>> = {}, d = rest(h, SAM)): Promise<number | null> {
  let last: number | null = null;
  await poll(async () => {
    last = await figure(h, expect, metric, period, extra, d);
    return last === want ? true : null;
  }, `${metric} reaching ${want}`, 30_000).catch(() => undefined);
  return last;
}

async function lastMonth(h: Harness, expect: Expect) {
  const m = month(h, 1);
  const ratings = [5, 5, 5, 5, 4, 4, 4, 4];
  const { source } = await connectSite(h, expect, { reviews: ratings.map((rating, i) => ({ rating, body: `Last month ${i + 1}.`, author: `Visitor ${i + 1}`, leftAt: m.day(3 + i) })) });
  const reviews = await reviewsOf(h, expect, { sourceId: source.id });
  for (const r of reviews.slice(0, 6)) await done(expect, rest(h, SAM), M.ReviewReply, { id: r.id, body: 'Thank you!' }, 'replying');
  return { m, source };
}

export default {
  'reputation.overview.ac1': async ({ h, expect }) => {
    const { m, source } = await lastMonth(h, expect);
    const filter = bySource(source.id);
    expect.equal(await reaches(h, expect, 'reputation.reviews', m, 8, { filter }), 8, 'it shows 8 reviews');
    expect.equal(await reaches(h, expect, 'reputation.average-rating', m, 4.5, { filter }), 4.5, 'an average of 4.5');
    expect.equal(await reaches(h, expect, 'reputation.reply-rate', m, 0.75, { filter }), 0.75, 'and a reply rate of 75%');
  },

  'reputation.overview.ac3': async ({ h, expect }) => {
    const m = month(h, 1);
    const message = refused(expect, await call(rest(h, SAM), RP.MetricQuery, { metric: 'reputation.reviews', period: { from: m.to, to: m.from } }), 'invalid_input', 'a period that ends before it starts', 'period');
    mentions(expect, message, ['not valid'], 'the error says the period is not valid');
  },

  'reputation.overview.ac4': async ({ h, expect }) => {
    const march = month(h, 2);
    const april = month(h, 1);
    const connected = await connectSite(h, expect, { reviews: [{ rating: 2, body: 'Left in March.', author: 'Mara', leftAt: march.day(12) }] });
    const filter = bySource(connected.source.id);
    expect.equal(await reaches(h, expect, 'reputation.reviews', march, 1, { filter }), 1, 'the review counts in March');
    const left = fakeSite(h).reviews(connected.ref).find((r) => r.body === 'Left in March.');
    fakeSite(h).edit(connected.ref, left?.id ?? '', { rating: 4 });
    await fifteenMinutes(h);
    expect.equal(await reaches(h, expect, 'reputation.average-rating', march, 4, { filter }), 4, 'with 4 stars after the change');
    expect.equal(await figure(h, expect, 'reputation.reviews', march, { filter }), 1, 'still once in March');
    expect.equal(await figure(h, expect, 'reputation.reviews', april, { filter }), 0, "and April's count is unchanged");
  },

  'reputation.overview.ac5': async ({ h, expect }) => {
    const { m, source } = await lastMonth(h, expect);
    const filter = bySource(source.id);
    await reaches(h, expect, 'reputation.reply-rate', m, 0.75, { filter });
    const { driver } = assistantOf(h);
    for (const metric of ['reputation.reviews', 'reputation.average-rating', 'reputation.reply-rate']) {
      const web = await figure(h, expect, metric, m, { filter });
      const mcp = await figure(h, expect, metric, m, { filter }, driver);
      expect.equal(mcp, web, `the assistant gets the same ${metric} as the web (${String(web)})`);
    }
  },

  'reputation.overview.ac6': async ({ h, expect }) => {
    const m = month(h, 1);
    await lastMonth(h, expect);
    await connectSite(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch', reviews: [5, 3].map((rating, i) => ({ rating, body: `Birch ${i}.`, leftAt: m.day(5 + i) })) });
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    expect.equal(await reaches(h, expect, 'reputation.reviews', m, 2, {}, birch), 2, "Birch's overview counts only Birch's 2 reviews");
    expect.equal(await figure(h, expect, 'reputation.average-rating', m, {}, birch), 4, 'and their average');
  },
  'reputation.overview.ac2': async ({ h, expect }) => {
    await connectSite(h, expect, { reviews: [{ rating: 5, body: 'Counted.' }] });
    const m = month(h, 0);
    await asLacking(h, 'reputation', ['view'], async (d) => refused(expect, await call(d, RP.MetricQuery, { metric: 'reputation.reviews', period: { from: m.from, to: m.to } }), 'forbidden', 'opening the overview'));
  },
} satisfies Bindings;

export const failing: Bindings = {};
