// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/money.ts';
import { paymentAccount, P as PAY } from '../_support/payments.ts';
import { about, attention } from '../_support/platform.ts';
import { ADMIN, R, approvalOf, approve } from '../_support/steps.ts';
import { payoutsFake, payoutsSince } from '../_support/fakes-payouts.ts';
import { liveAgent } from '../records/principals.ts';
import { DAY, M, SAM, asLacking, call, done, refused, rest } from './helpers.ts';
import { AFFILIATE_TOOLS, affiliate, commissionsOf, commissionsWhen, program, waitingPasses } from './affiliates-support.ts';

const TOOLS = [...AFFILIATE_TOOLS, 'affiliates.sales.add', 'affiliate-payouts.create', 'payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive'];
const amount = (n: number) => usd(n).amountMicros;

async function owed(h: Harness, expect: Expect, firstName: string, sales: number, programId?: string, wait = true) {
  const p = programId ?? (await program(h, expect, 25)).program.id;
  const { affiliate: a } = await affiliate(h, expect, p, firstName);
  for (let i = 0; i < sales; i++) await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: a.id, amount: usd(100) }, `${firstName}'s sale ${i + 1}`);
  await commissionsWhen(h, expect, a.id, (c) => c.length === sales, `${firstName}'s ${sales} commissions`);
  if (wait) {
    await waitingPasses(h);
    await commissionsWhen(h, expect, a.id, (c) => c.every((x) => x.status === 'payable'), `${firstName}'s commissions payable`);
  }
  return { affiliate: a, programId: p };
}


export const uses: BindingFile['uses'] = {
  'marketing.affiliate.payout.ac1': [...TOOLS, 'payments.transactions.list'],
  'marketing.affiliate.payout.ac2': TOOLS,
  'marketing.affiliate.payout.ac3': [...TOOLS, 'needs-attention.list'],
  'marketing.affiliate.payout.ac4': TOOLS,
  'marketing.affiliate.payout.ac5': TOOLS,
  'marketing.affiliate.payout.ac6': [...TOOLS, 'affiliate-payouts.record'],
  'marketing.affiliate.payout.ac7': [...TOOLS, 'approvals.get', 'approvals.decide'],
  'marketing.affiliate.payout.ac8': TOOLS,
};

