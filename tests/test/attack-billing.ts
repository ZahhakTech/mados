// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { boot, takeCardOff, type Harness, type Outcome } from '../src/index.ts';

export const OWNER = 'Owner of Harbor';
export const ADMIN = 'Admin of Harbor';
export const JUNIPER = 'Owner of Juniper';
export const ACME_ADMIN = 'Acme Admin';
export const ACME_USER = 'Acme User';
export const DAY = 86_400_000;

export const AGENCY = 'agency';
export const STUDIO = 'studio';
export const FREE = 'free';
export const CARD_4242 = 'fake_pm_visa_4242';
export const CARD_1881 = 'fake_pm_mastercard_1881';
export const NOTHING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

type Account = 'Harbor' | 'Juniper';
const OWNERS: Record<Account, string> = { Harbor: OWNER, Juniper: JUNIPER };

export async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await boot({ engine: true });
  try {
    await fn(h);
  } finally {
    await h.close();
  }
}

export function call(h: Harness, who: string, subAccount: string | null, tool: string, input: unknown): Promise<Outcome> {
  return h.as(who, { subAccount }).driver('rest').call(tool, input);
}

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

export async function asApp(h: Harness, who: string, subAccount: string | null, sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; count: number } | { error: string }> {
  const tenant = await h.tenant(who, subAccount);
  try {
    const result = await h.db.withTenantClient(tenant, (c) => c.query<Record<string, unknown>>(sql, params));
    return { rows: result.rows, count: result.rowCount ?? 0 };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function lastEntryOf(h: Harness, account: Account, action: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE account_id = $1 AND action = $2 ORDER BY at DESC, id DESC LIMIT 1', [
    h.world.account(account).id,
    action,
  ]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry in ${account}`);
  return id;
}

export async function passTo(h: Harness, when: number): Promise<void> {
  const ms = when - h.clock.now();
  if (ms > 0) await h.clock.advance(ms);
}

export interface Billing {
  status: string;
  suspended: boolean;
  plan: { id: string } | null;
  card: { last4: string } | null;
  credit: { amountMicros: number };
  trialEndsAt: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
  openInvoiceId: string | null;
  pastDueSince: string | null;
}

export interface Invoice {
  id: string;
  number: string;
  status: string;
  total: { amountMicros: number };
}

export async function billing(h: Harness, account: Account = 'Harbor'): Promise<Billing> {
  return ok<Billing>(await call(h, OWNERS[account], null, 'billing.get', {}), `reading ${account}'s billing`);
}

export async function invoices(h: Harness, account: Account = 'Harbor'): Promise<Invoice[]> {
  return ok<{ invoices: Invoice[] }>(await call(h, OWNERS[account], null, 'billing.invoices.list', { limit: 200 }), `listing ${account}'s invoices`).invoices;
}

export function chargesSince(h: Harness, mark: number, account: Account = 'Harbor'): Harness['fakes']['payments']['sent'] {
  const id = h.world.account(account).id;
  return h.fakes.payments.sent.slice(mark).filter((c) => c.customer === id);
}

export async function passPeriod(h: Harness, account: Account = 'Harbor'): Promise<Billing> {
  const b = await billing(h, account);
  const end = b.status === 'trialing' ? b.trialEndsAt : b.currentPeriodEnd;
  if (end === null) throw new Error(`${account} has no period to pass`);
  await passTo(h, Date.parse(end) + 1_000);
  return billing(h, account);
}

export async function onPlan(h: Harness, planId: string, account: Account = 'Harbor'): Promise<Billing> {
  const owner = OWNERS[account];
  let b = await billing(h, account);
  if (b.status === 'none' || b.status === 'ended') {
    ok(await call(h, owner, null, 'billing.subscription.start', { planId, ...(b.card === null ? { paymentMethodToken: CARD_4242 } : {}) }), `${account} starts the ${planId} Plan`);
    b = await billing(h, account);
  }
  if (b.status === 'trialing') b = await passPeriod(h, account);
  if (b.plan?.id !== planId) {
    ok(await call(h, owner, null, 'billing.plan.change', { planId }), `${account} moves to the ${planId} Plan`);
    b = await billing(h, account);
  }
  if (b.status !== 'active' || b.suspended) throw new Error(`${account} is not paid up on ${planId}: ${JSON.stringify(b)}`);
  return b;
}

export function declineNext(h: Harness): void {
  h.fakes.payments.failNext({ code: 'card_declined', message: 'Your card was declined: insufficient funds.' });
}

export async function suspend(h: Harness): Promise<string> {
  const b = await onPlan(h, AGENCY);
  declineNext(h);
  await passTo(h, Date.parse(b.currentPeriodEnd ?? '') + 1_000);
  const due = await billing(h);
  const pastDue = due.pastDueSince;
  if (due.openInvoiceId === null || pastDue === null) throw new Error('the declined renewal left no open invoice');
  for (const days of [1, 3, 5]) {
    declineNext(h);
    await passTo(h, Date.parse(pastDue) + days * DAY + 60_000);
  }
  await passTo(h, Date.parse(pastDue) + 7 * DAY + 60_000);
  const after = await billing(h);
  if (!after.suspended) throw new Error(`Harbor is not suspended: ${JSON.stringify(after)}`);
  return due.openInvoiceId;
}

export async function withoutCard(h: Harness, account: Account = 'Harbor'): Promise<void> {
  await takeCardOff(h.pools.migrator, h.world.account(account).id);
}

export async function touch(h: Harness, subAccount: string): Promise<void> {
  ok(await call(h, OWNER, subAccount, 'contacts.create', { firstName: `Billing ${h.clock.now()}` }), `a Contact added in ${subAccount}`);
}
