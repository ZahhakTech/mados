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

const check = <T>(name: string) => attackCheck<T>('money-edges.ts', name, { h, expect: acceptanceExpect });

describe("a client top-up refunded in the provider's dashboard before its lost answer is recovered", () => {
  it("regression: the client's Sub-account Wallet ends with the top-up less the refund", async () => {
    const out = await check<{ state: string; held: number; refundedAtProvider: number[] }>("a client top-up whose answer was lost, refunded in the provider's dashboard before it is recovered");
    expect(out).toEqual({ state: 'posted', held: 12_000_000, refundedAtProvider: [8_000_000] });
  }, 300_000);
});

describe("a Client plan's subscription after its Sub-account is handed over", () => {
  it("regression: the old Account's provider subscription stops at the handover, and a renewal it charged anyway goes back", async () => {
    const out = await check<{ afterHandover: string; renewal: [string, number[]] }>("a Client plan's subscription at the provider after its Sub-account is handed over");
    expect({ stopped: out.afterHandover !== 'runs', renewalRefunded: out.renewal[1] }, `after the handover: ${JSON.stringify(out)}`).toEqual({ stopped: true, renewalRefunded: [30_000_000] });
  }, 300_000);
});

describe("a Client plan's subscription moved to another Payment account", () => {
  it('regression: a refund of a payment taken through the old Payment account is recorded against the plan', async () => {
    const out = await check<{ event: string; refunds: number[] }>("a refund of a Client plan's payment through the Payment account its subscription moved off");
    expect(out.event, "the provider's refund event is taken").toBe('ok');
    expect(out.refunds, "the month's revenue lists the 10 refunded").toEqual([10_000_000]);
  }, 300_000);
});
