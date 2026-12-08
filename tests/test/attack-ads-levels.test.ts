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

const check = (name: string) => attackCheck('ads-levels.ts', name, { h, expect: acceptanceExpect });

describe('parked ads studio steps', () => {
  it('regression: an Ad campaign read for a period that ends before it starts is refused naming the period (marketing.ads.figures.ac4)', async () => {
    await check('a period that ends before it starts is refused naming the period');
  }, 300_000);

  it('regression: drafting an ad with a picture without create in Media answers the permission error and drafts nothing (marketing.ads.draft.ac7)', async () => {
    await check('drafting an ad with a picture needs create in Media');
  }, 300_000);

  it("regression: a rule's pause the network refused reaches Needs attention with the network's reason (marketing.ads.rules.ac6)", async () => {
    await check("a rule's pause the network refused shows in Needs attention");
  }, 300_000);

  it("regression: picking a dataset the ad account's network does not hold is refused naming it (marketing.ads.datasets.ac5)", async () => {
    await check('picking a dataset the network does not hold is refused naming it');
  }, 300_000);

  it("regression: the score's fix for an Ad campaign with no Ad set names that Ad campaign (marketing.ads.score.ac2)", async () => {
    await check("the score's fix for an Ad campaign with no Ad set names that Ad campaign");
  }, 300_000);

  it("regression: the score's fix for an Ad set with no ad names that Ad set (marketing.ads.score.ac3)", async () => {
    await check("the score's fix for an Ad set with no ad names that Ad set");
  }, 300_000);

  it("regression: a Role with only view in Marketing is offered no create or change control in Ad Manager (marketing.ads.manager.ac13)", async () => {
    await check('a Role with only view in Marketing is offered no create or change in Ad Manager');
  }, 300_000);
});
