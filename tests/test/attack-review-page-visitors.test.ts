// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;
const check = (name: string) => attackCheck('review-page-visitors.ts', name, { h, expect: acceptanceExpect });

describe('the business a visitor sees on the review page', () => {
  it("is the Sub-account's name, logo and website alone: no phone, email, contact name or address, nothing of another Sub-account or Account, whichever Sub-account the visitor's session names", async () => {
    await check('a visitor sees the business: its name, logo and website alone');
  }, SLOW);

  it("shows a logo only for a live image of the Sub-account's own media library: never another Sub-account's or Account's image, a PDF, a Contact's file, a missing id or an image in the trash", async () => {
    await check("the logo is only a live image of the Sub-account's own library");
  }, SLOW);

  it('is read inside review-pages.get, with the media reader also validating business logos: neither reader answers a direct caller on any surface', async () => {
    await check('the business reads run only inside the review page');
  }, SLOW);
});

describe('an unpublished review page', () => {
  it('is not found to a signed-out visitor opening it, picking a site or sending feedback, with or without a request, on every surface, and records nothing; published again, the same calls go through', async () => {
    await check('a draft is not found to a visitor through any of the three visitor tools');
  }, SLOW);

  it("is unpublished only by staff with edit in Reputation, in their own Sub-account: never a Role without edit, a User who does not reach it, a visitor, a narrow Grant or the Owner at Account scope; a repeat logs nothing; undo puts it back either way", async () => {
    await check('review-pages.unpublish: who may, and its undo');
  }, SLOW);
});

describe("the Overview's review link step", () => {
  it("never ticks on publishing, unpublishing or undoing either, nor on a change that changes nothing, nor on another Sub-account's change; it ticks on a change of the page's words", async () => {
    await check('the review link step ticks on a change of the content, never on publishing');
  }, SLOW);
});
