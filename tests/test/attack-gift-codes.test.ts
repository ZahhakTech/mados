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

const check = (name: string) => attackCheck('gift-codes.ts', name, { h, expect: acceptanceExpect });

describe("a gift card's code", () => {
  it('regression: a Role that may only view Payments lists each gift card by its last 4 characters, never its code', async () => {
    await check('a Role that may only view Payments lists each gift card by its last 4 characters, never its code');
  }, 300_000);

  it('regression: a redemption answers the code masked, and no Activity log line about the card holds its code', async () => {
    await check('a redemption answers the code masked, and no Activity log line about the card holds its code');
  }, 300_000);

  it("regression: a payment by gift card notes the card by its last 4 characters, in the checkout's answer and a refund's", async () => {
    await check("a payment by gift card notes the card by its last 4 characters, in the checkout's answer and a refund's");
  }, 300_000);
});
