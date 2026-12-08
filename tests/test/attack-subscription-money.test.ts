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

const check = <T = unknown>(name: string) => attackCheck<T>('subscription-money.ts', name, { h, expect: acceptanceExpect });

describe('a subscription moved while its renewal is unanswered', () => {
  it('regression: a renewal the provider answers after the move finished charges the period a second time, on the old account', async () => {
    const out = await check<{ price: number; kept: number; payments: unknown[] }>('a renewal the provider has not answered when a move finishes is the period charged once');
    vexpect(out.kept, `the period's payments: ${JSON.stringify(out.payments)}`).toBe(out.price);
  }, 300_000);
});

describe("a product's tax rate on its subscriptions' charges", () => {
  it('regression: a checkout subscription with a tax rate renews without the tax', async () => {
    vexpect(await check('a checkout subscription with a tax rate renews with the tax')).toEqual({ checkout: 120_000_000, renewal: 120_000_000 });
  }, 300_000);

  it('regression: a subscription staff start on a saved card charges no tax', async () => {
    vexpect(await check('a subscription staff start on a saved card charges the tax')).toEqual({ first: 120_000_000 });
  }, 300_000);

  it('regression: a change to a dearer price prorates without the tax', async () => {
    const out = await check<{ subtotal: number | null; tax: number | null; total: number | null }>('a change to a dearer price prorates with the tax');
    const subtotal = out.subtotal ?? 0;
    const tax = out.tax ?? 0;
    vexpect({ taxed: tax > 0 && Math.abs(tax - subtotal * 0.2) <= 10_000, adds: out.total === subtotal + tax }, JSON.stringify(out)).toEqual({ taxed: true, adds: true });
  }, 300_000);
});
