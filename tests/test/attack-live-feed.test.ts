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

const check = (name: string) => attackCheck('live-feed.ts', name, { h, expect: acceptanceExpect });

describe('the live updates feed', () => {
  it("regression: a User who sees only assigned Contacts hears no change to a Contact they do not see, and hears their own", async () => {
    await check("a User who sees only assigned Contacts hears no change to a Contact they do not see, and hears their own");
  }, 300_000);

  it('holds: a User who sees every Record hears every Contact change', async () => {
    await check('a User who sees every Record hears every Contact change');
  }, 300_000);
});

describe('the live updates feed and pipelines limited to other Users', () => {
  it('regression: a User limited out of a pipeline hears the changes to its Opportunities', async () => {
    await check('a User limited out of a pipeline hears no change to its Opportunities, and hears one in a pipeline they see');
  }, 300_000);
});
