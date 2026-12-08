// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { code, standIn } from '../_support/wallet.ts';

async function rows(h: Harness) {
  const s = await standIn(h, { account: 'Harbor', book: null });
  return { s, codes: [code.wallet(s.accountId), ...s.subAccountIds.map((sub) => code.slice(s.accountId, sub))] };
}

const checks: AttackChecks = {
  "Harbor's Wallet and its slices hold nothing": async ({ h }) => {
    const { s, codes } = await rows(h);
    try {
      const held: Record<string, string> = {};
      for (const c of codes) held[c] = (await s.row(c)).available.toString();
      for (const c of codes) await s.set(c, 0n);
      return held;
    } finally {
      await s.close();
    }
  },

  "Harbor's Wallet and its slices hold what they held": async ({ h, given }) => {
    const { s, codes } = await rows(h);
    try {
      for (const c of codes) {
        const was = given?.[c];
        if (was !== undefined) await s.set(c, BigInt(was));
      }
    } finally {
      await s.close();
    }
  },
};

export default checks;
