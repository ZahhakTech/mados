// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, BIRCH_ADMIN, HARBOR_ADMIN, OWNER, accountScope, attention, attentionLacks, attentionMentions, declineNext, usd } from '../_support/money.ts';
import { SEND_TOOLS, channelAccount, sms } from '../_support/messaging.ts';
import { R, ada, approvalOf, call, clock, done, forbidden, many, passTo, poll, refused, mentions, rest } from '../_support/steps.ts';
import { settledText, went } from '../_support/wallet-sends.ts';
import { REBILL_TOOLS, W, accountWallet, rebill } from '../_support/wallet-tools.ts';
import { agencyLedger, code, standIn } from '../_support/wallet.ts';

const SETTING = { on: true, threshold: usd(10), amount: usd(50), monthlyLimit: usd(200) };

async function topUpOffers(h: Harness, who: string, subAccount: string | null = null): Promise<number> {
  return (await attention(h, who, subAccount)).split('top up').length - 1;
}

async function crossing(h: Harness, expect: Expect, s: Awaited<ReturnType<typeof standIn>>, contactId: string): Promise<void> {
  for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
  await s.set(code.wallet(s.accountId), BigInt(SETTING.threshold.amountMicros + 1_000));
  await sms(h, expect, contactId, 'Your order is ready');
  await h.engine?.settle();
}

const TOP_UP = [...SEND_TOOLS, 'conversations.send', 'contacts.create', 'wallet.auto-recharge.update', 'wallet.get'];

async function setLevel(h: Harness, expect: Expect, level: number | null): Promise<void> {
  await done(expect, accountScope(h, OWNER), W.AlertsUpdate, { level: level === null ? null : usd(level) }, `Harbor's alert level ${level ?? 'off'}`);
}

export const uses: BindingFile['uses'] = {
  'wallet.auto-recharge.ac3': [...TOP_UP, 'needs-attention.list'],
  'wallet.auto-recharge.ac7': TOP_UP,
  'wallet.auto-recharge.ac1': [...TOP_UP, 'wallet.receipts.list'],
  'wallet.auto-recharge.ac2': [...TOP_UP, 'conversations.messages.get', 'needs-attention.list'],
  'wallet.auto-recharge.ac6': [...TOP_UP, 'records.bulk.start', 'records.bulk.get'],
  'wallet.auto-recharge.ac4': ['wallet.get'],
  'wallet.auto-recharge.ac5': ['wallet.get', 'approvals.get'],
  'wallet.alert.low.ac1': ['needs-attention.list'],
  'wallet.alert.low.ac2': ['needs-attention.list'],
  'wallet.alert.low.ac3': [...REBILL_TOOLS, 'needs-attention.list'],
  'wallet.alert.low.ac5': ['needs-attention.list', 'wallet.topups.create', 'wallet.get'],
};


