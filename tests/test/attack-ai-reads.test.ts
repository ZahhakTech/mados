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

const run = (name: string) => attackCheck('ai-reads.ts', name, { h, expect: acceptanceExpect });

describe('the AI screens\' reads', () => {
  it('regression: live-ai-agents.options lists exactly the tools an agent accepts, the standard fields and the models, its default among them; a User without view in AI is refused', async () => {
    await run('live-ai-agents.options answers the tools an agent accepts, the standard fields and the approved models');
  }, 300_000);

  it("regression: knowledge-bases.get and .list name a table source's table (the id the table tools take), null for other sources, and never another Sub-account's", async () => {
    await run("knowledge-bases.get and .list name each table source's table, and null for every other source");
  }, 300_000);
});
