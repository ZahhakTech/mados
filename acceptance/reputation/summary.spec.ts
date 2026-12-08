// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { aiUsage, aiUsageUntil, charged, newSince, script, sent, settleUsage, mark } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { ADMIN, BIRCH_ADMIN, MINUTE, SAM, asLacking, call, done, mentions, pass, refused, rest } from './helpers.ts';
import { RepSettingsUpdate, ReviewAdd, ReviewGone, SummaryGet, SummaryRefresh, allReviews } from './support-b.ts';

const BASE = ['reviews.create', 'reviews.list', 'wallet.usage.list', 'wallet.topups.create'];

export const uses: BindingFile['uses'] = {
  'reputation.review.summary.ac1': BASE,
  'reputation.review.summary.ac2': BASE,
  'reputation.review.summary.ac3': [...BASE, 'reviews.delete'],
  'reputation.review.summary.ac4': BASE,
  'reputation.review.summary.ac5': BASE,
  'reputation.review.summary.ac6': BASE,
};

const TEN = [
  [5, 'Arrived early and fixed the boiler in an hour.'],
  [5, 'Polite engineer who explained every step.'],
  [4, 'Good work on the shower, a little pricey.'],
  [4, 'The quote matched the bill to the penny.'],
  [5, 'Saved our Sunday lunch when the oven tripped.'],
  [3, 'Fine job but the van blocked our drive.'],
  [2, 'Had to call twice before anyone came.'],
  [5, 'Left the bathroom cleaner than they found it.'],
  [4, 'Quick to answer messages in the evening.'],
  [1, 'The tap dripped again a week later.'],
] as const;

async function reviewed(h: Harness, expect: Expect): Promise<readonly string[]> {
  await funded(h, expect);
  await done(expect, rest(h, ADMIN), RepSettingsUpdate, { reviewsSummary: true }, 'turning the summary on');
  const have = new Set((await allReviews(h, expect)).map((r) => r.body));
  for (const [rating, body] of TEN) if (!have.has(body)) await done(expect, rest(h, SAM), ReviewAdd, { rating, body, author: 'A customer' }, 'adding a review from a comment card');
  return TEN.map(([, body]) => body);
}

async function written(h: Harness, expect: Expect, text: string) {
  script(h, [{ text }]);
  return done(expect, rest(h, SAM), SummaryRefresh, {}, 'asking for a fresh summary');
}

async function usageNow(h: Harness, expect: Expect) {
  await settleUsage();
  return aiUsage(h, expect);
}

