// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { harborPay } from '../_support/account.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { agencyLedger, code, standIn, text } from '../_support/wallet.ts';
import { usageOf } from '../_support/wallet-tools.ts';

const checks: AttackChecks = {
  async "Harbor rebills Acme's texts at 2x"({ h, expect }): Promise<string> {
    await harborPay(h, expect);
    const out = await accountScope(h, OWNER).call('rebilling.set', { target: { subAccountId: h.world.subAccount('Acme').id }, item: 'texts', rebill: true, markupBps: 20_000 });
    return out.ok ? 'ok' : out.error.code;
  },

  async "Acme's texts: its price list and what its next text charges its client"({ h, expect }): Promise<{ line: { rebilled: boolean; markupBps: number | null; from: string } | null; charged: number }> {
    const acme = h.world.subAccount('Acme').id;
    const list = expect.done<{ lines: { item: string; rebilled: boolean; markupBps: number | null; from: string }[] }>(await accountScope(h, OWNER).call('rebilling.get', { subAccountId: acme }), "Acme's price list");
    const texts = list.lines.find((l) => l.item === 'texts');
    if (texts?.rebilled === true) expect.done(await accountScope(h, OWNER).call('wallet.get', { subAccountId: acme }), "Acme's Wallet");
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await s.w.reloadPrices();
      s.advance(Math.max(1, Date.now() + 1 - s.now().getTime()));
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      if (texts?.rebilled === true) await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      const usage = (await usageOf(h, expect, acme)).find((u) => u.opId === sent.opId);
      if (!usage || usage.outcome !== 'settled') throw new Error("Acme's text did not settle against its Budget slice.");
      return {
        line: texts ? { rebilled: texts.rebilled, markupBps: texts.markupBps, from: texts.from } : null,
        charged: usage.clientCharge?.amountMicros ?? 0,
      };
    } finally {
      await s.close();
    }
  },
};

export default checks;
