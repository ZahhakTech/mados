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

const check = (name: string) => attackCheck('money-renewals.ts', name, { h, expect: acceptanceExpect });

describe('what a renewal charges at the provider', () => {
  it("regression: a resold product's new price reaches the provider from each running subscription's renewal", async () => {
    await check("a resold product's new price reaches the provider from each running subscription's renewal");
  }, 300_000);

  it('regression: seats dropped before a per-seat renewal: the provider charges the seats counted for it', async () => {
    await check('seats dropped before a per-seat renewal: the provider charges the seats counted for it');
  }, 300_000);

  it('regression: inviting onto a per-seat Client plan takes a paid seat still free at no charge, and adds one only once every paid seat is taken', async () => {
    await check('inviting onto a per-seat Client plan takes a paid seat still free at no charge, and adds one only once every paid seat is taken');
  }, 300_000);
});

describe("pending charges of other modules' checkouts", () => {
  let plain: Harness;
  beforeAll(async () => {
    plain = await boot({ engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await plain?.close();
  });

  it("regression: a paid booking whose provider took the charge but whose answer and event are lost is never booked by the look at pending charges", async () => {
    await attackCheck('money-renewals.ts', 'a paid booking whose provider event is lost is booked by the look at pending charges', { h: plain, expect: acceptanceExpect });
  }, 480_000);

  it('regression: a checkout charge the provider took whose answer and event are lost is failed by the look an hour on, while the provider kept the money', async () => {
    await attackCheck('money-renewals.ts', 'a checkout charge the provider took whose answer and event are lost is settled by the look, and never failed', { h: plain, expect: acceptanceExpect });
  }, 480_000);
});
