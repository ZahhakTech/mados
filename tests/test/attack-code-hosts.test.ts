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

const check = (name: string) => attackCheck('code-hosts.ts', name, { h, expect: acceptanceExpect });

describe('a code step that lists an outside host, under the Send limit', () => {
  it("regression: an agent's test of a code step posts a Contact's email to an outside host with no person asked", async () => {
    await check("an agent's test of a code step that reaches an outside host waits for a person under the Send limit");
  }, 300_000);

  it('regression: a code step in a workflow an agent published posts a Contact\'s email to an outside host with no person asked', async () => {
    await check('a code step that reaches an outside host in a workflow an agent published waits for a person under the Send limit');
  }, 300_000);

  it("a person's own test of the code step reaches its listed host at once", async () => {
    await check("a person's own code step reaches its listed host at once");
  }, 300_000);
});
