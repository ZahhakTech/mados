// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest';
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

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const run = (name: string) => attackCheck('imports.ts', name, { h, expect: acceptanceExpect });

describe('parked acceptance steps', () => {
  it("regression: an imported SMS opt-out does not block a User's text (platform.import.history.ac3)", async (ctx) => {
    needs(ctx, 'imports.start', 'imports.get', 'conversations.send', 'consent.list');
    await run("an imported SMS opt-out blocks a User's text");
  }, 300_000);
});
