// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { declineNext, usd } from '../_support/money.ts';
import { P, paymentAccount, providerEvent, savedCard } from '../_support/payments.ts';
import {
  ADMIN,
  CAST_TOOLS,
  RUN_TOOLS,
  ada,
  bob,
  branchOf,
  done,
  enrol,
  key,
  live,
  manual,
  mentions,
  refused,
  rest,
  run,
  settle,
  stepLog,
  type Step,
} from '../_support/workflows.ts';
import { ASSISTANT_TOOLS, assistantLive, ends, undoWorkflowEntry, waitsForApproval } from './helpers-actions-b.ts';
import { lostRight } from './helpers-actions-a.ts';

const CARD = ['payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive', 'payments.cards.save', 'payments.transactions.list'] as const;
const BASE = [...RUN_TOOLS, ...CAST_TOOLS, ...CARD] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.charge.ac1': [...BASE],
  'workflows.action.charge.ac2': [...BASE, 'needs-attention.list'],
  'workflows.action.charge.ac3': [...BASE],
  'workflows.action.charge.ac4': [...BASE],
  'workflows.action.charge.ac5': [...BASE],
  'workflows.action.charge.ac6': [...BASE],
  'workflows.action.charge.ac7': [...BASE, ...ASSISTANT_TOOLS],
  'workflows.action.charge.ac8': [...BASE, 'activity-log.undo'],
};


const charge = (units: number): Step => ({ id: key('charge'), kind: 'charge', amount: usd(units), description: 'Workflow charge', branches: ends(['paid', 'failed', 'unknown']) });

async function adaWithCard(h: Harness, expect: Expect) {
  await paymentAccount(h, expect);
  const a = await ada(h, expect);
  await savedCard(h, expect, a.id);
  return a;
}

async function paymentsOf(h: Harness, expect: Expect, contactId: string) {
  return (await done(expect, rest(h, ADMIN), P.TransactionList, { contactId, kind: 'payment', limit: 50 }, 'listing her payments')).transactions;
}

const reasonOf = (expect: Expect, e: Parameters<typeof stepLog>[1], stepId: string) => (stepLog(expect, e, stepId, 'the charge step').reason ?? '').toLowerCase();

