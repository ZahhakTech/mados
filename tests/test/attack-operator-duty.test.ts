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

const check = (name: string) => attackCheck('operator-duty.ts', name, { h, expect: acceptanceExpect });

describe("an Operator's duty from our queue", () => {
  it('regression: a duty is done once: a second do is refused and changes nothing more', async () => {
    await check('a duty is done once: a second do is refused and changes nothing more');
  }, 300_000);

  it('regression: a duty closes when the business decides the report: the Operator can no longer do it', async () => {
    await check('a duty closes when the business decides the report: the Operator can no longer do it');
  }, 300_000);

  it('regression: a duty row naming another tool answers as a missing duty, and that tool never runs', async () => {
    await check('a duty row naming another tool answers as a missing duty, and that tool never runs');
  }, 300_000);

  it("regression: nobody but an Operator does a duty: the business's Owner is refused", async () => {
    await check("nobody but an Operator does a duty: the business's Owner is refused");
  }, 300_000);
});
