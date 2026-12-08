// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { takeCardOff } from '../../tests/src/seed.ts';
import * as A from '../contracts/account.ts';
import * as BL from '../contracts/billing.ts';
import type { Out } from '../contracts/shared.ts';
import { JUNIPER_OWNER, OWNER, accountScope, declineNext } from './money.ts';
import { C, call, done, passTo, refused } from './steps.ts';
import { code, standIn } from './wallet.ts';

export { BL };

export type Billing = Out<typeof BL.BillingGet>;
export type Invoice = Out<typeof BL.InvoicesGet>;

export const DAY = 24 * 60 * 60 * 1000;

export const FREE = 'free';
export const STUDIO = 'studio';
export const AGENCY = 'agency';

export const CARD_4242 = 'fake_pm_visa_4242';
export const CARD_1881 = 'fake_pm_mastercard_1881';
export const CARD_0005 = 'fake_pm_amex_0005';
export const BAD_CARD = 'fake_pm_expired';

export const BILLING_TOOLS = [
  'billing.get', 'billing.plans.list', 'billing.estimate.get', 'billing.active.list', 'billing.subscription.start', 'billing.subscription.cancel',
  'billing.plan.change', 'billing.payment-methods.set', 'billing.details.update', 'billing.invoices.list', 'billing.invoices.get', 'billing.invoices.pay',
] as const;

export async function withoutCard(h: Harness, account: 'Harbor' | 'Juniper'): Promise<void> {
  await takeCardOff(h.pools.migrator, h.world.account(account).id);
}

export function ownerOf(h: Harness, account: 'Harbor' | 'Juniper' = 'Harbor'): Driver {
  return accountScope(h, account === 'Harbor' ? OWNER : JUNIPER_OWNER);
}

export async function billing(h: Harness, expect: Expect, d: Driver = ownerOf(h)): Promise<Billing> {
  return done(expect, d, BL.BillingGet, {}, 'reading billing');
}

export async function planOf(h: Harness, expect: Expect, id: string): Promise<Out<typeof BL.PlansList>['plans'][number]> {
  const { plans } = await done(expect, ownerOf(h), BL.PlansList, {}, 'the Plans on offer');
  const found = plans.find((p) => p.id === id);
  if (!found) throw new Error(`no Plan "${id}" on offer: ${plans.map((p) => p.id).join(', ')}`);
  return found;
}

const at = (instant: string | null, what: string): number => {
  if (instant === null) throw new Error(`${what} is not set`);
  return Date.parse(instant);
};

export async function passPeriod(h: Harness, expect: Expect, d: Driver = ownerOf(h)): Promise<Billing> {
  const b = await billing(h, expect, d);
  const end = b.status === 'trialing' ? at(b.trialEndsAt, 'the trial end') : at(b.currentPeriodEnd, 'the period end');
  await passTo(h, end + 1_000);
  return billing(h, expect, d);
}

export async function intoPeriod(h: Harness, expect: Expect, days: number, d: Driver = ownerOf(h)): Promise<Billing> {
  const b = await billing(h, expect, d);
  await passTo(h, at(b.currentPeriodStart, 'the period start') + days * DAY);
  return billing(h, expect, d);
}

export async function onPlan(h: Harness, expect: Expect, planId: string, account: 'Harbor' | 'Juniper' = 'Harbor'): Promise<Billing> {
  const d = ownerOf(h, account);
  let b = await billing(h, expect, d);
  if (b.openInvoiceId !== null) {
    await done(expect, d, BL.InvoicesPay, { id: b.openInvoiceId }, `${account} pays its open invoice`);
    b = await billing(h, expect, d);
  }
  if (b.status === 'none' || b.status === 'ended') {
    await done(expect, d, BL.SubscriptionStart, { planId, ...(b.card === null ? { paymentMethodToken: CARD_4242 } : {}) }, `${account} starts the ${planId} Plan`);
    b = await billing(h, expect, d);
  }
  if (b.status === 'trialing') b = await passPeriod(h, expect, d);
  if (b.cancelAt !== null) throw new Error(`${account}'s Plan is cancelled; a step that cancels undoes it before handing over`);
  if (b.plan?.id !== planId) {
    await done(expect, d, BL.PlanChange, { planId }, `${account} moves to the ${planId} Plan`);
    b = await billing(h, expect, d);
    if (b.status === 'trialing') b = await passPeriod(h, expect, d);
  }
  expect.equal([b.status, b.suspended, b.plan?.id], ['active', false, planId], `${account} is paid up on the ${planId} Plan`);
  return b;
}

export async function freshPeriod(h: Harness, expect: Expect, planId: string, account: 'Harbor' | 'Juniper' = 'Harbor'): Promise<Billing> {
  await onPlan(h, expect, planId, account);
  await passPeriod(h, expect, ownerOf(h, account));
  return onPlan(h, expect, planId, account);
}

export async function invoices(h: Harness, expect: Expect, d: Driver = ownerOf(h)): Promise<Invoice[]> {
  const out: Invoice[] = [];
  let cursor: string | undefined;
  for (;;) {
    const p = await done(expect, d, BL.InvoicesList, { limit: 200, ...(cursor === undefined ? {} : { cursor }) }, 'listing invoices');
    out.push(...p.invoices);
    if (!p.cursor) return out;
    cursor = p.cursor;
  }
}

