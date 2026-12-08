// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('a Sub-account rebilled at its own markup', () => {
  it("regression: Acme rebilled at 2x, then Birch at 3x: Acme's next text is charged at Acme's 2x (20_000), not Birch's 3x", async () => {
    const out = await attackCheck<{ priceListMarkup: number | null | undefined; charged: number | undefined }>('rebilling.ts', 'Acme at 2x then Birch at 3x: what Acme is charged', { h, expect: acceptanceExpect });
    expect(out).toEqual({ priceListMarkup: 20_000, charged: 20_000 });
  });

  it("regression: Acme and Birch rebilled at 2x, then Birch's texts no longer rebilled: Acme's next text is still charged at 2x (20_000), not 0", async () => {
    const out = await attackCheck<{ charged: number | undefined }>('rebilling.ts', 'Birch stops rebilling: what Acme is charged', { h, expect: acceptanceExpect });
    expect(out.charged).toBe(20_000);
  });

  it("regression: 'Harbor Digital' rebilling calls at 2x opens Cedar's Sub-account Wallet, as its price list says it rebills", async () => {
    const out = await attackCheck<{ shown: unknown[]; subWallets: number | undefined }>('rebilling.ts', "the Brand rebills calls: Cedar's price list and Wallets", { h, expect: acceptanceExpect });
    expect(out).toEqual({ shown: [true, 20_000, 'brand'], subWallets: 1 });
  });
});

describe("an own no to rebilling, over a yes above it", () => {
  type Seen = { before: { rebilled: boolean; from: string } | null; after: { rebilled: boolean; from: string } | null; refused: boolean; charged: number };
  it("regression: the Brand rebills texts and the agency sets a client's texts not rebilled: the client is not rebilled, and its text is not charged the markup", async () => {
    const out = await attackCheck<Seen>('rebilling.ts', "the Brand rebills texts, a client's own no: its price list and charge", { h, expect: acceptanceExpect });
    expect(out).toEqual({ before: { rebilled: true, from: 'brand' }, after: { rebilled: false, from: 'sub-account' }, refused: false, charged: 0 });
  });
  it("regression: a client's own no set while nothing rebills texts holds once its Brand rebills them: it is not charged the Brand's markup", async () => {
    const out = await attackCheck<Seen>('rebilling.ts', "a client's own no before its Brand rebills texts: its price list and charge", { h, expect: acceptanceExpect });
    expect({ ...out, before: out.before?.rebilled ?? null }).toEqual({ before: false, after: { rebilled: false, from: 'sub-account' }, refused: false, charged: 0 });
  });
  it("regression: a bulk no for calls is stored for both clients, and leaves their texts following the Brand that rebills them", async () => {
    const out = await attackCheck<Record<string, { rebilled: boolean; from: string }>[]>('rebilling.ts', "a bulk no for one item leaves the clients' other items following the Brand", { h, expect: acceptanceExpect });
    const each = { calls: { rebilled: false, from: 'sub-account' }, texts: { rebilled: true, from: 'brand' } };
    expect(out).toEqual([each, each]);
  });
  it("regression: a Client plan set not to rebill texts under a Brand that rebills them: its client is not rebilled, and its text is not charged the markup", async () => {
    const out = await attackCheck<Seen>('rebilling.ts', "a Client plan's no over its Brand's yes: Cedar's price list and charge", { h, expect: acceptanceExpect });
    expect(out).toEqual({ before: { rebilled: true, from: 'brand' }, after: { rebilled: false, from: 'client-plan' }, refused: false, charged: 0 });
  });
});
