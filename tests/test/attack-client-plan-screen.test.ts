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

const check = (name: string) => attackCheck('client-plan-screen.ts', name, { h, expect: acceptanceExpect });

describe("A Client plan made on the agency's screen", () => {
  it('regression: a Client plan made on the screen with every feature ticked keeps Workflows and AI on for a Sub-account on it (account.client-plan.create.ac8)', async () => {
    await check('a Client plan made on the screen with every feature ticked keeps every module on');
  }, 300_000);
});
