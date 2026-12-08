// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { boot, type Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import { ACME_ADMIN, JUNIPER_OWNER, OWNER, accountScope, usd } from '../_support/money.ts';
import { call, clock, done, entries, forbidden, mentions, passTo, refused, shaped } from '../_support/steps.ts';
import { W, accountWallet, count } from '../_support/wallet-tools.ts';
import { PROMO, code, standIn, type StandIn } from '../_support/wallet.ts';

const refunds = (h: Harness) => h.fakes.payments.refunds.length;

async function juniperFunded(h: Harness, expect: Expect, s: StandIn, paid: number, promo: bigint): Promise<void> {
  if (paid > 0) await done(expect, accountScope(h, JUNIPER_OWNER), W.TopUpCreate, { amount: usd(paid) }, `Juniper tops up ${paid} USD`);
  if (promo > 0n) await s.w.promoGrant({ accountId: s.accountId, amount: promo, opId: `promo-${randomUUID()}`, actor: { kind: 'operator', id: 'promo-grant' } });
}

async function promoLeft(s: StandIn): Promise<bigint> {
  const { rows } = await s.pool.query<{ b: string }>(
    `select coalesce(sum(case when t.credit_account_id = a.id then t.amount else -t.amount end), 0)::text as b
       from wallet.transfer t join wallet.ledger_account a on a.code = $1 and (t.credit_account_id = a.id or t.debit_account_id = a.id)
      where t.ledger = $2`,
    [code.promo(s.accountId), PROMO],
  );
  return BigInt(rows[0]?.b ?? '0');
}

async function close(h: Harness, expect: Expect): Promise<string> {
  const closed = await done(expect, accountScope(h, JUNIPER_OWNER), A.AccountsClose, { confirmName: 'Juniper' }, 'the Owner closes Juniper');
  return closed.walletNotice;
}

const PERMANENT_AFTER_MS = 30 * 86_400_000;

async function reopenAfterWindow(h: Harness): Promise<void> {
  const reopened = await call(accountScope(h, JUNIPER_OWNER), A.AccountsReopen, {});
  if (reopened.ok) return;
  await h.pools.migrator.query('UPDATE accounts SET closed_at = NULL WHERE id = $1', [h.world.account('Juniper').id]);
}

async function reopen(h: Harness): Promise<void> {
  const reopened = await call(accountScope(h, JUNIPER_OWNER), A.AccountsReopen, {});
  if (!reopened.ok) throw new Error(`reopening Juniper for the next step: ${JSON.stringify(reopened.error)}`);
}

export const uses: BindingFile['uses'] = {
  'wallet.refund.ac1': ['wallet.topups.create', 'wallet.get'],
  'wallet.refund.ac2': ['wallet.get'],
  'wallet.refund.ac3': ['wallet.topups.create', 'wallet.get', 'accounts.close', 'accounts.reopen'],
  'wallet.refund.ac4': ['wallet.get'],
  'wallet.refund.ac5': ['wallet.get'],
  'wallet.refund.ac6': ['wallet.get', 'accounts.close', 'accounts.reopen'],
  'wallet.refund.ac7': ['wallet.topups.create', 'wallet.get', 'accounts.close', 'accounts.reopen'],
  'wallet.refund.ac8': ['wallet.topups.create', 'wallet.get', 'wallet.refunds.request'],
  'wallet.refund.ac9': ['wallet.topups.create', 'wallet.get'],
  'wallet.refund.ac10': ['wallet.topups.create'],
  'wallet.refund.ac11': ['wallet.topups.create'],
  'wallet.refund.ac12': ['wallet.topups.create', 'wallet.get'],
};

async function juniperPaid<T>(expect: Expect, fn: (h: Harness, s: StandIn, paymentId: string) => Promise<T>): Promise<T> {
  const h = await boot({ engine: true });
  const s = await standIn(h, { account: 'Juniper' });
  try {
    const topUp = await done(expect, accountScope(h, JUNIPER_OWNER), W.TopUpCreate, { amount: usd(100) }, 'Juniper tops up 100 USD');
    return await fn(h, s, topUp.topUp.paymentId);
  } finally {
    await s.close();
    await h.close();
  }
}

const LAW = 'A regulator ordered it';
const juniperBalance = async (s: StandIn): Promise<bigint> => (await s.w.balance(s.accountId)).total;
const legal = (h: Harness, accountId: string, paymentId: string, amount: number, operationId = randomUUID()) =>
  h.operator('Juniper').driver('internal').call('wallet.refunds.legal', { accountId, paymentId, amount: usd(amount), legalReason: LAW }, { operationId });