export default {
  'wallet.auto-recharge.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await done(expect, accountScope(h, OWNER), W.AutoRechargeUpdate, SETTING, "Harbor's automatic top-up");
      const a = await ada(h, expect);
      await channelAccount(h, expect, 'Acme main number');
      const charges = h.fakes.payments.sent.length;
      const receipts = (await done(expect, accountScope(h, OWNER), W.ReceiptList, { kind: 'topup', limit: 200 }, 'the receipts')).receipts.length;
      await crossing(h, expect, s, a.id);
      const charged = h.fakes.payments.sent.slice(charges);
      expect.equal(charged.map((c) => c.amountMicros), [SETTING.amount.amountMicros], `one automatic top-up of the set amount is charged: ${JSON.stringify(charged)}`);
      const after = await accountWallet(h, expect);
      expect.ok(after.balance.amountMicros > SETTING.amount.amountMicros, `and posted: the balance is ${after.balance.amountMicros}`);
      expect.equal((await done(expect, accountScope(h, OWNER), W.ReceiptList, { kind: 'topup', limit: 200 }, 'the receipts')).receipts.length, receipts + 1, 'with a receipt');
    } finally {
      await s.close();
    }
  },
  'wallet.auto-recharge.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await done(expect, accountScope(h, OWNER), W.AutoRechargeUpdate, { ...SETTING, monthlyLimit: SETTING.amount }, 'Harbor\'s automatic top-up, limited to one a month');
      const a = await ada(h, expect);
      await channelAccount(h, expect, 'Acme main number');
      await crossing(h, expect, s, a.id);
      const used = (await accountWallet(h, expect)).autoRecharge?.usedThisMonth.amountMicros ?? 0;
      expect.equal(used, SETTING.amount.amountMicros, "this month's automatic top-ups have reached the monthly limit");
      const charges = h.fakes.payments.sent.length;
      await crossing(h, expect, s, a.id);
      expect.equal(h.fakes.payments.sent.length, charges, 'no top-up is charged');
      for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
      await s.set(code.wallet(s.accountId), 0n);
      const stopped = await settledText(h, expect, a.id, 'With nothing left');
      expect.ok(!went(stopped) && stopped.status === 'blocked', `a text with the balance at zero is not sent: ${stopped.status} ${stopped.statusDetail ?? ''}`);
      await attentionMentions(expect, h, OWNER, ['limit'], "Needs attention tells Harbor's admins the limit is reached");
      await attentionMentions(expect, h, HARBOR_ADMIN, ['limit'], 'Harbor\'s Admin too');
    } finally {
      await s.close();
    }
  },
  'wallet.auto-recharge.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await done(expect, accountScope(h, OWNER), W.AutoRechargeUpdate, SETTING, "Harbor's automatic top-up");
      await channelAccount(h, expect, 'Acme main number');
      const ids = await many(h, expect, 40, (i) => ({ phone: `+1202555${String(6000 + i).padStart(4, '0')}` }));
      for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
      await s.set(code.wallet(s.accountId), BigInt(SETTING.threshold.amountMicros + 1_000));
      const charges = h.fakes.payments.sent.length;
      const job = await done(expect, rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'sms', body: 'Your order is ready' } }, 'Acme texts 40 Contacts');
      await poll(async () => {
        await h.engine?.settle();
        return (await done(expect, rest(h, 'Sam'), R.BulkGet, { id: job.id }, 'reading the send')).status === 'finished' ? true : null;
      }, 'the send finishing');
      expect.equal(h.fakes.payments.sent.length - charges, 1, 'exactly one automatic top-up is charged');
    } finally {
      await s.close();
    }
  },
  'wallet.auto-recharge.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await done(expect, accountScope(h, OWNER), W.AutoRechargeUpdate, SETTING, "Harbor's automatic top-up");
      const a = await ada(h, expect);
      await channelAccount(h, expect, 'Acme main number');
      declineNext(h);
      await crossing(h, expect, s, a.id);
      const after = await accountWallet(h, expect);
      expect.ok(after.balance.amountMicros <= SETTING.threshold.amountMicros + 1_000, `nothing is posted: no top-up adds to the balance, got ${after.balance.amountMicros}`);
      expect.ok(after.autoRecharge !== null && after.autoRecharge.stoppedReason !== null, `automatic top-up stops until the card is fixed: ${JSON.stringify(after.autoRecharge)}`);
      await attentionMentions(expect, h, OWNER, ['declined'], 'Needs attention says why');
    } finally {
      await s.close();
    }
  },
  'wallet.auto-recharge.ac7': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await done(expect, accountScope(h, OWNER), W.AutoRechargeUpdate, SETTING, "Harbor's automatic top-up");
      const a = await ada(h, expect);
      await channelAccount(h, expect, 'Acme main number');
      for (let month = 1; month <= 3; month++) {
        for (let i = 0; i < month; i++) await crossing(h, expect, s, a.id);
        const wallet = await accountWallet(h, expect);
        expect.ok((wallet.autoRecharge?.usedThisMonth.amountMicros ?? 0) >= month * SETTING.amount.amountMicros, `month ${month}: automatic top-ups keep running, got ${JSON.stringify(wallet.autoRecharge)}`);
        expect.equal({ amount: wallet.autoRecharge?.amount, monthlyLimit: wallet.autoRecharge?.monthlyLimit }, { amount: SETTING.amount, monthlyLimit: SETTING.monthlyLimit }, `month ${month}: the amount and the monthly limit stay exactly as Harbor set them`);
        await passTo(h, clock(h) + 31 * 86_400_000);
      }
    } finally {
      await s.close();
    }
  },
  'wallet.auto-recharge.ac4': async ({ h, expect }) => {
    const before = (await accountWallet(h, expect)).autoRecharge;
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.AutoRechargeUpdate, SETTING), `over ${d.surface}`);
    expect.equal((await accountWallet(h, expect)).autoRecharge, before, 'the setting is unchanged');
  },
  'wallet.auto-recharge.ac5': async ({ h, expect }) => {
    const set = await done(expect, accountScope(h, OWNER), W.AutoRechargeUpdate, SETTING, "the Owner sets Harbor's monthly limit");
    expect.equal(set.monthlyLimit, usd(200), 'the limit is set');
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, W.AutoRechargeUpdate, { ...SETTING, monthlyLimit: usd(500) }), 'the assistant raises the monthly limit');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the change waits in the Approvals list');
    expect.equal((await accountWallet(h, expect)).autoRecharge?.monthlyLimit, usd(200), 'the old limit stays until someone approves');
  },
  'wallet.alert.low.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await s.set(code.wallet(s.accountId), 50_000_000n);
      await setLevel(h, expect, 20);
      const owner = await topUpOffers(h, OWNER);
      const admin = await topUpOffers(h, HARBOR_ADMIN);
      await s.set(code.wallet(s.accountId), 5_000_000n);
      expect.equal(await topUpOffers(h, OWNER), owner + 1, "Harbor's Owner gets one Needs attention item with a top-up button");
      expect.equal(await topUpOffers(h, HARBOR_ADMIN), admin + 1, 'and so does its Admin');
    } finally {
      await s.close();
    }
  },
  'wallet.alert.low.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await setLevel(h, expect, 20);
      await s.set(code.wallet(s.accountId), 1_000_000n);
      await attentionLacks(expect, h, ACME_USER, ['wallet', 'balance', 'top up'], 'no Wallet item shows for a User of Acme', 'Acme');
    } finally {
      await s.close();
    }
  },
  'wallet.alert.low.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await s.set(code.cw(a, acme), 30_000_000n, agencyLedger(a, 'USD'));
      await setLevel(h, expect, 20);
      await s.set(code.wallet(a), 1_000_000n);
      await attentionLacks(expect, h, ACME_ADMIN, ['top up'], "nothing about Harbor's balance shows for Acme's Admin", 'Acme');
      await done(expect, h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest'), W.AlertsUpdate, { subAccountId: acme, level: usd(10) }, "Acme's own alert level");
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      await attentionMentions(expect, h, ACME_ADMIN, ['top up'], "when Acme's Sub-account Wallet drops below its level, Acme's admins see it", 'Acme');
      await attentionLacks(expect, h, BIRCH_ADMIN, ['top up'], "and Birch's Admin does not", 'Birch');
    } finally {
      await s.close();
    }
  },
  'wallet.alert.low.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(accountScope(h, OWNER), W.AlertsUpdate, { level: { amountMicros: -1_000_000, currency: 'USD' } }), 'invalid_input', 'a negative alert level', 'level');
    mentions(expect, message, ['level'], 'the error names the level');
  },
  'wallet.alert.low.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await s.set(code.wallet(s.accountId), 50_000_000n);
      await setLevel(h, expect, 20);
      const clear = await topUpOffers(h, OWNER);
      await s.set(code.wallet(s.accountId), 5_000_000n);
      expect.equal(await topUpOffers(h, OWNER), clear + 1, 'Harbor has a low-balance item');
      await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(20) }, 'they top up above the level');
      expect.ok((await accountWallet(h, expect)).balance.amountMicros > 20_000_000, 'the balance is above the level');
      expect.equal(await topUpOffers(h, OWNER), clear, 'the item clears without anyone dismissing it');
    } finally {
      await s.close();
    }
  },
} satisfies Bindings;
