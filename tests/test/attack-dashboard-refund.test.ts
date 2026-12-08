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

describe("a refund made in the provider's dashboard while one of ours is pending", () => {
  it('regression: the dashboard refund is recorded on its own, ours is settled by its own event, and a retry records nothing more', async () => {
    const out = await attackCheck('dashboard-refund.ts', "a refund made in the provider's dashboard while one of ours is pending", { h, expect: acceptanceExpect });
    const both = { rows: ['succeeded ours', 'succeeded dashboard'], ledger: 80_000_000 };
    vexpect(out).toEqual({
      afterDashboard: { rows: ['pending none', 'succeeded dashboard'], ledger: 80_000_000 },
      afterOurs: both,
      afterRetry: both,
      atProvider: 80_000_000,
    });
  }, 300_000);
});

describe("a full refund made in the provider's dashboard undoes what the sale gave", () => {
  it("regression: an Offer's entitlement stays active after its payment is refunded in full in the provider's dashboard", async () => {
    const out = await attackCheck<{ delivered: string; before: boolean; opens: boolean; status: string | null }>('dashboard-refund.ts', "an Offer bought at checkout and refunded in full in the provider's dashboard", { h, expect: acceptanceExpect });
    vexpect(out).toMatchObject({ delivered: 'ok', before: true, opens: false });
    vexpect(out.status, 'the entitlement ends').not.toBe('active');
  }, 300_000);

  it("regression: an affiliate's commission stays owed after the sale is refunded in full in the provider's dashboard", async () => {
    const out = await attackCheck('dashboard-refund.ts', "an affiliate's sale refunded in full in the provider's dashboard", { h, expect: acceptanceExpect });
    vexpect(out).toEqual({ delivered: 'ok', statuses: ['reversed'], owed: 0 });
  }, 300_000);
});
