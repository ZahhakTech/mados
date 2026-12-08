// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { harborPay } from '../_support/account.ts';
import { ACME_ADMIN, ACME_USER, HARBOR_ADMIN, OWNER, accountScope, attentionLacks, attentionMentions, deliver, usd } from '../_support/money.ts';
import { done } from '../_support/steps.ts';
import { REBILL_TOOLS, W, accountWallet, count, rebill, sliceOf } from '../_support/wallet-tools.ts';
import { agencyLedger, code, standIn, text, type StandIn } from '../_support/wallet.ts';

async function dispute(h: Harness, expect: Expect, paymentAccountId: string, paymentId: string, amountMicros: number, type = 'dispute.created', feeMicros = 0): Promise<void> {
  const outcome = await deliver(h, paymentAccountId, { type, data: { disputeId: `dp_${paymentId}`, paymentId, amountMicros, currency: 'USD', feeMicros } });
  expect.ok(outcome.ok, `the provider's ${type} event is applied: ${JSON.stringify(outcome)}`);
}

async function clientTopUpSpent(h: Harness, expect: Expect, s: StandIn): Promise<{ paymentId: string; payAccount: string }> {
  const payAccount = await harborPay(h, expect);
  await rebill(h, expect, s, 'Acme');
  const acme = s.sub('Acme');
  await s.set(code.cw(s.accountId, acme), 0n, agencyLedger(s.accountId, 'USD'));
  const out = await done(expect, h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest'), W.ClientTopUpCreate, { subAccountId: acme, amount: usd(50) }, "Acme's client tops up 50 USD");
  await s.set(code.cw(s.accountId, acme), 12_000_000n, agencyLedger(s.accountId, 'USD'));
  return { paymentId: out.topUp.paymentId, payAccount };
}

const CLIENT = [...REBILL_TOOLS, 'wallet.client-topups.create'];

export const uses: BindingFile['uses'] = {
  'wallet.dispute.ac1': [...CLIENT, 'needs-attention.list'],
  'wallet.dispute.ac2': ['wallet.topups.create', 'needs-attention.list'],
  'wallet.dispute.ac3': ['wallet.topups.create', 'wallet.reservations.get'],
  'wallet.dispute.ac4': [...CLIENT],
  'wallet.dispute.ac5': [...CLIENT, 'needs-attention.list'],
  'wallet.dispute.ac7': ['wallet.topups.create', 'wallet.get', 'payments.events.receive'],
};

export default {
  'wallet.dispute.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const { paymentId, payAccount } = await clientTopUpSpent(h, expect, s);
      await rebill(h, expect, s, 'Birch');
      await s.set(code.wallet(a), 100_000_000n);
      for (const sub of ['Acme', 'Birch']) await s.set(code.slice(a, s.sub(sub)), 2_000_000n);
      await s.set(code.cw(a, s.sub('Birch')), 40_000_000n, agencyLedger(a, 'USD'));
      const usdPostings = await count(h, `select count(*) as n from wallet.transfer where ledger = 'USD'`);
      await dispute(h, expect, payAccount, paymentId, 50_000_000);
      expect.equal((await s.row(code.cw(a, s.sub('Acme')))).available, -38_000_000n, "Acme's Sub-account Wallet goes to -38_000_000");
      expect.equal(await count(h, `select count(*) as n from wallet.transfer where ledger = 'USD'`), usdPostings, 'our own ledger has no posting');
      const acme = await text(s, 'Acme');
      expect.equal(acme.reserved.status === 'refused' ? acme.reserved.reason : acme.reserved.status, 'client_wallet_empty', "Acme's rebilled texts stop");
      expect.equal((await text(s, 'Birch')).reserved.status, 'reserved', "Birch's texts still go");
      await attentionMentions(expect, h, OWNER, ['Acme', '38'], "Harbor's Needs attention names Acme's balance");
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.dispute.ac2': async ({ h, expect }) => {
    const s = await standIn(h, { refillChunk: 30_000_000n });
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 0n);
      for (const sub of ['Acme', 'Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      const topUp = await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(100) }, 'Harbor tops up 100 USD through our payment account');
      await s.w.refill(a, acme, 0n);
      await s.w.charge({ subAccountId: acme, opId: `in-${randomUUID()}`, provider: 'twilio', providerRef: `SMB-${randomUUID()}`, item: 'sms.in', quantity: 2_510n, direction: 'inbound' });
      expect.equal([(await s.row(code.wallet(a))).available, (await s.row(code.slice(a, acme))).available], [70_000_000n, 4_900_000n], 'spent 25.10 USD of it');
      await dispute(h, expect, 'platform', topUp.topUp.paymentId, 100_000_000, 'dispute.created', 15_000_000);
      const wallet = await accountWallet(h, expect);
      expect.equal([wallet.balance.amountMicros, wallet.paused], [-25_100_000, true], "Harbor's balance goes to -25.10 USD and paid sending pauses; the dispute fee is ours");
      expect.equal(sliceOf(wallet, acme).available, 0, 'the available money in its slices returns to its row');
      const refill = await s.w.refill(a, acme, 10_000n);
      expect.equal([refill.moved, refill.paused], [0n, true], 'refills are refused');
      const sent = await text(s, 'Acme');
      expect.equal(sent.reserved.status === 'refused' ? sent.reserved.reason : sent.reserved.status, 'account_paused', 'paid sending pauses');
      await attentionMentions(expect, h, HARBOR_ADMIN, ['top up'], "Needs attention asks Harbor's admins to top up");
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.dispute.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      const before = (await s.row(code.wallet(a))).available;
      const topUp = await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(30) }, 'Harbor tops up 30 USD');
      expect.ok((await s.row(code.wallet(a))).available >= 0n, `Harbor's row is back above zero (from ${before})`);
      const opId = `call-${randomUUID()}`;
      const call = await s.w.reserve({ subAccountId: acme, opId, item: 'voice.out', units: 5n });
      if (call.status === 'refused') throw new Error(`the first block was refused: ${call.reason}`);
      await s.w.markAttempted(acme, opId);
      await dispute(h, expect, 'platform', topUp.topUp.paymentId, 30_000_000);
      expect.equal(await s.w.extend({ subAccountId: acme, reservationId: call.reservationId, n: 1, units: 5n }), 'refused', 'the extension is refused');
      expect.equal(
        await s.w.settle({ subAccountId: acme, opId, provider: 'twilio', providerRef: `CA-${randomUUID()}`, reservationId: call.reservationId, item: 'voice.out', quantity: 5n, direction: 'outbound' }),
        'settled',
        'the call ends before its reserved block runs out',
      );
      const r = await done(expect, accountScope(h, OWNER), W.ReservationGet, { id: call.reservationId }, 'the call\'s reservation');
      expect.equal([r.slice?.settled.amountMicros, r.extensions], [100_000, 0], 'it is charged only that block');
    } finally {
      await s.close();
    }
  },
  'wallet.dispute.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await s.set(code.wallet(a), 100_000_000n);
      const { paymentId, payAccount } = await clientTopUpSpent(h, expect, s);
      await dispute(h, expect, payAccount, paymentId, 50_000_000);
      expect.equal((await text(s, 'Acme')).reserved.status, 'refused', "Acme's rebilled sending is paused");
      await dispute(h, expect, payAccount, paymentId, 50_000_000, 'dispute.won');
      expect.equal((await s.row(code.cw(a, s.sub('Acme')))).available, 12_000_000n, "the money is back in Acme's Sub-account Wallet");
      expect.equal((await text(s, 'Acme')).reserved.status, 'reserved', "and Acme's sending resumes");
    } finally {
      await s.close();
    }
  },
  'wallet.dispute.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const { paymentId, payAccount } = await clientTopUpSpent(h, expect, s);
      await dispute(h, expect, payAccount, paymentId, 50_000_000);
      await attentionLacks(expect, h, ACME_USER, ['wallet', 'dispute', 'top up'], 'a User of Acme sees no Wallet item', 'Acme');
      await attentionMentions(expect, h, OWNER, ['dispute'], "only the Wallet's admins do");
    } finally {
      await s.close();
    }
  },
  'wallet.dispute.ac6': async ({ h, expect }) => {
    const before = await accountWallet(h, expect);
    const alerts = await count(h, 'select count(*) as n from wallet.internal_alert');
    const outcome = await deliver(h, 'platform', { type: 'dispute.created', data: { disputeId: `dp_${randomUUID()}`, paymentId: `ch_unknown_${randomUUID()}`, amountMicros: 10_000_000, currency: 'USD', feeMicros: 0 } });
    expect.ok(!outcome.ok || (outcome.data as { applied?: boolean }).applied === false, `the event changes nothing: ${JSON.stringify(outcome)}`);
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'no Wallet changes');
    expect.ok((await count(h, 'select count(*) as n from wallet.internal_alert')) > alerts, 'and an internal alert is raised');
  },
  'wallet.dispute.ac7': async ({ h, expect }) => {
    const start = (await accountWallet(h, expect)).balance.amountMicros;
    const topUp = await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(100) }, 'Harbor tops up 100 USD through our payment account');
    const data = { disputeId: `dp_${randomUUID()}`, paymentId: topUp.topUp.paymentId, amountMicros: 100_000_000, currency: 'USD', feeMicros: 0 };
    for (const type of ['dispute.won', 'dispute.created']) {
      const outcome = await deliver(h, 'platform', { type, data });
      expect.ok(outcome.ok, `the provider's ${type} event is taken: ${JSON.stringify(outcome)}`);
    }
    const after = await accountWallet(h, expect);
    expect.equal(after.balance.amountMicros - start, 100_000_000, "Harbor's Wallet keeps the 100 USD: the win waits for its dispute, which then takes nothing");
    expect.equal(after.paused, false, 'and Harbor is never paused');
  },
} satisfies Bindings;
