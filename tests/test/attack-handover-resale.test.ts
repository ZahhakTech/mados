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

const run = (name: string) => attackCheck('handover-resale.ts', name, { h, expect: acceptanceExpect });

describe('a handover of a Sub-account holding resold products', () => {
  it('regression: accepting the handover uninstalls the Apps the old Account resold to it, and ends every resold subscription there', async (ctx) => {
    needs(ctx, 'handovers.start', 'handovers.accept', 'marketplace.resale.set', 'reselling.subscribe', 'apps.install');
    await run('accepting a handover uninstalls the resold Apps and ends every resold subscription in the old Account');
  }, 600_000);
});