export default {
  'reputation.review.summary.ac1': async ({ h, expect }) => {
    const bodies = await reviewed(h, expect);
    const before = await usageNow(h, expect);
    const at = mark(h);
    const text = 'Customers praise the quick, tidy and polite visits and quotes that match the bill. A few found it hard to get through by phone, and one repair did not last.';
    await written(h, expect, text);
    const shown = await done(expect, rest(h, SAM), SummaryGet, {}, 'reading the summary');
    expect.equal([shown.on, shown.summary], [true, text], 'the summary shows, as the model wrote it');
    const prompt = sent(h, at).map((c) => c.prompt).join('\n');
    const missing = bodies.filter((b) => !prompt.includes(b));
    expect.ok(missing.length === 0, `it is drawn from those reviews: the model was given each one's words (missing: ${missing.join(' | ')})`);
    await aiUsageUntil(h, expect, (events) => charged(newSince(events, before)).length > 0, 'the summary charged to the Wallet');
    const charges = charged(newSince(await usageNow(h, expect), before));
    expect.equal(charges.length, 1, `the Wallet is charged once (${JSON.stringify(charges.map((c) => c.item))})`);
  },

  'reputation.review.summary.ac2': async ({ h, expect }) => {
    await reviewed(h, expect);
    const text = 'People like the tidy work and fair prices; some wanted faster replies.';
    await written(h, expect, text);
    await pass(h, MINUTE);
    const before = await usageNow(h, expect);
    const at = mark(h);
    const again = await done(expect, rest(h, SAM), SummaryGet, {}, 'reading the summary again');
    expect.equal(again.summary, text, 'the same summary shows');
    expect.equal(sent(h, at).length, 0, 'no model is asked');
    expect.equal(charged(newSince(await usageNow(h, expect), before)).length, 0, 'nothing more is charged');
  },

  'reputation.review.summary.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    for (const r of await allReviews(h, expect)) {
      if (!r.addedByHand) throw new Error(`Acme holds a review from ${r.siteLabel}, which only its site removes, so Acme cannot be made to have no reviews`);
      await done(expect, rest(h, SAM), ReviewGone, { id: r.id }, 'putting a review in the trash');
    }
    expect.equal((await allReviews(h, expect)).length, 0, 'Acme has no reviews');
    const before = await usageNow(h, expect);
    const at = mark(h);
    const message = refused(expect, await call(rest(h, SAM), SummaryRefresh, {}), 'invalid_input', 'asking for a fresh summary with no reviews');
    mentions(expect, message, ['no reviews'], 'saying there are no reviews to summarise');
    expect.equal(sent(h, at).length, 0, 'no model is asked');
    expect.equal(charged(newSince(await usageNow(h, expect), before)).length, 0, 'nothing is charged');
  },

  'reputation.review.summary.ac4': async ({ h, expect }) => {
    await reviewed(h, expect);
    const before = await done(expect, rest(h, SAM), SummaryGet, {}, 'reading the summary before');
    const at = mark(h);
    await withEmptyWallet(h, async () => {
      const message = refused(expect, await call(rest(h, SAM), SummaryRefresh, {}), 'quota_exceeded', 'asking for a fresh summary with an empty Wallet');
      mentions(expect, message, ['wallet', 'fund'], 'saying to fund the Wallet');
    });
    expect.equal(sent(h, at).length, 0, 'no model is asked');
    const after = await done(expect, rest(h, SAM), SummaryGet, {}, 'reading the summary after');
    expect.equal([after.summary, after.at], [before.summary, before.at], 'nothing is made');
  },

  'reputation.review.summary.ac5': async ({ h, expect }) => {
    await reviewed(h, expect);
    await written(h, expect, 'Customers value punctual, careful work.');
    await asLacking(h, 'reputation', ['view'], async (d) => refused(expect, await call(d, SummaryGet, {}), 'forbidden', 'reading the summary'));
  },

  'reputation.review.summary.ac6': async ({ h, expect }) => {
    const bodies = await reviewed(h, expect);
    const acme = 'Acme customers praise the boiler repairs and tidy engineers.';
    await written(h, expect, acme);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    await done(expect, birch, ReviewAdd, { rating: 5, body: 'Birch trimmed our hedges beautifully.', author: 'Nell Price' }, "adding a review to Birch's");
    const at = mark(h);
    script(h, [{ text: 'Birch customers love the hedge trimming.' }]);
    const theirs = await done(expect, birch, SummaryRefresh, {}, "Birch's Admin writing Birch's summary");
    const prompt = sent(h, at).map((c) => c.prompt).join('\n');
    const leaked = bodies.filter((b) => prompt.includes(b));
    expect.ok(leaked.length === 0, `Birch's summary is drawn from none of Acme's reviews (${leaked.join(' | ')})`);
    expect.ok(prompt.includes('Birch trimmed our hedges beautifully.'), "only from Birch's own");
    const read = await done(expect, birch, SummaryGet, {}, "Birch's Admin reading Birch's summary");
    expect.equal([read.summary, theirs.summary], ['Birch customers love the hedge trimming.', 'Birch customers love the hedge trimming.'], "Birch's summary is Birch's own");
    expect.ok(!(read.summary ?? '').includes(acme), "it says nothing of Acme's");
  },
} satisfies Bindings;
