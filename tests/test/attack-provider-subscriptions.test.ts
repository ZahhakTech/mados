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

const check = (name: string) => attackCheck<Record<string, unknown>>('provider-subscriptions.ts', name, { h, expect: acceptanceExpect });

const REFUSED = 'invalid_input with the reason';

describe('who may undo a cancel the provider takes back', () => {
  let seen: Record<string, unknown> | undefined;
  const rights = async () => (seen ??= await check('a Role that may cancel a Client plan but not view Payments undoes its own cancel'));

  it('holds: a Role that may cancel a Client plan but not view Payments cancels it, at the provider too', async () => {
    const out = await rights();
    vexpect([out['cancelled'], out['ending']]).toEqual(['ok', 'period-end']);
  }, 300_000);

  it('regression: a Role that may cancel a Client plan but not view Payments cannot undo its own cancel', async () => {
    vexpect(await rights()).toEqual({
      cancelled: 'ok',
      ending: 'period-end',
      undone: 'ok',
      after: ['active', null],
      provider: 'runs',
    });
  }, 300_000);
});

describe('a resold product and the Payment account that took it', () => {
  it('regression: after its Brand sells through another account, the first one renews it and takes its new price and cancel; the other one is not its', async () => {
    vexpect(await check('a resold product stays on the Payment account that took it once its Brand sells through another')).toEqual({
      fromSecond: ['ok', 'active'],
      priceAtProvider: [59_000_000, 'renewal'],
      renewal: ['ok', 'active', 59_000_000, null],
      cancel: ['cancelling', 'period-end'],
    });
  }, 300_000);

  it("regression: undoing a resold product's new price sets its subscriptions' next price back, at the provider too", async () => {
    vexpect(await check("undoing a resold product's new price sets its subscriptions' next price back, at the provider too")).toEqual({
      raised: [29_000_000, 29_000_000],
      undone: 'ok',
      price: 19_000_000,
      birch: [19_000_000, null],
      provider: 19_000_000,
    });
  }, 300_000);
});

describe("undoing a cancel at the period's end", () => {
  it("regression: an unpaid Client plan's cancel, which ends it at once, cannot be undone: refused with the reason, nothing changes", async () => {
    vexpect(await check("an unpaid Client plan's cancel, which ends it at once, cannot be undone")).toEqual({
      cancelled: 'ended',
      ending: 'now',
      undone: REFUSED,
      after: 'no plan',
      provider: 'now',
    });
  }, 300_000);

  it("regression: a Client plan's cancel at its period's end, undone before that end, runs on at the provider and renews", async () => {
    vexpect(await check("a Client plan's cancel at its period's end, undone before that end, runs on at the provider and renews")).toEqual({
      cancelled: ['cancelling', true],
      ending: 'period-end',
      undone: 'ok',
      back: ['active', null],
      provider: 'runs',
      renewed: ['ok', 'active', true],
    });
  }, 300_000);

  it("regression: a Client plan's cancel undone after its period ended is refused with the reason and changes nothing", async () => {
    vexpect(await check("a Client plan's cancel undone after its period ended is refused with the reason and changes nothing")).toEqual({
      late: [REFUSED, 'cancelling', true],
      ended: [REFUSED, 'no plan'],
      provider: 'period-end',
    });
  }, 300_000);

  it("regression: a resold product's cancel at its period's end, undone before that end, runs on at the provider and past that end", async () => {
    vexpect(await check("a resold product's cancel at its period's end, undone before that end, runs on at the provider and past that end")).toEqual({
      cancelled: ['cancelling', true],
      ending: 'period-end',
      undone: 'ok',
      back: ['active', null],
      provider: 'runs',
      past: 'active',
      renewed: ['ok', 'active'],
    });
  }, 300_000);

  it("regression: a resold product that ended at its cancel's end: undoing the cancel is a conflict that says so, and nothing changes", async () => {
    vexpect(await check("a resold product that ended at its cancel's end: undoing the cancel is a conflict that says so")).toEqual({
      ended: 'ended',
      undone: REFUSED,
      after: 'ended',
      provider: 'period-end',
    });
  }, 300_000);
});

describe('a paid sign-up to a per-seat plan', () => {
  it("regression: its first period's seats are counted an hour before its renewal, and the provider charges them from it", async () => {
    vexpect(await check("a paid sign-up to a per-seat plan has its first period's seats counted before its renewal")).toEqual({
      first: ['active', true, true],
      counted: [1, 1, 'renewal'],
    });
  }, 300_000);
});

describe('a sign-up moved to another plan, then cancelled', () => {
  it("regression: a sign-up moved to another plan keeps the old price at the provider, runs on there once cancelled, and a charge after its end is kept", async () => {
    vexpect(await check("a sign-up's subscription moved to another plan and cancelled: the provider's price follows, it stops, and a charge after its end goes back")).toEqual({
      priceAfterMove: 50_000_000,
      afterCancel: 'period-end',
      planAfterItsEnd: 'no plan',
      lateCharge: ['ok', [50_000_000]],
    });
  }, 300_000);
});
