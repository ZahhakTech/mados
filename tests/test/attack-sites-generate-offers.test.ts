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

const check = <T = void>(name: string) => attackCheck<T>('sites-generate-offers.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the Calendar a drafted booking page frames, by what it charges', () => {
  it('with only Calendars that charge, a free offer keeps the best match and its note names the Calendar and its price', () => check('with only Calendars that charge, a free offer keeps the best match and its note names the Calendar and its price'), T);
  it("with a free Calendar too, a free offer frames a free one whatever the model picked, and another Sub-account's Calendars are never offered", () => check("with a free Calendar too, a free offer frames a free one whatever the model picked, and another Sub-account's Calendars are never offered"), T);

  let paid: { framed: string | null; notes: string[] } | undefined;
  it('a paid session whose description only holds the word free has its booking step frame one Calendar', async () => {
    paid = await check<{ framed: string | null; notes: string[] }>('a paid session whose description only holds the word free keeps the Calendar the model picked');
  }, T);

  it('regression: "a paid whitening session ... feel free to ask questions first" is not a free offer: the paid Calendar the model picked is framed', () => {
    if (paid === undefined) throw new Error('the check above did not answer, so there is nothing to read');
    expect(paid.framed, `the Calendar the booking step frames (notes ${JSON.stringify(paid.notes)})`).toBe('Whitening session');
  });
});

describe('the steps a funnel plans', () => {
  let quotes: { two: number; three: number; ebook: number } | undefined;

  it('a funnel that books plans 3 steps unless told, the booking on a step of its own; an explicit count is kept', async () => {
    quotes = await check<{ two: number; three: number; ebook: number }>('a funnel that books plans 3 steps unless told, the booking on a step of its own; an explicit count is kept');
  }, T);

  it('regression: a funnel giving away a free e-book does not book: it plans, and is quoted and held for, 2 steps', () => {
    if (quotes === undefined) throw new Error('the check above did not answer, so there is nothing to read');
    expect(quotes.ebook, `the most a funnel giving away a free e-book costs (2 steps ${quotes.two}, 3 steps ${quotes.three})`).toBe(quotes.two);
  });
});

describe("a provider's own words", () => {
  it('reach no refusal: a model with no answer, a request turned down and a failed web search say it in ours', () => check("a provider's own words reach no refusal: a model with no answer, a request turned down and a failed web search say it in ours"), T);
  it("reach no draft: its stopped words, its Notification and its note of pictures not made hold none of the provider's", () => check("a draft the provider fails says so in our words: its stopped words, its Notification and its note of pictures not made hold none of the provider's"), T);
});
