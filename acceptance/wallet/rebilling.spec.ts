// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { boot, type Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import { SALE_TOOLS, brandId, connectAccountPayments, harborPay, pro, subscribe } from '../_support/account.ts';
import * as B from '../contracts/brands.ts';
import * as AIC from '../contracts/ai.ts';
import * as C from '../contracts/contacts.ts';
import { ACME_ADMIN, ACME_USER, BIRCH_ADMIN, HARBOR_DIGITAL, KESTREL_OWNER, OWNER, attentionMentions, accountScope, declineNext, lastCharge, usd } from '../_support/money.ts';
import { ada, call, done, forbidden, ident, mentions, poll, refused, rest, userId } from '../_support/steps.ts';
import { SMS_TOOLS, V, modelCallsSince, textUnanswered, withAgent } from '../_support/live-agents.ts';
import { conversationsOf } from '../_support/messaging.ts';
import { REBILL_TOOLS, W, count, rebill, reservation, usageOf } from '../_support/wallet-tools.ts';
import { agencyLedger, code, report, standIn, text, type StandIn } from '../_support/wallet.ts';

const acmeAdmin = (h: Parameters<typeof accountScope>[0]) => h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest');

async function rebillAcmeForTopUps(h: Parameters<typeof accountScope>[0], expect: Parameters<typeof harborPay>[1]): Promise<void> {
  const s = await standIn(h);
  try {
    await rebill(h, expect, s, 'Acme');
  } finally {
    await s.close();
  }
  await harborPay(h, expect);
}


async function minuteCall(s: StandIn, subName: string): Promise<string> {
  const subAccountId = s.sub(subName);
  const opId = `op-${randomUUID()}`;
  const reserved = await s.w.reserve({ subAccountId, opId, item: 'voice.out', units: 1n });
  if (reserved.status === 'refused') throw new Error(`the call was refused: ${reserved.reason}`);
  await s.w.markAttempted(subAccountId, opId);
  const ref = `CA${randomUUID().replace(/-/g, '')}`;
  await s.w.saveProviderRef(subAccountId, opId, ref);
  await report(s, subName, opId, ref, 'voice.out', 1, reserved.reservationId);
  return opId;
}

async function brandRebillsCalls<T>(h: Harness, expect: Expect, s: StandIn, markupBps: number, fn: () => Promise<T>): Promise<T> {
  await harborPay(h, expect);
  await done(expect, accountScope(h, OWNER), A.RebillingSet, { target: { brandId: brandId(h) }, item: 'calls', rebill: true, markupBps }, `'Harbor Digital' rebills calls at ${markupBps / 10_000}x`);
  await s.w.reloadPrices();
  s.advance(Math.max(1, Date.now() + 1 - s.now().getTime()));
  try {
    return await fn();
  } finally {
    await call(accountScope(h, OWNER), A.RebillingSet, { target: { brandId: brandId(h) }, item: 'calls', rebill: false });
    await s.w.reloadPrices();
  }
}

const READS = ['wallet.reservations.get', 'wallet.usage.list'];

export const uses: BindingFile['uses'] = {
  'wallet.rebill.ac2': [...REBILL_TOOLS, ...READS, 'payments.accounts.connect', 'brands.payment-account.set', 'contacts.create', 'ai.text.draft'],
  'wallet.rebill.ac3': [...REBILL_TOOLS, ...READS, ...SMS_TOOLS, 'live-ai-agents.handoff', 'conversations.get', 'needs-attention.list'],
  'wallet.rebill.ac1': [...REBILL_TOOLS, ...READS],
  'wallet.rebill.ac4': [...REBILL_TOOLS, 'rebilling.get', 'wallet.usage.list'],
  'wallet.rebill.ac5': [...REBILL_TOOLS, ...READS],
  'wallet.rebill.ac6': [...READS],
  'wallet.rebill.ac7': [...REBILL_TOOLS, ...READS],
  'wallet.rebill.ac8': [...REBILL_TOOLS, ...READS],
  'wallet.rebill.ac9': [...REBILL_TOOLS, ...READS, ...SALE_TOOLS, 'wallet.get'],
  'wallet.rebill.ac10': [...REBILL_TOOLS, ...READS, 'wallet.get'],
  'wallet.rebill.ac11': [...REBILL_TOOLS, ...READS],
  'wallet.client.topup.ac1': [...REBILL_TOOLS, 'wallet.get', 'wallet.receipts.list'],
  'wallet.client.topup.ac2': [...REBILL_TOOLS],
  'wallet.client.topup.ac3': [...REBILL_TOOLS, 'wallet.get'],
  'wallet.client.topup.ac4': [...REBILL_TOOLS, 'wallet.caps.update'],
  'wallet.client.topup.ac5': [...REBILL_TOOLS, 'wallet.get'],
};


