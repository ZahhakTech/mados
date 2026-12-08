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

const run = (name: string) => attackCheck('workflows-forms.ts', name, { h, expect: acceptanceExpect });

describe('parked acceptance steps', () => {
  it('regression: a form trigger requiring the terms enrols a submission that left them unticked (workflows.trigger.form.ac6)', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.submit', 'workflows.create', 'workflows.publish');
    await run('a form trigger requiring the terms enrols no one who left them unticked');
  }, 300_000);
});
