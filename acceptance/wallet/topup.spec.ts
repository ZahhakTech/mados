// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { JUNIPER_OWNER, ACME_USER, OWNER, accountScope, declineNext, lastCharge, usd } from '../_support/money.ts';
import { call, done, forbidden, loggedBy, mentions, refused } from '../_support/steps.ts';
import { W, accountWallet, count, sliceOf } from '../_support/wallet-tools.ts';
import { code, inbound, standIn } from '../_support/wallet.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import * as PL from '../contracts/platform.ts';

export const uses: BindingFile['uses'] = {
  'wallet.topup.ac7': [...ASK_TOOLS, 'wallet.topups.create', 'wallet.get', 'grants.list', 'grants.update', 'grants.revoke'],
  'wallet.topup.ac8': ['wallet.topups.create', 'wallet.get'],
  'wallet.topup.ac9': ['wallet.topups.create', 'wallet.get', 'wallet.receipts.list', 'payments.events.receive'],
};

export default {
  'wallet.topup.ac1': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    const charges = h.fakes.payments.sent.length;
    const out = await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(50) }, 'the Owner tops up 50 USD');
    const { topUp } = out;
    expect.equal(h.fakes.payments.sent.length, charges + 1, 'one charge');
    const charge = lastCharge(h);
    expect.equal(
      { amount: topUp.amount, paymentId: topUp.paymentId, account: topUp.paymentAccountId, liability: topUp.liability, charged: charge.amountMicros },
      { amount: usd(50), paymentId: charge.id, account: 'platform', liability: 'ours', charged: topUp.total.amountMicros },
      'the top-up names the payment through our payment account, and the liability is ours',
    );
    expect.equal(topUp.total.amountMicros, topUp.amount.amountMicros + topUp.tax.amountMicros, 'the card paid the top-up plus its tax');
    const after = await accountWallet(h, expect);
    expect.equal(after.row.amountMicros - before.row.amountMicros, 50_000_000, "Harbor's row rises by 50 USD");
    expect.equal(
      await count(h, `select count(*) as n from wallet.transfer where kind = 'topup' and account_id = $1 and payment_ref = $2`, [h.world.account('Harbor').id, charge.id]),
      1,
      'in one posting naming the payment',
    );
    const receipts = await done(expect, accountScope(h, OWNER), W.ReceiptList, { kind: 'topup' }, 'the receipts');
    const receipt = receipts.receipts.find((r) => r.id === topUp.receiptId);
    expect.ok(receipt, 'a receipt is issued');
    expect.equal(receipt?.tax, topUp.tax, 'with the tax charged');
    await loggedBy(h, expect, topUp.id, OWNER, 'the top-up');
  },
  'wallet.topup.ac2': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    const charges = h.fakes.payments.sent.length;
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.TopUpCreate, { amount: usd(50) }), `over ${d.surface}`);
    expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'nothing is posted');
  },
  'wallet.topup.ac3': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    declineNext(h, 'Your card was declined: insufficient funds.');
    const message = refused(expect, await call(accountScope(h, OWNER), W.TopUpCreate, { amount: usd(50) }), 'invalid_input', 'a top-up on a declined card', 'amount');
    mentions(expect, message, ['declined'], 'they see the decline reason');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'nothing is posted and the balance is unchanged');
  },
  'wallet.topup.ac4': async ({ h, expect }) => {
    const juniper = accountScope(h, JUNIPER_OWNER);
    const wallet = await accountWallet(h, expect, JUNIPER_OWNER, juniper);
    const left = wallet.topUpLimit.daily.amountMicros - wallet.topUpLimit.usedToday.amountMicros;
    if (left > 0) await done(expect, juniper, W.TopUpCreate, { amount: { amountMicros: left, currency: 'USD' } }, "topping up to today's limit");
    const outcome = await call(juniper, W.TopUpCreate, { amount: usd(1) });
    const message = refused(expect, outcome, 'quota_exceeded', 'one more top-up today');
    mentions(expect, message, ['limit'], 'the error names the daily limit');
    expect.ok(!outcome.ok && (outcome.error.retryAfterSeconds ?? 0) > 0, 'and when it resets');
    expect.ok(/support|ask|contact|raise/i.test(message), `and says how to ask for more: ${message}`);
  },
  'wallet.topup.ac5': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    const charges = h.fakes.payments.sent.length;
    const operationId = randomUUID();
    const owner = accountScope(h, OWNER);
    const first = expect.done<{ topUp: { id: string } }>(await call(owner, W.TopUpCreate, { amount: usd(20) }, { operationId, loseFirstReply: true }), 'a top-up whose reply was lost');
    const again = expect.done<{ topUp: { id: string } }>(await call(owner, W.TopUpCreate, { amount: usd(20) }, { operationId }), 'the same top-up sent again');
    expect.equal(again.topUp.id, first.topUp.id, 'the retry returns the same top-up');
    expect.equal(h.fakes.payments.sent.length - charges, 1, 'one charge');
    expect.equal((await accountWallet(h, expect)).row.amountMicros - before.row.amountMicros, 20_000_000, 'and one posting');
  },
  'wallet.topup.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      await inbound(s, 'Acme', 100);
      expect.equal((await s.row(code.slice(a, acme))).available, -1_000_000n, "100 inbound texts take Acme's slice to -1_000_000");
      const before = await accountWallet(h, expect);
      await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(20) }, 'the Owner tops up 20 USD');
      const after = await accountWallet(h, expect);
      const slice = sliceOf(after, acme);
      expect.ok(slice.available >= 0, `Acme's slice is refilled right after, the shortfall covered first (${slice.available})`);
      expect.equal(after.balance.amountMicros - before.balance.amountMicros, 20_000_000, 'the balance rises by the top-up, and the refill only moved money within it');
      expect.equal(await s.balanced(), [], 'every ledger adds up and every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.topup.ac7': async ({ h, expect }) => {
    await askFor(h, expect, OWNER, "What is the Wallet's balance?", [{ tool: 'wallet.get', input: {} }], { subAccount: null, reply: 'Here it is.' });
    const owner = accountScope(h, OWNER);
    const grants = (await done(expect, owner, PL.GrantList, { userId: h.world.user(OWNER).id }, "the Owner's Grants")).grants;
    const grant = grants.find((g) => g.clientId === 'in-app-assistant' && g.status === 'active' && g.subAccountIds.length === 0) ?? grants.find((g) => g.clientId === 'in-app-assistant' && g.status === 'active');
    if (!grant) throw new Error(`the Owner's in-app assistant has no Grant at Account scope: ${JSON.stringify(grants.map((g) => [g.clientId, g.status, g.subAccountIds]))}`);
    await done(expect, owner, PL.GrantUpdate, { id: grant.id, spendingCap: usd(100) }, "capping the assistant's Grant at 100 USD, below the top-up");
    try {
      const charges = h.fakes.payments.sent.length;
      const asked = await askFor(h, expect, OWNER, 'Top up the Wallet by 200 USD', [{ tool: 'wallet.topups.create', input: { amount: usd(200) } }], { subAccount: null });
      const card = cardOf(expect, asked, 'wallet.topups.create', 'the top-up');
      const shown = `${card.summary} ${JSON.stringify(card.input)} ${JSON.stringify(card.cost)}`;
      expect.ok(/\b200\b|200000000/.test(shown), `the card shows the amount: ${shown}`);
      expect.ok(/card|visa|mastercard|\d{4}/i.test(card.summary), `and the card: "${card.summary}"`);
      expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged until the Owner confirms');
    } finally {
      await done(expect, owner, PL.GrantRevoke, { id: grant.id }, 'revoking the capped Grant');
    }
  },
  'wallet.topup.ac8': async ({ h, expect }) => {
    const before = (await accountWallet(h, expect)).balance.amountMicros;
    const charges = h.fakes.payments.sent.length;
    h.fakes.payments.behaveNext('crash-after-accept');
    const out = await call(accountScope(h, OWNER), W.TopUpCreate, { amount: usd(50) });
    const after = (await accountWallet(h, expect)).balance.amountMicros;
    expect.ok(out.ok, `the top-up is asked again and posted: ${JSON.stringify(out.ok ? 'ok' : out.error)}`);
    expect.equal(after - before, 50_000_000, "Harbor's row rises by 50 USD in one posting");
    expect.equal(h.fakes.payments.sent.length - charges, 1, 'and the card is charged once');
  },
  'wallet.topup.ac9': async ({ h, expect }) => {
    const before = (await accountWallet(h, expect)).balance.amountMicros;
    const charges = h.fakes.payments.sent.length;
    const receipts = async () => (await done(expect, accountScope(h, OWNER), W.ReceiptList, {}, "Harbor's receipts")).receipts.length;
    const receiptsBefore = await receipts();
    h.fakes.payments.behaveNext('timeout-until-settled');
    const out = await call(accountScope(h, OWNER), W.TopUpCreate, { amount: usd(50) });
    expect.equal(out.ok ? 'ok' : out.error.code, 'operation_in_progress', 'the call says the top-up waits for the provider');
    mentions(expect, out.ok ? '' : out.error.message, ['provider'], 'the answer names the provider');
    expect.equal((await accountWallet(h, expect)).balance.amountMicros, before, 'nothing is posted or given back yet');
    h.fakes.payments.settleUnknown();
    await h.clock.advance(5 * 60_000);
    let after = before;
    for (let i = 0; i < 40 && after === before; i++) {
      await h.engine?.settle();
      await new Promise((resolve) => setTimeout(resolve, 250));
      after = (await accountWallet(h, expect)).balance.amountMicros;
    }
    expect.equal(after - before, 50_000_000, 'once the provider answers, the top-up is posted once');
    expect.equal((await receipts()) - receiptsBefore, 1, 'with its receipt');
    expect.equal(h.fakes.payments.sent.length - charges, 1, 'and the card is charged once');
  },
} satisfies Bindings;
