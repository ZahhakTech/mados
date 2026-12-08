// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect as vexpect, it } from 'vitest';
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

describe("a computer-use task after its agent's Grant is revoked", () => {
  it("regression: a computer-use task goes on asking its model after its agent's Grant is revoked", async () => {
    const out = await attackCheck<{ status: string; asksAfter: number; report: string }>('computer-use.ts', "a computer-use task its agent started stops at its next step once the agent's Grant is revoked", { h, expect: acceptanceExpect });
    vexpect({ status: out.status, asksAfter: out.asksAfter }, out.report).toEqual({ status: 'stopped', asksAfter: 0 });
  }, 300_000);
});
