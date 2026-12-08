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

const check = (name: string) => attackCheck('hours-override.ts', name, { h, expect: acceptanceExpect });

describe("business hours from the Account's unlocked Shared item", () => {
  it("regression: a Sub-account's overridden copy of the Account's hours reads as its own (shared-items.override.ac8)", async () => {
    await check("a Sub-account's overridden copy of the Account's hours reads as its own");
  }, 300_000);
});
