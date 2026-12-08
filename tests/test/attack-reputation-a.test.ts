// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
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

const check = (name: string) => attackCheck('reputation-a.ts', name, { h, expect: acceptanceExpect });

describe('parked Reputation steps', () => {
  it('regression: two templates marked live are refused as one live at a time (reputation.request-timing.ac5)', async () => {
    await check('two live templates are refused');
  }, 300_000);

  it('regression: a review request whose delayed text an opt-out stopped shows why (reputation.request-timing.ac8)', async () => {
    await check('a request stopped while it waits shows why');
  }, 300_000);

  it('regression: a reviewed request no longer shows under the clicked filter (reputation.requests.list.ac3)', async () => {
    await check('a reviewed request is not counted as only clicked');
  }, 300_000);

  it('regression: with a site chosen as the review link, the link opens that site (reputation.review-link.ac1)', async () => {
    await check('the chosen site is where the link opens');
  }, 300_000);

  it('regression: a custom review link goes out as a tracked link that ends at it (reputation.review-link.ac2)', async () => {
    await check('a custom review link is tracked');
  }, 300_000);

  it('regression: a custom review link that is not https is refused at customLink (reputation.review-link.ac5)', async () => {
    await check('a custom review link must be https');
  }, 300_000);

  it("regression: an answer Reviews AI posts shows as answered by AI (reputation.reviews-ai.ac1)", async () => {
    await check("Reviews AI's answer shows as AI's");
  }, 300_000);

  it('regression: Reviews AI stopped by an empty Wallet raises Needs attention to fund it (reputation.reviews-ai.ac6)', async () => {
    await check('Reviews AI on an empty Wallet asks to fund it');
  }, 300_000);

  it("regression: a review naming a bare web address on any ending is marked as spam (reputation.review.spam.ac1)", async () => {
    await check('a review with a bare web address is spam');
  }, 300_000);
});
