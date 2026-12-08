// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { LockOrderError, Tx, withTx } from '../../packages/modules/wallet/src/db.ts';
import { ACME_ADMIN } from '../_support/money.ts';
import { call, forbidden, loadIn } from '../_support/steps.ts';
import { W, accountWallet, count, sliceOf } from '../_support/wallet-tools.ts';
import { code, standIn, text, type StandIn } from '../_support/wallet.ts';

async function lastSpend(s: StandIn, sub: string, minutesAgo: number): Promise<void> {
  await s.pool.query(`update wallet.balance_row set last_spend_at = $2, cause = 'opening' where kind = 'slice' and sub_account_id = $1`, [
    s.sub(sub),
    new Date(s.now().getTime() - minutesAgo * 60_000),
  ]);
}

export const uses: BindingFile['uses'] = {
  'wallet.slice.refill.ac5': ['wallet.transfers.create'],
};

export const pending: BindingFile['pending'] = {
  'wallet.slice.refill.ac3': `${loadIn('wallet-slices.test.ts')}: an Account with 300 Sub-accounts and a 30,000-text send (worked example 9); the Wallet package's own example9 test runs the Wallet's part on the Wallet service`,
};

export default {
  'wallet.slice.refill.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 20_000_000n);
      await s.set(code.slice(a, acme), 5_000n);
      const refills = await count(h, `select count(*) as n from wallet.transfer where kind = 'refill' and sub_account_id = $1`, [acme]);
      const sent = await text(s, 'Acme', { settle: false });
      expect.equal(sent.reserved.status === 'refused' ? 'refused' : [sent.reserved.status, sent.reserved.refills], ['reserved', 1], 'the reservation rolls back, one refill runs, and the retry succeeds');
      expect.equal(
        [await s.row(code.wallet(a)), await s.row(code.slice(a, acme))],
        [{ available: 18_000_000n, reserved: 0n }, { available: 1_995_000n, reserved: 10_000n }],
        "one chunk of 2_000_000 moves from Harbor's row to Acme's slice",
      );
      expect.equal((await count(h, `select count(*) as n from wallet.transfer where kind = 'refill' and sub_account_id = $1`, [acme])) - refills, 1, 'posted at once');
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.slice.refill.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await s.set(code.wallet(a), 10_000_000n);
      await s.set(code.slice(a, s.sub('Cedar')), 3_500_000n);
      await lastSpend(s, 'Cedar', 40);
      for (const sub of ['Acme', 'Birch']) await lastSpend(s, sub, 5);
      const before = await accountWallet(h, expect);
      const returns = await count(h, `select count(*) as n from wallet.transfer where kind = 'return' and sub_account_id = $1`, [s.sub('Cedar')]);
      await s.w.returnIdle(a);
      const after = await accountWallet(h, expect);
      expect.equal(sliceOf(after, s.sub('Cedar')).available, 0, "Cedar's available slice money returns");
      expect.equal(after.row.amountMicros - before.row.amountMicros, 3_500_000, "to Harbor's row");
      expect.equal((await count(h, `select count(*) as n from wallet.transfer where kind = 'return' and sub_account_id = $1`, [s.sub('Cedar')])) - returns, 1, 'in one posting');
      expect.equal(after.balance, before.balance, "and Harbor's balance is unchanged");
    } finally {
      await s.close();
    }
  },
  'wallet.slice.refill.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, s.sub('Acme')), 0n);
      await s.set(code.slice(a, s.sub('Birch')), 600_000n);
      await s.set(code.slice(a, s.sub('Cedar')), 400_000n);
      for (const sub of ['Birch', 'Cedar']) await lastSpend(s, sub, 2);
      const sent = await text(s, 'Acme');
      expect.equal(sent.reserved.status === 'refused' ? [sent.reserved.reason, sent.reserved.refills] : sent.reserved.status, ['wallet_empty', 0], 'the refill moves nothing and the text is not sent');
      expect.equal(
        [(await s.row(code.slice(a, s.sub('Birch')))).available, (await s.row(code.slice(a, s.sub('Cedar')))).available],
        [600_000n, 400_000n],
        "Birch's and Cedar's active slices are untouched",
      );
    } finally {
      await s.close();
    }
  },
  'wallet.slice.refill.ac5': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) {
      forbidden(expect, await call(d, W.TransferCreate, { toAccountId: h.world.account('Harbor').id, amount: { amountMicros: 1_000_000, currency: 'USD' } }), `over ${d.surface}: moving money into Acme's slice`);
    }
    expect.equal(await accountWallet(h, expect), before, 'nothing moves');
  },
  'wallet.slice.refill.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const acme = s.sub('Acme');
      let broken: unknown = null;
      try {
        await withTx(s.pool, async (tx: Tx) => {
          tx.touch('slice', acme);
          tx.touch('account', s.accountId);
          await tx.q('select 1');
        });
      } catch (error) {
        broken = error;
      }
      expect.ok(broken instanceof LockOrderError, `a change that locks Acme's slice before Harbor's row fails for breaking the lock order (${String(broken)})`);
      const refill = await s.w.refill(s.accountId, acme, 10_000n);
      expect.ok(refill.moved >= 0n, 'a refill in the right order still runs');
    } finally {
      await s.close();
    }
  },
} satisfies Bindings;
