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

const run = (name: string) => attackCheck('merge-members.ts', name, { h, expect: acceptanceExpect });

describe('merging Members of the Client portal', () => {
  it('regression: merging two Members is refused at apply too, as invalid_input on previewId naming the portal', async (ctx) => {
    needs(ctx, 'contacts.merge.preview', 'contacts.merge.apply', 'memberships.members.invite');
    await run('merging two Members is refused at apply too, naming the portal, and nothing merges');
  }, 600_000);

  it('a Member and a Contact who is no Member merge as before', async (ctx) => {
    needs(ctx, 'contacts.merge.preview', 'contacts.merge.apply', 'memberships.members.invite');
    await run('a Member and a Contact who is no Member merge as before');
  }, 600_000);
});
