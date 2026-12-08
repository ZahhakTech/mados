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

const check = (name: string) => attackCheck('end-open-page.ts', name, { h, expect: acceptanceExpect });

describe('a payment for what has ended', () => {
  it('regression: a Client plan cancelled before its page was paid: the late payment ends it at the provider again and is refunded in full', async () => {
    await check('a Client plan cancelled before its page was paid: the late payment ends it at the provider again and is refunded in full');
  }, 300_000);

  it("regression: a subscription moved before it was paid: the old account's page paid late is ended there and refunded, and the new page stands", async () => {
    await check("a subscription moved before it was paid: the old account's page paid late is ended there and refunded, and the new page stands");
  }, 300_000);

  it('regression: a resold product cancelled before its page was paid: the late payment ends it at the provider again and is refunded in full', async () => {
    await check('a resold product cancelled before its page was paid: the late payment ends it at the provider again and is refunded in full');
  }, 300_000);

  it('holds: a payment for a plan still running is kept', async () => {
    await check('a payment for a plan still running is kept');
  }, 300_000);
});