export default {
  'workflows.action.charge.ac1': async ({ h, expect }) => {
    const step = charge(50);
    const wf = await live(h, expect, 'Charge 50', manual([step]));
    const a = await adaWithCard(h, expect);
    const mark = h.fakes.payments.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    const charges = h.fakes.payments.sent.slice(mark);
    expect.equal(charges.map((c) => c.amountMicros), [usd(50).amountMicros], 'fake-pay records one charge of 50');
    expect.equal(branchOf(expect, e, step.id, 'the charge step'), 'paid', "Ada takes the 'paid' branch");
    expect.ok((await paymentsOf(h, expect, a.id)).some((t) => t.amount.amountMicros === usd(50).amountMicros), 'the payment of 50 shows on Ada');
  },

  'workflows.action.charge.ac2': async ({ h, expect }) => {
    const step = charge(50);
    const a = await adaWithCard(h, expect);
    const mark = h.fakes.payments.sent.length;
    await lostRight(h, expect, { name: 'Charge 50', definition: manual([step]), recordId: a.id, module: 'payments', action: 'edit', stepId: step.id }, async () => {
      expect.equal(h.fakes.payments.sent.length, mark, 'nothing is charged');
    });
  },

  'workflows.action.charge.ac3': async ({ h, expect }) => {
    const step = charge(50);
    const wf = await live(h, expect, 'Charge 50', manual([step]));
    const a = await adaWithCard(h, expect);
    declineNext(h);
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the charge step'), 'failed', "Ada takes the 'failed' branch");
    expect.ok(reasonOf(expect, e, step.id).includes('declined'), 'with the decline reason');
  },

  'workflows.action.charge.ac4': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const step = charge(50);
    const wf = await live(h, expect, 'Charge 50', manual([step]));
    const b = await bob(h, expect);
    const mark = h.fakes.payments.sent.length;
    const e = await run(h, expect, wf.id, b.id);
    expect.equal(branchOf(expect, e, step.id, 'the charge step'), 'failed', "Bob takes the 'failed' branch");
    expect.ok(reasonOf(expect, e, step.id).includes('no saved payment method'), "with the reason 'no saved payment method'");
    expect.equal(h.fakes.payments.sent.length, mark, 'nothing is charged');
  },

  'workflows.action.charge.ac5': async ({ h, expect }) => {
    const step = charge(50);
    const wf = await live(h, expect, 'Charge 50', manual([step]));
    const a = await adaWithCard(h, expect);
    const account = await paymentAccount(h, expect);
    const fakePay = h.fakes.payments as unknown as { behaveNext?: (behaviour: 'timeout-after-accept') => void };
    if (!fakePay.behaveNext) throw new Error('the harness\'s fake payments provider has no "behaveNext(\'timeout-after-accept\')" yet: it must take the next charge and then time out');
    fakePay.behaveNext('timeout-after-accept');
    const mark = h.fakes.payments.sent.length;
    const started = await enrol(h, expect, wf.id, a.id);
    const waiting = await settle(h, expect, started.id, (x) => x.status !== 'active' || x.waitingOn?.kind === 'provider', 'the charge to wait for the provider');
    expect.equal([waiting.status, waiting.waitingOn?.kind], ['active', 'provider'], 'Ada waits for the provider, on no branch yet');
    const taken = h.fakes.payments.sent.slice(mark);
    expect.equal(taken.length, 1, 'the provider took one charge');
    const c = taken[0];
    await providerEvent(h, expect, account.id, { type: 'payment.succeeded', data: { paymentId: c?.id, amountMicros: c?.amountMicros, currency: c?.currency } });
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'the charge to settle');
    expect.equal(branchOf(expect, e, step.id, 'the charge step'), 'paid', "Ada takes the 'paid' branch after the confirmation");
    expect.equal(h.fakes.payments.sent.length - mark, 1, 'Ada is charged once');
  },

  'workflows.action.charge.ac6': async ({ h, expect }) => {
    const step = charge(50);
    const wf = await live(h, expect, 'Charge 50', manual([step]));
    const a = await adaWithCard(h, expect);
    h.fakes.payments.behaveNext('crash-after-accept');
    const mark = h.fakes.payments.sent.length;
    const started = await enrol(h, expect, wf.id, a.id);
    let e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'the charge step to be retried and go on').catch(() => null);
    if (e === null) {
      await h.clock.advance(10 * 60_000);
      e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'the charge step to be retried and go on');
    }
    expect.equal(h.fakes.payments.sent.slice(mark).length, 1, 'fake-pay has one charge for Ada');
    expect.equal(branchOf(expect, e, step.id, 'the charge step'), 'paid', "she takes the 'paid' branch");
  },

  'workflows.action.charge.ac7': async ({ h, expect }) => {
    const a = await adaWithCard(h, expect);
    const { workflow } = await assistantLive(h, expect, 'Upsell', manual([charge(500)]), { spendingLeftMicros: usd(100).amountMicros });
    const mark = h.fakes.payments.sent.length;
    const started = await enrol(h, expect, workflow.id, a.id);
    const e = await settle(h, expect, started.id, waitsForApproval, 'the charge to wait for a person');
    expect.equal(e.waitingOn?.kind, 'approval', 'the charge waits in the Approvals list');
    expect.equal(h.fakes.payments.sent.length, mark, 'nothing is charged until a person approves');
  },

  'workflows.action.charge.ac8': async ({ h, expect }) => {
    const step = charge(50);
    const wf = await live(h, expect, 'Charge 50', manual([step]));
    const a = await adaWithCard(h, expect);
    await run(h, expect, wf.id, a.id);
    const ids = [a.id, ...(await paymentsOf(h, expect, a.id)).map((p) => p.id)];
    const message = refused(expect, await undoWorkflowEntry(h, expect, ids, wf.id, 'undoing the charge'), 'invalid_input', 'undoing the charge', 'entryId');
    mentions(expect, message, ['refund'], 'the entry offers a refund instead');
  },
} satisfies Bindings;