export default {
  'wallet.refund.ac1': async ({ h, expect }) => {
    const topUp = await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(25) }, 'Harbor topped up');
    const before = await accountWallet(h, expect);
    const r = refunds(h);
    for (const d of h.as(OWNER, { subAccount: null }).drivers) {
      const message = refused(expect, await call(d, W.RefundRequest, { amount: topUp.topUp.amount }), 'forbidden', `over ${d.surface}: asking for the top-up back`);
      mentions(expect, message, ['final'], 'the message says top-ups are final');
    }
    expect.equal(refunds(h), r, 'nothing is charged back');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'and nothing is posted');
    expect.equal(await count(h, `select count(*) as n from wallet.transfer where kind like 'refund%' and account_id = $1`, [h.world.account('Harbor').id]), 0, 'no refund posting');
  },
  'wallet.refund.ac8': async ({ h, expect }) => {
    const topUp = await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(25) }, 'Harbor tops up');
    refused(expect, await call(accountScope(h, OWNER), W.RefundRequest, { amount: topUp.topUp.amount }), 'forbidden', 'Harbor asks for it back');
    const before = await accountWallet(h, expect);
    const r = refunds(h);
    const operator = h.operator('Harbor', { mode: 'change' }).drivers[0]!;
    const input = { accountId: h.world.account('Harbor').id, paymentId: topUp.topUp.paymentId, amount: usd(25), legalReason: ' ' };
    const message = refused(expect, await call(operator, W.RefundLegal, input), 'invalid_input', 'the Operator refunding it with no legal reason recorded', 'legalReason');
    mentions(expect, message, ['legal'], 'a refund needs a recorded legal reason');
    expect.equal(refunds(h), r, 'nothing goes back to the card');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'and nothing changes');
  },
  'wallet.refund.ac2': async ({ h, expect }) => {
    const harbor = await accountWallet(h, expect);
    const juniper = await accountWallet(h, expect, JUNIPER_OWNER);
    for (const d of h.as(OWNER, { subAccount: null }).drivers) {
      refused(expect, await call(d, W.TransferCreate, { toAccountId: h.world.account('Juniper').id, amount: usd(5) }), 'forbidden', `over ${d.surface}: moving Wallet money to Juniper`);
    }
    expect.equal((await accountWallet(h, expect)).balance, harbor.balance, "Harbor's balance is unchanged");
    expect.equal((await accountWallet(h, expect, JUNIPER_OWNER)).balance, juniper.balance, "Juniper's balance is unchanged");
    expect.equal(await count(h, `select count(*) as n from wallet.transfer where kind like 'transfer%'`), 0, 'no money moves between Accounts, in any ledger');
  },
  'wallet.refund.ac3': async ({ h, expect }) => {
    const s = await standIn(h, { account: 'Juniper' });
    try {
      await juniperFunded(h, expect, s, 25, 2_000_000n);
      const row = (await s.row(code.wallet(s.accountId))).available;
      const promo = await promoLeft(s);
      const r = refunds(h);
      const notice = await close(h, expect);
      mentions(expect, notice, ['not', 'refund'], 'the closing screen says the balance will not be refunded');
      expect.equal(refunds(h), r, 'after closing, nothing goes back to the card');
      expect.equal((await s.row(code.wallet(s.accountId))).available, row, 'the ledger keeps the unused paid balance on record');
      expect.equal(await promoLeft(s), promo, 'and the promotional credit, unrefunded');
      expect.equal(await count(h, `select count(*) as n from wallet.transfer where kind like 'refund%' and account_id = $1`, [s.accountId]), 0, 'no refund posting');
      await reopen(h);
    } finally {
      await s.close();
    }
  },
  'wallet.refund.ac4': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.RefundRequest, { amount: usd(5) }), `over ${d.surface}`);
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'nothing changes');
  },
  'wallet.refund.ac5': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    const r = refunds(h);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    forbidden(expect, await call(assistant, W.RefundRequest, { amount: usd(5) }), 'the assistant asks for a refund');
    expect.equal(refunds(h), r, 'nothing is refunded');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'nothing changes');
  },
  'wallet.refund.ac6': async ({ h, expect }) => {
    const s = await standIn(h, { account: 'Juniper' });
    try {
      await juniperFunded(h, expect, s, 0, 3_000_000n);
      await s.set(code.wallet(s.accountId), await promoLeft(s));
      const r = refunds(h);
      await close(h, expect);
      expect.equal(refunds(h), r, 'nothing is refunded');
      await passTo(h, clock(h) + PERMANENT_AFTER_MS + 3_600_000);
      expect.equal(refunds(h), r, 'nothing is refunded once the close is permanent');
      const view = await accountWallet(h, expect, JUNIPER_OWNER);
      expect.ok(view.promotional.writtenOff, 'the promotional credit is written off');
    } finally {
      await reopenAfterWindow(h);
      await s.close();
    }
  },
  'wallet.refund.ac7': async ({ expect }) => {
    const h = await boot({ engine: true });
    const s = await standIn(h, { account: 'Juniper' });
    try {
      const topUp = await done(expect, accountScope(h, JUNIPER_OWNER), W.TopUpCreate, { amount: usd(25) }, 'Juniper tops up 25 USD');
      await juniperFunded(h, expect, s, 0, 2_000_000n);
      const promo = await promoLeft(s);
      await s.set(code.wallet(s.accountId), 24_995_000n + promo);
      await close(h, expect);
      const r = refunds(h);
      const operator = h.operator('Juniper');
      const reason = 'A regulator ordered the paid balance of Juniper returned';
      const refund = await done(
        expect,
        operator.driver('internal'),
        W.RefundLegal,
        { accountId: s.accountId, paymentId: topUp.topUp.paymentId, amount: usd(24.99), legalReason: reason },
        'the Operator refunding the paid balance the law requires',
      );
      expect.equal([refund.amount.amountMicros, refund.paymentId], [24_990_000, topUp.topUp.paymentId], 'only the paid balance, rounded down to whole cents, goes back to the card that paid');
      expect.equal(refunds(h), r + 1, 'the refund reaches the card');
      expect.equal(await promoLeft(s), promo, 'the promotional credit stays unrefunded');
      expect.ok(refund.remainder.amountMicros > 0, 'the remainder stays tracked');
      const logged = (await entries(h, refund.id)).find((e) => e.principalKind === 'operator' && e.principalId === operator.principal.id);
      expect.ok(logged && JSON.stringify(logged.lines).includes(reason), "Juniper's Activity log names the Operator and the legal reason");
      await reopen(h);
    } finally {
      await s.close();
      await h.close();
    }
  },
  'wallet.refund.ac9': async ({ expect }) => {
    await juniperPaid(expect, async (h, s, paymentId) => {
      const before = await juniperBalance(s);
      const atProvider = refunds(h);
      h.fakes.payments.behaveNextRefund('timeout-after-accept');
      const out = await legal(h, s.accountId, paymentId, 40);
      const status = out.ok ? (out.data as { status: string }).status : out.error.code;
      expect.ok(['requested', 'paid'].includes(status), `the refund stays requested (or paid, once asked again), never failed: ${status}`);
      expect.equal(Number((await juniperBalance(s)) - before), -40_000_000, "Juniper's Wallet is 40 USD less, never back to its full balance");
      expect.equal(refunds(h) - atProvider, 1, 'the provider makes the refund once');
    });
  },
  'wallet.refund.ac10': async ({ expect }) => {
    await juniperPaid(expect, async (_h, s, paymentRef) => {
      const actor = { kind: 'operator' as const, id: 'refund-step' };
      const first = `refund-legal:first-${randomUUID()}`;
      await s.w.refundLegal({ accountId: s.accountId, amount: 10_000_000n, opId: first, paymentRef, actor, legalReason: LAW });
      await s.w.refundResult({ accountId: s.accountId, amount: 10_000_000n, opId: `${first}:paid`, paymentRef, paid: true });
      const second = `refund-legal:second-${randomUUID()}`;
      await s.w.refundLegal({ accountId: s.accountId, amount: 20_000_000n, opId: second, paymentRef, actor, legalReason: LAW });
      const before = await juniperBalance(s);
      const late = await s.w.refundResult({ accountId: s.accountId, amount: 10_000_000n, opId: `refund-result:fake:evt_${randomUUID()}`, paymentRef, paid: true }).then(
        () => 'applied',
        () => 'refused',
      );
      expect.equal([late, await juniperBalance(s)], ['refused', before], "the first refund's late answer changes nothing");
      await s.w.refundResult({ accountId: s.accountId, amount: 20_000_000n, opId: `${second}:failed`, paymentRef, paid: false });
      expect.equal(Number((await juniperBalance(s)) - before), 20_000_000, "the provider refusing the second gives its 20 USD back to Juniper's Wallet");
    });
  },
  'wallet.refund.ac11': async ({ expect }) => {
    await juniperPaid(expect, async (_h, s, paymentRef) => {
      const request = { accountId: s.accountId, amount: 80_000_000n, opId: `refund-legal:crash-${randomUUID()}`, paymentRef, actor: { kind: 'operator' as const, id: 'refund-step' }, legalReason: LAW };
      const before = await juniperBalance(s);
      await s.w.refundLegal(request);
      const again = await s.w.refundLegal(request).then(
        (r) => `posted:${String(r.posted)}`,
        (e: unknown) => `refused:${(e as { code?: string }).code ?? String(e)}`,
      );
      expect.equal(again, 'posted:false', 'the retry answers that refund, never refused as more than may be refunded');
      expect.equal(Number((await juniperBalance(s)) - before), -80_000_000, '80 USD is set aside once');
    });
  },
  'wallet.refund.ac12': async ({ expect }) => {
    await juniperPaid(expect, async (h, s, paymentId) => {
      const atProvider = h.fakes.payments.refunds.length;
      const before = await juniperBalance(s);
      const made: { id: string; status: string }[] = [];
      for (const n of [1, 2]) made.push(shaped(expect, W.RefundLegal, await legal(h, s.accountId, paymentId, 10), `the law's refund ${n} of 10 USD`));
      expect.equal(h.fakes.payments.refunds.length - atProvider, 2, 'the provider makes two refunds of 10 USD');
      expect.equal(new Set(made.map((r) => r.id)).size, 2, 'each its own refund');
      expect.equal(made.map((r) => r.status), ['paid', 'paid'], 'and the Wallet records both paid');
      expect.equal(Number((await juniperBalance(s)) - before), -20_000_000, "Juniper's Wallet is 20 USD less");
    });
  },
} satisfies Bindings;