export async function invoice(h: Harness, expect: Expect, id: string, d: Driver = ownerOf(h)): Promise<Invoice> {
  return done(expect, d, BL.InvoicesGet, { id }, 'reading the invoice');
}

export function chargesSince(h: Harness, mark: number, account: 'Harbor' | 'Juniper' = 'Harbor'): Harness['fakes']['payments']['sent'] {
  const id = h.world.account(account).id;
  return h.fakes.payments.sent.slice(mark).filter((c) => c.customer === id);
}

export const linesOf = (inv: Invoice, kind: Invoice['lines'][number]['kind']) => inv.lines.filter((l) => l.kind === kind);

export function addsUp(expect: Expect, inv: Invoice, what: string): void {
  const lines = inv.lines.reduce((sum, l) => sum + l.amount.amountMicros, 0);
  expect.equal(inv.subtotal.amountMicros, lines, `${what}: the lines make the subtotal`);
  expect.equal(inv.total.amountMicros, inv.subtotal.amountMicros + inv.tax.amountMicros, `${what}: the total is the subtotal plus tax`);
  expect.ok(inv.total.amountMicros % 10_000 === 0, `${what}: the total is whole cents (${inv.total.amountMicros})`);
}

export function aboutCents(expect: Expect, actual: number, expected: number, what: string): void {
  expect.ok(Math.abs(actual - expected) <= 10_000, `${what}: expected about ${expected / 1e6} USD, got ${actual / 1e6}`);
}

export function declineNextCharge(h: Harness): void {
  declineNext(h, 'Your card was declined: insufficient funds.');
}

export interface Made {
  id: string;
  name: string;
}

export async function makeClients(h: Harness, expect: Expect, n: number, prefix: string): Promise<Made[]> {
  const owner = ownerOf(h);
  const harbor = h.world.account('Harbor');
  const brand = h.world.brand('Harbor Digital');
  const made: Made[] = [];
  for (let i = 0; i < n; i += 10) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(10, n - i) }, (_, k) =>
        done(expect, owner, A.ClientsCreate, { name: `${prefix} ${i + k + 1}`, timeZone: 'America/New_York' }, `creating ${prefix} ${i + k + 1}`),
      ),
    );
    for (const c of batch) {
      made.push({ id: c.id, name: c.name });
      if (!h.world.subAccounts.some((s) => s.id === c.id)) h.world.subAccounts.push({ id: c.id, name: c.name, accountId: harbor.id, brandId: brand.id });
    }
  }
  return made;
}

export async function touch(h: Harness, expect: Expect, subName: string): Promise<void> {
  await done(expect, h.as(OWNER, { subAccount: subName }).driver('rest'), C.ContactCreate, { firstName: `Billing ${randomUUID().slice(0, 8)}` }, `a Contact added in ${subName}`);
}

export async function touchAll(h: Harness, expect: Expect, names: readonly string[]): Promise<void> {
  for (let i = 0; i < names.length; i += 10) await Promise.all(names.slice(i, i + 10).map((name) => touch(h, expect, name)));
}

export async function usage(h: Harness, spends: readonly { subAccountId: string; cents: number }[]): Promise<void> {
  const s = await standIn(h);
  try {
    s.advance(h.clock.now() - s.now().getTime());
    for (const { subAccountId, cents } of spends) {
      await s.w.openSubAccount({ accountId: s.accountId, subAccountId });
      await s.set(code.slice(s.accountId, subAccountId), BigInt(cents + 100) * 10_000n);
      await s.w.charge({
        subAccountId,
        opId: `in-${randomUUID()}`,
        provider: 'twilio',
        providerRef: `SMIN${randomUUID().replace(/-/g, '')}`,
        item: 'sms.in',
        quantity: BigInt(cents),
        direction: 'inbound',
        happenedAt: new Date(h.clock.now()),
      });
    }
  } finally {
    await s.close();
  }
}

export function suspendedRefusal(expect: Expect, outcome: Awaited<ReturnType<typeof call>>, what: string): string {
  return refused(expect, outcome, 'forbidden', what);
}

export async function suspend(h: Harness, expect: Expect): Promise<Invoice> {
  const b = await onPlan(h, expect, AGENCY);
  declineNextCharge(h);
  await passTo(h, at(b.currentPeriodEnd, 'the period end') + 1_000);
  const due = await billing(h, expect);
  if (due.openInvoiceId === null) throw new Error('the declined renewal left no open invoice');
  const failedAt = at(due.pastDueSince, 'past due since');
  for (const days of [1, 3, 5]) {
    declineNextCharge(h);
    await passTo(h, failedAt + days * DAY + 60_000);
  }
  await passTo(h, failedAt + 7 * DAY + 60_000);
  const after = await billing(h, expect);
  expect.equal([after.status, after.suspended], ['past_due', true], 'Harbor is suspended 7 days after the first failure');
  return invoice(h, expect, due.openInvoiceId);
}
