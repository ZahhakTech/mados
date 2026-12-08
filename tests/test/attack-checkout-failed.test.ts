// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect as vexpect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect as expect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Left = { checkout: string | undefined; giftCard: number | undefined; stock: number | undefined; redemptions: number | undefined };

describe('a checkout whose card payment the provider settles as failed', () => {
  it('regression: gives back the 20 USD on the gift card, the 2 in stock and the coupon use, and the same payment.failed again changes nothing', async () => {
    const out = await attackCheck<{ after: Left; again: Left }>('checkout-failed.ts', 'a failed checkout gives back the gift card, the stock and the coupon use', { h, expect });
    const whole: Left = { checkout: 'failed', giftCard: 20_000_000, stock: 5, redemptions: 0 };
    vexpect(out).toEqual({ after: whole, again: whole });
  });
});

describe('a charge or refund the provider took but has not answered', () => {
  it('regression: a checkout charge of unknown outcome is never recorded from its signed event, and paying again charges twice', async () => {
    const out = await attackCheck<{ charges: number[]; recorded: string[]; again: string }>('checkout-failed.ts', 'a checkout charge the provider settles later', { h, expect });
    vexpect({ charges: out.charges, recorded: out.recorded }, `paying again answered ${out.again}`).toEqual({ charges: [77_000_000], recorded: ['succeeded'] });
  });

  it('regression: a refund of unknown outcome is recorded by its signed event and again by the retry', async () => {
    const out = await attackCheck<{ ledger: number; atProvider: number; refunds: string[] }>('checkout-failed.ts', 'a refund the provider made but never answered', { h, expect });
    vexpect(out).toEqual({ ledger: 40_000_000, atProvider: 40_000_000, refunds: ["succeeded with the provider's id"] });
  });
});