export default {
  'wallet.rebill.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const sent = await text(s, 'Acme', { estimate: 2, billed: 1 });
      if (sent.reserved.status === 'refused') throw new Error('the text was refused');
      const r = await reservation(h, expect, sent.reserved.reservationId);
      expect.equal([r.slice?.settled.amountMicros, r.subAccountWallet?.settled.amountMicros, r.subAccountWallet?.settled.currency], [10_000, 20_000, 'USD'], "Acme's slice is charged our price and its Sub-account Wallet twice that");
      expect.equal([(await s.row(code.slice(a, acme))).available, (await s.row(code.cw(a, acme))).available], [990_000n, 4_980_000n], 'rows after the settlement');
      await s.hourClose();
      expect.equal(await s.balanced(), [], "our ledger and Harbor's each add up to zero");
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await rebill(h, expect, s, 'Acme');
      await s.set(code.wallet(s.accountId), 10_000_000n);
      await s.set(code.cw(s.accountId, s.sub('Acme')), 5_000_000n, agencyLedger(s.accountId, 'USD'));
      await text(s, 'Acme', { estimate: 1, billed: 1 });
      for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, A.RebillingGet, { subAccountId: s.sub('Acme') }), `over ${d.surface}: our prices behind Acme's charges`);
        const usage = await done(expect, d, W.UsageList, {}, `over ${d.surface}: Acme's usage`);
        expect.ok(usage.usage.length > 0 && usage.usage.every((u) => u.charge === null && u.clientCharge !== null), "Acme sees only Harbor's prices");
        expect.equal(usage.totals.charge, null, 'and no total at our prices');
      }
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await s.set(code.wallet(a), 10_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const held = await text(s, 'Acme', { estimate: 1, settle: false });
      if (held.reserved.status === 'refused') throw new Error('the text was refused');
      await rebill(h, expect, s, 'Acme', { markupBps: 30_000 });
      await s.w.markAttempted(acme, held.opId);
      expect.equal(await report(s, 'Acme', held.opId, held.providerRef, 'sms.out', 1, held.reserved.reservationId), 'settled', 'the text settles after the change');
      const after = await text(s, 'Acme', { estimate: 1, billed: 1 });
      const usage = await usageOf(h, expect, acme);
      const clientCharge = (op: string) => usage.find((u) => u.opId === op)?.clientCharge?.amountMicros;
      expect.equal([clientCharge(held.opId), clientCharge(after.opId)], [20_000, 30_000], 'at the price in force when it was sent; texts after the change use the new one');
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const cedar = s.sub('Cedar');
      await s.set(code.wallet(a), 10_000_000n);
      await s.set(code.slice(a, cedar), 1_000_000n);
      const sent = await text(s, 'Cedar', { estimate: 1, billed: 1 });
      if (sent.reserved.status === 'refused') throw new Error('the text was refused');
      expect.equal(sent.reserved.subAmount, 0n, 'nothing is reserved on a Sub-account Wallet');
      const r = await reservation(h, expect, sent.reserved.reservationId);
      expect.equal([r.slice?.settled.amountMicros, r.subAccountWallet], [10_000, null], "only Cedar's slice is charged, and no Sub-account Wallet is touched");
      expect.equal(await s.w.row(code.cw(a, cedar)), null, 'Cedar has no Sub-account Wallet');
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac7': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await rebill(h, expect, s, 'Acme', { markupBps: 20_000 });
      await rebill(h, expect, s, 'Birch', { markupBps: 30_000 });
      await s.set(code.wallet(a), 50_000_000n);
      for (const sub of ['Acme', 'Birch']) {
        await s.set(code.slice(a, s.sub(sub)), 1_000_000n);
        await s.set(code.cw(a, s.sub(sub)), 5_000_000n, agencyLedger(a, 'USD'));
      }
      const acmeText = await text(s, 'Acme', { estimate: 1, billed: 1 });
      const birchText = await text(s, 'Birch', { estimate: 1, billed: 1 });
      const charged = async (sub: string, op: string) => (await usageOf(h, expect, s.sub(sub))).find((u) => u.opId === op)?.clientCharge?.amountMicros;
      expect.equal(await charged('Acme', acmeText.opId), 20_000, "Acme's Sub-account Wallet is charged twice our price, never Birch's three times");
      expect.equal(await charged('Birch', birchText.opId), 30_000, "Birch's texts are charged at three times");
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac8': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await rebill(h, expect, s, 'Acme', { markupBps: 20_000 });
      await rebill(h, expect, s, 'Birch', { markupBps: 20_000 });
      await done(expect, accountScope(h, OWNER), A.RebillingSet, { target: { subAccountId: s.sub('Birch') }, item: 'texts', rebill: false }, "Harbor stops rebilling Birch's texts");
      await s.w.reloadPrices();
      s.advance(Math.max(1, Date.now() + 1 - s.now().getTime()));
      await s.set(code.wallet(a), 50_000_000n);
      for (const sub of ['Acme', 'Birch']) await s.set(code.slice(a, s.sub(sub)), 1_000_000n);
      await s.set(code.cw(a, s.sub('Acme')), 5_000_000n, agencyLedger(a, 'USD'));
      const acmeText = await text(s, 'Acme', { estimate: 1, billed: 1 });
      const birchText = await text(s, 'Birch', { estimate: 1, billed: 1 });
      if (birchText.reserved.status === 'refused') throw new Error("Birch's text was refused");
      const acme = (await usageOf(h, expect, s.sub('Acme'))).find((u) => u.opId === acmeText.opId);
      expect.equal(acme?.clientCharge?.amountMicros, 20_000, "Acme's Sub-account Wallet is still charged twice our price");
      const r = await reservation(h, expect, birchText.reserved.reservationId);
      expect.equal([r.slice?.settled.amountMicros, r.subAccountWallet?.settled.amountMicros ?? null], [10_000, null], "Birch's text is charged only to Birch's slice");
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac9': async ({ expect }) => {
    const h = await boot({ engine: true });
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      const plan = await pro(h, expect);
      await subscribe(h, expect, 'Acme', plan.id);
      await done(expect, accountScope(h, OWNER), A.RebillingSet, { target: { clientPlanId: plan.id }, item: 'texts', rebill: true, markupBps: 20_000 }, "'Pro' rebilling texts at twice our price");
      await s.w.reloadPrices();
      s.advance(Math.max(1, Date.now() + 1 - s.now().getTime()));
      const list = await done(expect, accountScope(h, OWNER), A.RebillingGet, { subAccountId: acme }, "Acme's price list");
      const texts = list.lines.find((l) => l.item === 'texts');
      expect.equal([texts?.rebilled, texts?.markupBps, texts?.from], [true, 20_000, 'client-plan'], "Acme's texts are rebilled at 2x from its Client plan, with no setting of its own");
      await done(expect, accountScope(h, OWNER), W.WalletGet, { subAccountId: acme }, "Acme's Wallet");
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      if (sent.reserved.status === 'refused') throw new Error(`Acme's text was refused: ${sent.reserved.reason}`);
      const u = (await usageOf(h, expect, acme)).find((x) => x.opId === sent.opId);
      expect.equal([u?.charge?.amountMicros, u?.clientCharge?.amountMicros], [10_000, 20_000], "Acme's slice is charged our price for the segment, and its Sub-account Wallet twice that, the Client plan's markup");
    } finally {
      await s.close();
      await h.close();
    }
  },
  'wallet.rebill.ac10': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const cedar = s.sub('Cedar');
      await brandRebillsCalls(h, expect, s, 20_000, async () => {
        const read = await done(expect, accountScope(h, OWNER), W.WalletGet, { subAccountId: cedar }, "Cedar's Wallet");
        expect.equal(read.subAccountWallet?.available.currency, 'USD', "Cedar has a Sub-account Wallet in Harbor's rebilling currency");
        await s.set(code.wallet(a), 50_000_000n);
        await s.set(code.slice(a, cedar), 1_000_000n);
        await s.set(code.cw(a, cedar), 5_000_000n, agencyLedger(a, 'USD'));
        const op = await minuteCall(s, 'Cedar');
        const u = (await usageOf(h, expect, cedar)).find((x) => x.opId === op);
        expect.equal([u?.charge?.amountMicros, u?.clientCharge?.amountMicros], [20_000, 40_000], "Cedar's slice is charged our price for the minute, and its Sub-account Wallet twice that");
      });
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac11': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const cedar = s.sub('Cedar');
      await brandRebillsCalls(h, expect, s, 20_000, async () => {
        await s.set(code.wallet(a), 50_000_000n);
        await s.set(code.slice(a, cedar), 1_000_000n);
        const sent = await text(s, 'Cedar', { estimate: 1, billed: 1 });
        if (sent.reserved.status === 'refused') throw new Error("Cedar's text was refused");
        const r = await reservation(h, expect, sent.reserved.reservationId);
        expect.equal([r.slice?.settled.amountMicros, r.subAccountWallet?.settled.amountMicros ?? null], [10_000, null], "only Cedar's slice is charged for the text, and its Sub-account Wallet is not touched");
      });
    } finally {
      await s.close();
    }
  },
  'wallet.client.topup.ac1': async ({ h, expect }) => {
    await rebillAcmeForTopUps(h, expect);
    const payAccount = await harborPay(h, expect);
    const acme = h.world.subAccount('Acme').id;
    const before = await done(expect, acmeAdmin(h), W.WalletGet, {}, "Acme's Sub-account Wallet");
    const out = await done(expect, acmeAdmin(h), W.ClientTopUpCreate, { subAccountId: acme, amount: usd(50) }, "Acme's Admin tops up 50 USD");
    expect.equal(out.subAccountWallet.available.amountMicros - (before.subAccountWallet?.available.amountMicros ?? 0), 50_000_000, "Acme's Sub-account Wallet rises by 50 USD");
    expect.equal([out.topUp.paymentAccountId, out.topUp.liability, out.topUp.paymentId], [payAccount, 'account', lastCharge(h).id], "the payment is on Harbor's Payment account, and the liability is Harbor's");
    expect.equal(out.receipt.brandId, h.world.brand(HARBOR_DIGITAL).id, "the receipt comes from Harbor's Brand");
    expect.equal(await count(h, `select count(*) as n from wallet.transfer where ledger = 'USD' and payment_ref = $1`, [out.topUp.paymentId]), 0, 'our own ledger has no posting for it');
  },
  'wallet.client.topup.ac2': async ({ h, expect }) => {
    await rebillAcmeForTopUps(h, expect);
    const charges = h.fakes.payments.sent.length;
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.ClientTopUpCreate, { subAccountId: h.world.subAccount('Acme').id, amount: usd(50) }), `over ${d.surface}`);
    expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
  },
  'wallet.client.topup.ac3': async ({ h, expect }) => {
    await rebillAcmeForTopUps(h, expect);
    const before = await done(expect, acmeAdmin(h), W.WalletGet, {}, "Acme's Sub-account Wallet");
    declineNext(h, 'Your card was declined.');
    const message = refused(expect, await call(acmeAdmin(h), W.ClientTopUpCreate, { subAccountId: h.world.subAccount('Acme').id, amount: usd(50) }), 'invalid_input', 'a top-up on a declined card', 'amount');
    mentions(expect, message, ['declined'], 'they see the decline reason');
    expect.equal((await done(expect, acmeAdmin(h), W.WalletGet, {}, 'again')).subAccountWallet?.available, before.subAccountWallet?.available, 'the balance is unchanged');
  },
  'wallet.client.topup.ac4': async ({ h, expect }) => {
    await rebillAcmeForTopUps(h, expect);
    const acme = h.world.subAccount('Acme').id;
    await done(expect, accountScope(h, OWNER), W.CapUpdate, { subAccountId: acme, clientTopUpsPerDay: usd(60) }, 'Harbor sets a daily limit for client top-ups');
    try {
      let refusal: string | null = null;
      for (let i = 0; i < 5 && refusal === null; i++) {
        const charges = h.fakes.payments.sent.length;
        const outcome = await call(acmeAdmin(h), W.ClientTopUpCreate, { subAccountId: acme, amount: usd(20) });
        if (!outcome.ok) {
          refusal = refused(expect, outcome, 'quota_exceeded', 'a top-up past the daily limit');
          expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
        }
      }
      expect.ok(refusal !== null, 'the limit is reached');
      mentions(expect, refusal ?? '', ['limit'], 'the error names the limit');
    } finally {
      await done(expect, accountScope(h, OWNER), W.CapUpdate, { subAccountId: acme, clientTopUpsPerDay: null }, 'the limit is lifted for later steps');
    }
  },
  'wallet.client.topup.ac5': async ({ h, expect }) => {
    await rebillAcmeForTopUps(h, expect);
    const s = await standIn(h);
    try {
      await rebill(h, expect, s, 'Birch');
    } finally {
      await s.close();
    }
    const charges = h.fakes.payments.sent.length;
    const birch = h.as(BIRCH_ADMIN, { subAccount: 'Birch' }).driver('rest');
    refused(expect, await call(birch, W.ClientTopUpCreate, { subAccountId: h.world.subAccount('Acme').id, amount: usd(50) }), 'not_found', "Birch's Admin tops up Acme's Sub-account Wallet by its id");
    expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
  },
  'wallet.rebill.ac2': async ({ h, expect }) => {
    const owner = accountScope(h, KESTREL_OWNER);
    const payments = await connectAccountPayments(h, expect, { who: KESTREL_OWNER });
    await done(expect, owner, B.PaymentAccountSet, { brandId: brandId(h, 'Kestrel'), paymentAccountId: payments.id }, "Kestrel's Brand sells through its Payment account");
    const s = await standIn(h, { account: 'Kestrel' });
    try {
      const a = s.accountId;
      const sub = s.sub('Kestrel');
      await done(expect, owner, A.RebillingSet, { target: { subAccountId: sub }, item: 'ai', rebill: true, markupBps: 20_000, currency: 'EUR' }, "Kestrel rebills its Sub-account's AI in EUR");
      await s.w.reloadPrices();
      const lag = Date.now() + 1 - s.now().getTime();
      if (lag > 0) s.advance(lag);
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, sub), 5_000_000n);
      await s.set(code.cw(a, sub), 50_000_000n, agencyLedger(a, 'EUR'));
      const staff = rest(h, KESTREL_OWNER, 'Kestrel');
      const ada_ = await done(expect, staff, C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@kestrel.example') }, 'adding Ada in Kestrel');
      const seen = new Set((await usageOf(h, expect, sub, owner)).map((u) => u.id));
      await done(expect, staff, AIC.TextDraft, { action: 'draft', brief: 'A reply to Ada: we are closed on Sundays.', recordId: ada_.id }, 'an AI reply to Ada');
      const ai = await poll(async () => {
        const fresh = (await usageOf(h, expect, sub, owner)).filter((u) => !seen.has(u.id) && u.item.startsWith('ai') && u.outcome !== 'released');
        return fresh.length && fresh.every((u) => u.outcome !== 'deferred') ? fresh : null;
      }, 'the AI reply settled in the usage');
      for (const u of ai) {
        expect.equal(u.clientCharge?.currency, 'EUR', `the Sub-account Wallet is charged in EUR at Kestrel's prices (${u.item})`);
        expect.ok((u.clientCharge?.amountMicros ?? 0) > 0, `with a charge at Kestrel's prices (${u.item})`);
        expect.equal(u.charge?.currency, 'USD', `our USD ledger gets only our price (${u.item})`);
      }
      await s.hourClose();
      expect.equal(await s.balanced(), [], "no transfer crosses the two: our ledger and Kestrel's each add up to zero");
    } finally {
      await s.close();
    }
  },
  'wallet.rebill.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme', { item: 'ai' });
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 5_000_000n);
      await s.set(code.cw(a, acme), 0n, agencyLedger(a, 'USD'));
      const ada_ = await ada(h, expect);
      const sam = userId(h, 'Sam');
      const seen = new Set((await usageOf(h, expect, acme)).map((u) => u.id));
      await withAgent(h, expect, { tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { userId: sam } }, async () => {
        const { mark } = await textUnanswered(h, expect, ada_, 'Are you open on Sunday?', "Ada's message arrives");
        expect.equal(modelCallsSince(h, mark).length, 0, 'the AI does not run');
      });
      const ai = (await usageOf(h, expect, acme)).filter((u) => !seen.has(u.id) && u.item.startsWith('ai'));
      expect.equal(ai.map((u) => [u.item, u.outcome]), [], 'nothing is reserved on either Wallet for the AI');
      const conversation = (await conversationsOf(h, expect, ada_.id, ACME_ADMIN))[0];
      const c = await done(expect, acmeAdmin(h), V.ConversationGet, { id: conversation?.id ?? '', markRead: false }, 'the conversation');
      expect.equal(c.assigneeId, sam, 'the conversation goes to a person');
      await attentionMentions(expect, h, ACME_ADMIN, ['top'], "Needs attention asks Acme's admins to top up", 'Acme');
    } finally {
      await s.close();
    }
  },
} satisfies Bindings;
