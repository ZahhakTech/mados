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

const check = (name: string) => attackCheck('metric-sight.ts', name, { h, expect: acceptanceExpect });

describe("a custom Metric over Opportunities, as a viewer's Role sees it", () => {
  it("regression: a User with no right in Opportunities reads their ids and names, and their count, through an Admin's custom Metric", async () => {
    await check("a User with no right in Opportunities gets none of them through an Admin's custom Metric");
  }, 300_000);

  it("regression: a User limited out of a pipeline reads its Opportunities through an Admin's custom Metric", async () => {
    await check("a User limited out of a pipeline gets none of its Opportunities through an Admin's custom Metric");
  }, 300_000);
});

describe("won revenue, as the Opportunity's own sight allows", () => {
  it("regression: won revenue counts a limited pipeline's won Opportunities for a User limited out of it", async () => {
    await check('won revenue counts no won Opportunity of a pipeline its viewer is limited out of');
  }, 300_000);

  it("regression: an assigned-only User's won revenue counts an Opportunity she does not see because she owns its Contact", async () => {
    await check("an assigned-only User's won revenue counts no Opportunity she does not see, though she owns its Contact");
  }, 300_000);

  it('regression: won revenue answers the sum of the value field to a Role that hides it', async () => {
    await check('won revenue shows no sum of the value field to a Role that hides it');
  }, 300_000);
});

it('keeps monetary zeroes and field restrictions when the reporting period has no matching facts', async () => {
  await check('an empty period keeps monetary zeroes and enforces hidden report fields');
});