const bound = {
  'marketing.affiliate.payout.ac1': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada } = await owed(h, expect, 'Ada', 3);
    const mark = payoutsFake(h).payouts.length;
    const out = await done(expect, rest(h, ADMIN), M.PayoutCreate, { affiliateIds: [ada.id] }, 'paying Ada');
    const took = payoutsSince(h, mark);
    expect.equal(took.map((p) => p.amountMicros), [amount(75)], 'fake-pay receives one payout of 75');
    const [payout] = out.payouts;
    expect.equal([payout?.affiliateId, payout?.status, payout?.amount.amountMicros], [ada.id, 'paid', amount(75)], 'to Ada');
    const commissions = await commissionsOf(expect, rest(h, SAM), ada.id);
    expect.ok(commissions.length === 3 && commissions.every((c) => c.status === 'paid' && c.payoutId === payout?.id), 'the commissions show as paid');
    const ledger = (await done(expect, rest(h, ADMIN), PAY.TransactionList, {}, 'reading the payments ledger')).transactions;
    expect.ok(JSON.stringify(ledger).includes(payout?.id ?? '-') || JSON.stringify(ledger).includes(took[0]?.id ?? '-'), 'and the ledger holds the payout');
  },

  'marketing.affiliate.payout.ac2': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada } = await owed(h, expect, 'Ada', 3);
    const mark = payoutsFake(h).payouts.length;
    await asLacking(h, 'marketing', ['manage-settings'], async (d) => refused(expect, await call(d, M.PayoutCreate, { affiliateIds: [ada.id] }), 'forbidden', 'paying Ada'));
    expect.equal(payoutsSince(h, mark).length, 0, 'nothing is paid');
    expect.ok((await commissionsOf(expect, rest(h, SAM), ada.id)).every((c) => c.status === 'payable'), 'her commissions stay payable');
  },

  'marketing.affiliate.payout.ac3': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada, programId } = await owed(h, expect, 'Ada', 3, undefined, false);
    const { affiliate: bob } = await owed(h, expect, 'Bob', 1, programId);
    payoutsFake(h).failPayoutOf(amount(25), { code: 'account_closed', message: "The payee's bank account is closed." });
    const mark = payoutsFake(h).payouts.length;
    const out = await done(expect, rest(h, ADMIN), M.PayoutCreate, { affiliateIds: [ada.id, bob.id] }, 'paying Ada and Bob in one batch');
    expect.equal(payoutsSince(h, mark).map((p) => p.amountMicros), [amount(75)], 'Ada is paid');
    const bobs = out.payouts.find((p) => p.affiliateId === bob.id);
    expect.equal(bobs?.status, 'failed', "Bob's payout failed");
    const commissions = await commissionsOf(expect, rest(h, SAM), bob.id);
    expect.ok(commissions.every((c) => c.status === 'payable' && c.payoutId === null), "Bob's commissions return to payable");
    const items = about(await attention(h, expect, ADMIN), ['payout']);
    expect.ok(items.some((i) => /bank account is closed/i.test(`${i.title} ${i.detail}`)), `Needs attention lists Bob's payout with the provider's reason (${JSON.stringify(items.map((i) => i.detail))})`);
  },

  'marketing.affiliate.payout.ac4': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada } = await owed(h, expect, 'Ada', 3);
    const mark = payoutsFake(h).payouts.length;
    const operationId = randomUUID();
    payoutsFake(h).payoutBehaveNext('timeout-after-accept');
    await call(rest(h, ADMIN), M.PayoutCreate, { affiliateIds: [ada.id] }, { operationId });
    await call(rest(h, ADMIN), M.PayoutCreate, { affiliateIds: [ada.id] }, { operationId });
    payoutsFake(h).settleUnknownPayouts();
    await h.engine?.settle();
    await call(rest(h, ADMIN), M.PayoutCreate, { affiliateIds: [ada.id] }, { operationId });
    expect.equal(payoutsSince(h, mark).map((p) => p.amountMicros), [amount(75)], 'Ada is paid once');
    const commissions = await commissionsWhen(h, expect, ada.id, (c) => c.every((x) => x.status === 'paid'), 'her commissions paid');
    expect.equal(new Set(commissions.map((c) => c.payoutId)).size, 1, 'by one payout');
  },

  'marketing.affiliate.payout.ac5': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { program: p } = await program(h, expect, 25);
    const { affiliate: ada } = await affiliate(h, expect, p.id, 'Ada');
    await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }, 'a sale 31 days ago');
    await h.clock.advance(21 * DAY);
    await done(expect, rest(h, SAM), M.SaleAdd, { affiliateId: ada.id, amount: usd(100) }, 'a sale 10 days ago');
    await h.clock.advance(10 * DAY);
    await h.engine?.settle();
    const mark = payoutsFake(h).payouts.length;
    await done(expect, rest(h, ADMIN), M.PayoutCreate, { affiliateIds: [ada.id] }, 'paying Ada');
    expect.equal(payoutsSince(h, mark).map((x) => x.amountMicros), [amount(25)], 'only the older commission is paid');
    const statuses = (await commissionsOf(expect, rest(h, SAM), ada.id)).map((c) => c.status).sort();
    expect.equal(statuses, ['paid', 'pending'], 'the one earned 10 days ago is left out, as its waiting period has not ended');
  },

  'marketing.affiliate.payout.ac6': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada } = await owed(h, expect, 'Ada', 3);
    const mark = payoutsFake(h).payouts.length;
    const payout = await done(expect, rest(h, ADMIN), M.PayoutRecord, { affiliateId: ada.id, amount: usd(75), note: 'Paid by bank transfer' }, 'recording the 75 paid by bank transfer');
    expect.equal([payout.method, payout.amount.amountMicros], ['outside', amount(75)], 'the payment is recorded as made outside the app');
    expect.ok((await commissionsOf(expect, rest(h, SAM), ada.id)).every((c) => c.status === 'paid'), 'her commissions show as paid');
    expect.equal(payoutsSince(h, mark).length, 0, 'and no money moves');
  },

  'marketing.affiliate.payout.ac7': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada } = await owed(h, expect, 'Ada', 3);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme', spendingLeftMicros: amount(50) }).driver('mcp');
    const mark = payoutsFake(h).payouts.length;
    const operationId = `payout-${Date.now().toString(36)}`;
    const first = await call(assistant, M.PayoutCreate, { affiliateIds: [ada.id] }, { operationId });
    const approvalId = approvalOf(expect, first, 'the assistant paying Ada');
    const asked = await done(expect, rest(h, ADMIN), R.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal(asked.status, 'waiting', 'it waits for a person');
    const whole = (await call(rest(h, ADMIN), R.ApprovalGet, { id: approvalId })) as { ok: boolean; data?: { summary?: unknown; reason?: unknown; amount?: { amountMicros?: unknown } | null } };
    const shown = [first.ok ? '' : first.error.message, String(whole.data?.summary ?? ''), String(whole.data?.reason ?? '')].join(' ');
    expect.ok(/(^|[^\d.])75([.,]00)?(\D|$)/.test(shown) || whole.data?.amount?.amountMicros === amount(75), `the approval names the payout of 75 (${shown}; amount ${JSON.stringify(whole.data?.amount ?? null)})`);
    expect.equal(payoutsSince(h, mark).length, 0, 'nothing is paid until a person approves');
    await approve(h, expect, approvalId, 'Acme Owner');
    expect.done(await call(assistant, M.PayoutCreate, { affiliateIds: [ada.id] }, { approvalId, operationId }), 'the assistant pays again with the approval');
    expect.equal(payoutsSince(h, mark).map((p) => p.amountMicros), [amount(75)], 'then the 75 is paid');
  },

  'marketing.affiliate.payout.ac8': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const { affiliate: ada } = await owed(h, expect, 'Ada', 3);
    const agent = liveAgent(h, ['affiliate-payouts.create', 'affiliates.commissions.list']);
    const mark = payoutsFake(h).payouts.length;
    const outcome = await call(agent.driver, M.PayoutCreate, { affiliateIds: [ada.id] });
    expect.ok(!outcome.ok, `the Live AI agent has no payout tool (${JSON.stringify(outcome).slice(0, 200)})`);
    expect.equal(payoutsSince(h, mark).length, 0, 'nothing is paid');
  },
} satisfies Bindings;

const FAILING: Record<string, string> = {};

export const pending: BindingFile['pending'] = FAILING;

export const failing: Bindings = Object.fromEntries(Object.entries(bound).filter(([key]) => key in FAILING));

export default Object.fromEntries(Object.entries(bound).filter(([key]) => !(key in FAILING))) satisfies Bindings;
