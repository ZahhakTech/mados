// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('reputation-screens.ts', name, { h, expect: acceptanceExpect });

describe('Reputation screens as a person sees them', () => {
  it('regression: Review sites with no review site to connect says so in plain words, keeps the Custom link card and never says "No site matches." with nothing typed (reputation.review-sources.grid.ac5)', async () => {
    await check('Review sites with no site to connect says so');
  }, 300_000);

  it('with no review site the tools say none can be connected over REST and the CLI, and a custom link set through them shows on the Custom link card, whose button opens Review link', async () => {
    const out = await attackCheck<{
      tools: Record<string, { sites: string; link: string; connect: string }>;
      custom: string;
      readBack: string | null;
      card: { shown: boolean; words: string };
      landed: string;
    }>('reputation-screens.ts', 'with no review site the tools say none can be connected and a custom link still shows', { h, expect: acceptanceExpect });
    for (const surface of ['rest', 'cli']) {
      const said = out.tools[surface];
      expect(said?.sites, `${surface}: review-sources.sites`).toBe('[]');
      for (const answer of [said?.link, said?.connect]) {
        expect(answer, `${surface}: review-sources.connect says no review site can be connected`).toMatch(/^invalid_input: /);
        expect(answer).toMatch(/no provider for it is set up/);
        expect(answer).toMatch(/Sites: none\./);
      }
    }
    expect(out.readBack, 'the custom link is kept').toBe(out.custom);
    expect(out.card.shown, `the Custom link card shows; the page says: ${out.card.words}`).toBe(true);
    expect(out.card.words, 'the card names the custom link').toContain(out.custom);
    expect(out.landed, "the card's button opens Review link").toBe('review-link');
  }, 300_000);

  it('regression: a Review widget preview with no review of the Sub-account\'s to draw is marked "Sample reviews" (reputation.widget.design.ac12)', async () => {
    await check('a preview of sample reviews is marked');
  }, 300_000);

  it('regression: with no review added by hand, the Review widget editor does not say the widget can be published as it is but that it will show no reviews until one is added (reputation.widget.design.ac13)', async () => {
    await check('a widget of hand-added reviews alone with none added says it shows none');
  }, 300_000);

  it('regression: Review link with no review site connected starts on "Your review page", with "Custom link" not selected and its address box hidden (reputation.review-link.ac8)', async () => {
    await check('Review link starts on the review page');
  }, 300_000);

  it('regression: Review balancing with fewer than two connected review sites shows as not in use, its switch disabled (reputation.review-link.ac9)', async () => {
    await check('Review balancing waits for two review sites');
  }, 300_000);

  it('regression: the public review page names the Sub-account\'s business on the page and in the browser tab, never the Brand (reputation.review-request.page.ac7)', async () => {
    await check('the review page names the business');
  }, 300_000);

  it('regression: the public review page with no connected review site shows the feedback form alone, with no "Leave your review on" part and no words about a site being connected (reputation.review-request.page.ac8)', async () => {
    await check('the review page with no site says nothing of sites');
  }, 300_000);

  it('regression: a review page nobody published or unpublished reads published (reputation.review-request.page.ac9)', async () => {
    await check('a review page is published from the start');
  }, 300_000);

  it('regression: a draft review page does not open to a signed-out visitor (reputation.review-request.page.ac10)', async () => {
    await check('a draft review page is not found signed out');
  }, 300_000);

  it('regression: every row of the Overview setup list opens its step when pressed, not only the first (reputation.get-started.ac8)', async () => {
    await check('every setup row opens its step');
  }, 300_000);

  it('regression: every row of the Video testimonials get-started list opens its step when pressed, not only the first (reputation.video-collector.ac11)', async () => {
    await check('every video get-started row opens its step');
  }, 300_000);

  it('regression: the Send review request dialog has one channel choice, not ticks plus a look-alike three-way switch (reputation.review-request.send.ac10)', async () => {
    await check('the send dialog has one channel choice');
  }, 300_000);

  it('regression: for a Contact with no phone the Send review request dialog never says text requests are ready (reputation.review-request.send.ac11)', async () => {
    await check('no phone is never ready for texts');
  }, 300_000);

  it('regression: the Send review request dialog warns that the review link goes to an unpublished page when the review page is a draft, and only then (reputation.review-request.send.ac12)', async () => {
    await check('a draft review page is warned of in the send dialog');
  }, 300_000);
});
