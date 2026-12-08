// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

describe("a checkout's upsell", () => {
  it("regression: a visitor names any price as a checkout's upsell, and the payer's card is charged 100 of it after paying, with no agreement shown", async () => {
    const out = await attackCheck<Record<string, unknown>>('checkouts.ts', 'an upsell offered, agreed to and bought', { h, expect: acceptanceExpect });
    expect(out).toEqual({ byVisitor: 'forbidden', agreementShown: true, hundred: 'invalid_input', one: 'ok', charges: [10_000_000, 25_000_000] });
  });
});
