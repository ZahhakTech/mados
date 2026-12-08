// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ProviderRefusal, taxRateAt, type ChargeRequest, type PaymentProvider, type TaxAddress } from '@mados/payment-providers';
import { derivedId, iso, one, rows, type CallReach } from '@mados/record-core';
import { add, format, money, sum, type Money } from '@mados/shared/money';
import { uuidv7, type ToolContext, type ToolError } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import { answeredOpen, askInvoiceCharge, awaitingAnswer, pendingOpen, releaseLapsed, type InvoiceCharge } from './start-charge.ts';
import { billingEmail } from './emails.ts';
import { monthFrom, monthsFromAnchor, periodAtSteps, type IntervalStep } from './periods.ts';
import { intervalMonths, isFree, periodPrice, planAllowing, planForKind, priceFor, type AccountKind, type BillingInterval, type PlanConfig } from './plans.ts';
import type { BillingOut, CardOut, DetailsOut, InvoiceOut, LineOut, PlanOut } from './shapes.ts';

export const DAY = 86_400_000;
export const RETRY_DAYS = [1, 3, 5] as const;
export const SUSPEND_DAYS = 7;
export const PLATFORM_ACCOUNT = 'platform';
export const SUBSCRIPTION_KIND = 'billing-subscription';
export const DETAILS_KIND = 'billing-details';
export const INVOICE_KIND = 'billing-invoice';

export interface Mailer {
  from: string;
  send: (mail: { from: string; to: string[]; subject: string; text: string; html: string; key?: string }) => Promise<unknown>;
}

export interface Deps {
  plans: readonly PlanConfig[] | null;
  provider: PaymentProvider;
  now: () => number;
  migrator: Pool;
  mail: Mailer;
  onError: (source: string, error: unknown) => void;
  ready: Promise<void>;
}

export interface StoredCard {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

export const NO_DETAILS: DetailsOut = { name: null, email: null, address: null, taxId: null };

export interface Row {
  accountId: string;
  accountName: string;
  accountKind: AccountKind;
  operatorTrialDays: number | null;
  closed: boolean;
  suspendedAt: number | null;
  suspendedFor: 'unpaid' | 'ended' | null;
  exists: boolean;
  subscriptionId: string;
  status: 'none' | 'trialing' | 'active' | 'past_due' | 'ended';
  planId: string | null;
  startedAt: number | null;
  trialStartedAt: number | null;
  trialEndsAt: number | null;
  trialUsed: boolean;
  anchor: number | null;
  periodStart: number | null;
  periodEnd: number | null;
  interval: BillingInterval;
  nextInterval: BillingInterval | null;
  intervalSteps: { month: number; interval: BillingInterval }[];
  periodBilledMicros: number | null;
  allowance: number;
  cancelAt: number | null;
  card: StoredCard | null;
  cardRef: string | null;
  cardChangedAt: number | null;
  details: DetailsOut;
  creditMicros: number;
  currency: string;
  pastDueSince: number | null;
  suspendsAt: number | null;
  nextNumber: number;
  invoicePrefix: string | null;
  founding: FoundingHeld | null;
  version: number;
  detailsVersion: number;
  openInvoiceId: string | null;
}

interface RowData {
  account_id: string;
  account_name: string;
  account_kind: string;
  operator_trial_days: number | null;
  closed: boolean;
  suspended_at: Date | null;
  suspended_for: string | null;
  subscription_id: string | null;
  status: Row['status'] | null;
  plan_id: string | null;
  started_at: Date | null;
  trial_started_at: Date | null;
  trial_ends_at: Date | null;
  trial_used: boolean | null;
  anchor: Date | null;
  period_start: Date | null;
  period_end: Date | null;
  billing_interval: string | null;
  next_interval: string | null;
  interval_steps: { month: number; interval: string }[] | null;
  period_billed_micros: string | null;
  allowance: number | null;
  cancel_at: Date | null;
  card: StoredCard | null;
  card_ref: string | null;
  card_changed_at: Date | null;
  details: DetailsOut | null;
  credit_micros: string | null;
  currency: string | null;
  past_due_since: Date | null;
  suspends_at: Date | null;
  next_number: number | null;
  invoice_prefix: string | null;
  founding: { place: number; priceMicros: number } | null;
  version: string | null;
  details_version: string | null;
  open_invoice_id: string | null;
}

const ms = (d: Date | null): number | null => (d === null ? null : d.getTime());
export const at = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

const ROW_SQL = `
  SELECT a.id AS account_id, a.name AS account_name, a.kind::text AS account_kind, a.operator_trial_days, (a.closed_at IS NOT NULL) AS closed, a.suspended_at, a.suspended_for,
         b.subscription_id, b.status, b.plan_id, b.started_at, b.trial_started_at, b.trial_ends_at, b.trial_used, b.anchor,
         b.period_start, b.period_end, b.billing_interval, b.next_interval, b.interval_steps, b.period_billed_micros::text AS period_billed_micros, b.allowance, b.cancel_at, b.card, b.card_ref, b.card_changed_at, b.details, b.credit_micros::text AS credit_micros,
         b.currency, b.past_due_since, b.suspends_at, b.next_number, b.invoice_prefix, b.version::text AS version, b.details_version::text AS details_version,
         (SELECT jsonb_build_object('place', f.place, 'priceMicros', f.price_micros) FROM billing.founding_places f
           WHERE f.account_id = a.id AND f.plan_id = b.plan_id AND f.left_at IS NULL) AS founding,
         (SELECT i.id FROM billing.invoices i WHERE i.account_id = a.id AND i.status = 'open' ORDER BY i.issued_at, i.id LIMIT 1) AS open_invoice_id
    FROM public.accounts a LEFT JOIN billing.accounts b ON b.account_id = a.id
   WHERE a.id = $1`;

function toRow(r: RowData): Row {
  return {
    accountId: r.account_id,
    accountName: r.account_name,
    accountKind: r.account_kind === 'single-business' ? 'single-business' : 'agency',
    operatorTrialDays: r.operator_trial_days,
    closed: r.closed,
    suspendedAt: ms(r.suspended_at),
    suspendedFor: r.suspended_for === 'unpaid' || r.suspended_for === 'ended' ? r.suspended_for : null,
    exists: r.subscription_id !== null,
    subscriptionId: r.subscription_id ?? derivedId('billing-subscription', r.account_id),
    status: r.status ?? 'none',
    planId: r.plan_id,
    startedAt: ms(r.started_at),
    trialStartedAt: ms(r.trial_started_at),
    trialEndsAt: ms(r.trial_ends_at),
    trialUsed: r.trial_used ?? false,
    anchor: ms(r.anchor),
    periodStart: ms(r.period_start),
    periodEnd: ms(r.period_end),
    interval: r.billing_interval === 'year' ? 'year' : 'month',
    nextInterval: r.next_interval === 'year' || r.next_interval === 'month' ? r.next_interval : null,
    intervalSteps: (r.interval_steps ?? []).map((s) => ({ month: Number(s.month), interval: s.interval === 'year' ? 'year' : 'month' })),
    periodBilledMicros: r.period_billed_micros === null ? null : Number(r.period_billed_micros),
    allowance: r.allowance ?? 0,
    cancelAt: ms(r.cancel_at),
    card: r.card,
    cardRef: r.card_ref,
    cardChangedAt: ms(r.card_changed_at),
    details: r.details ?? NO_DETAILS,
    creditMicros: Number(r.credit_micros ?? 0),
    currency: r.currency ?? 'USD',
    pastDueSince: ms(r.past_due_since),
    suspendsAt: ms(r.suspends_at),
    nextNumber: r.next_number ?? 1,
    invoicePrefix: r.invoice_prefix,
    founding: r.founding === null ? null : { place: Number(r.founding.place), priceMicros: Number(r.founding.priceMicros) },
    version: Number(r.version ?? 1),
    detailsVersion: Number(r.details_version ?? 1),
    openInvoiceId: r.open_invoice_id,
  };
}

export async function readRow(db: ClientBase, accountId: string): Promise<Row> {
  const found = await one<RowData>(db, ROW_SQL, [accountId]);
  if (!found) throw new Error(`no Account ${accountId}`);
  return toRow(found);
}

export async function lockRow(db: ClientBase, accountId: string, now: number): Promise<Row> {
  await db.query(
    `INSERT INTO billing.accounts (account_id, subscription_id, created_at) VALUES ($1, $2, $3) ON CONFLICT (account_id) DO NOTHING`,
    [accountId, derivedId('billing-subscription', accountId), new Date(now)],
  );
  await db.query('SELECT 1 FROM billing.accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
  return readRow(db, accountId);
}

export async function saveRow(db: ClientBase, row: Row, by: 'tool' | 'job' = 'tool'): Promise<void> {
  const stored = await one<{ suspended_at: Date | null; suspended_for: string | null }>(db, 'SELECT suspended_at, suspended_for FROM public.accounts WHERE id = $1', [row.accountId]);
  if (row.suspendedFor === null) {
    if (stored?.suspended_for != null) await db.query('SELECT billing.lift_suspension($1)', [row.accountId]);
  } else if (stored?.suspended_for !== row.suspendedFor || stored.suspended_at?.getTime() !== row.suspendedAt) {
    await db.query('UPDATE public.accounts SET suspended_at = $2, suspended_for = $3 WHERE id = $1', [row.accountId, d(row.suspendedAt), row.suspendedFor]);
  }
  if (by === 'job') {
    await db.query(
      `UPDATE billing.accounts SET status = $2, plan_id = $3, started_at = $4, trial_started_at = $5, trial_ends_at = $6, trial_used = $7,
              anchor = $8, period_start = $9, period_end = $10, allowance = $11, credit_micros = $12, currency = $13, past_due_since = $14, suspends_at = $15,
              next_number = $16, billing_interval = $17, next_interval = $18, interval_steps = $19::jsonb, period_billed_micros = $20
        WHERE account_id = $1`,
      [
        row.accountId, row.status, row.planId, d(row.startedAt), d(row.trialStartedAt), d(row.trialEndsAt), row.trialUsed,
        d(row.anchor), d(row.periodStart), d(row.periodEnd), row.allowance, row.creditMicros, row.currency, d(row.pastDueSince), d(row.suspendsAt), row.nextNumber,
        row.interval, row.nextInterval, JSON.stringify(row.intervalSteps), row.periodBilledMicros,
      ],
    );
  }
  await db.query(
    `UPDATE billing.accounts SET cancel_at = $2, card = $3, card_ref = $4, card_changed_at = $5, details = $6, version = $7, details_version = $8
      WHERE account_id = $1`,
    [
      row.accountId, d(row.cancelAt), row.card === null ? null : JSON.stringify(row.card), row.cardRef, d(row.cardChangedAt),
      JSON.stringify(row.details), row.version, row.detailsVersion,
    ],
  );
}

const d = (t: number | null): Date | null => (t === null ? null : new Date(t));

export function planOf(deps: Deps, id: string | null): PlanConfig | undefined {
  return id === null ? undefined : deps.plans?.find((p) => p.id === id);
}

export function planOut(plan: PlanConfig, foundingMicros: number | null = null, trialDays: number = plan.trialDays): PlanOut {
  return {
    id: plan.id,
    name: plan.name,
    price: money(plan.priceMicros, plan.currency),
    launchPrice: foundingMicros !== null && foundingMicros < plan.priceMicros ? money(foundingMicros, plan.currency) : null,
    includedSubAccounts: plan.includedSubAccounts,
    subAccountLimit: plan.subAccountLimit,
    extraMinimum: plan.extraMinimumMicros === null ? null : money(plan.extraMinimumMicros, plan.currency),
    trialDays,
    limits: { ...plan.limits },
    branding: plan.branding,
    rebilling: plan.rebilling,
    ownCarrier: plan.ownCarrier,
    annualMonths: plan.annualMonths,
  };
}

export const trialDaysOf = (plan: PlanConfig, row: Pick<Row, 'operatorTrialDays'>): number => (isFree(plan) ? 0 : (row.operatorTrialDays ?? plan.trialDays));

export interface FoundingHeld {
  place: number;
  priceMicros: number;
}

export const planPriceOf = (plan: PlanConfig, row: Row): number => priceFor(plan, row.planId === plan.id ? (row.founding?.priceMicros ?? null) : null);

const stepsOf = (row: Row): IntervalStep[] => row.intervalSteps.map((s) => ({ month: s.month, months: intervalMonths(s.interval) }));

export const nextIntervalOf = (row: Row): BillingInterval => row.nextInterval ?? row.interval;

export function intervalFrom(row: Row, t: number): BillingInterval {
  if (row.status === 'trialing') return row.interval;
  if (row.anchor === null || row.periodEnd === null || t >= row.periodEnd) return nextIntervalOf(row);
  let found: BillingInterval = 'month';
  for (const s of [...row.intervalSteps].sort((a, b) => a.month - b.month)) if (monthFrom(row.anchor, s.month) <= t) found = s.interval;
  return found;
}

export const periodPriceOf = (plan: PlanConfig, row: Row, interval: BillingInterval): number => periodPrice(plan, planPriceOf(plan, row), interval);

export const foundingOf = (row: Row): number | null => row.founding?.priceMicros ?? null;

export const OFF_BILLING: BillingOut = {
  enabled: false,
  status: 'none',
  suspended: false,
  subscriptionId: null,
  plan: null,
  trialEndsAt: null,
  trialUsed: false,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAt: null,
  card: null,
  details: NO_DETAILS,
  credit: money(0, 'USD'),
  openInvoiceId: null,
  pastDueSince: null,
  suspendsAt: null,
  suspendedAt: null,
  suggestedPlanId: null,
  interval: 'month',
  nextInterval: null,
};

export function cardOut(card: StoredCard | null): CardOut | null {
  return card === null ? null : { brand: card.brand, last4: card.last4, expMonth: card.expMonth, expYear: card.expYear };
}

export function billingOut(deps: Deps, row: Row): BillingOut {
  if (deps.plans === null) return OFF_BILLING;
  const plan = planOf(deps, row.planId);
  const trialing = row.status === 'trialing';
  return {
    enabled: true,
    status: row.status,
    suspended: row.suspendedFor !== null,
    subscriptionId: row.exists ? row.subscriptionId : null,
    plan: plan ? planOut(plan, foundingOf(row), trialDaysOf(plan, row)) : null,
    trialEndsAt: trialing ? at(row.trialEndsAt) : null,
    trialUsed: row.trialUsed,
    currentPeriodStart: at(trialing ? row.trialStartedAt : row.periodStart),
    currentPeriodEnd: at(trialing ? row.trialEndsAt : row.periodEnd),
    cancelAt: at(row.cancelAt),
    card: cardOut(row.card),
    details: row.details,
    credit: money(row.creditMicros, row.currency),
    openInvoiceId: row.openInvoiceId,
    pastDueSince: at(row.pastDueSince),
    suspendsAt: row.status === 'past_due' ? at(row.suspendsAt) : null,
    suspendedAt: row.suspendedFor === null ? null : at(row.suspendedAt),
    suggestedPlanId: planForKind(row.operatorTrialDays === null ? deps.plans : deps.plans.filter((p) => !isFree(p)), row.accountKind)?.id ?? null,
    interval: row.interval,
    nextInterval: row.nextInterval,
  };
}

export function subscriptionSnapshot(deps: Deps, row: Row): Record<string, unknown> {
  const b = billingOut(deps, row);
  return {
    status: b.status,
    planId: row.planId,
    interval: b.interval,
    nextInterval: b.nextInterval,
    trialEndsAt: b.trialEndsAt,
    currentPeriodEnd: b.currentPeriodEnd,
    cancelAt: b.cancelAt,
    card: b.card,
    credit: b.credit,
    openInvoiceId: b.openInvoiceId,
    suspended: b.suspended,
  };
}

export const onPlan = (row: Row): boolean => row.status === 'trialing' || row.status === 'active' || row.status === 'past_due';

export interface Period {
  start: number;
  end: number;
  trial: boolean;
}

export function currentPeriod(row: Row): Period | null {
  if (row.status === 'trialing' && row.trialStartedAt !== null && row.trialEndsAt !== null) return { start: row.trialStartedAt, end: row.trialEndsAt, trial: true };
  if (onPlan(row) && row.periodStart !== null && row.periodEnd !== null) return { start: row.periodStart, end: row.periodEnd, trial: false };
  return null;
}

export function periodHolding(row: Row, t: number): Period | 'before' | 'after' {
  const current = currentPeriod(row);
  if (current && t >= current.end) return 'after';
  if (current && t >= current.start) return current;
  if (row.trialStartedAt !== null && row.trialEndsAt !== null && t >= row.trialStartedAt && t < row.trialEndsAt) return { start: row.trialStartedAt, end: row.trialEndsAt, trial: true };
  if (row.anchor !== null && t >= row.anchor) {
    const p = periodAtSteps(row.anchor, t, stepsOf(row));
    if (row.periodEnd !== null && p.start >= row.periodEnd) return 'after';
    return { ...p, trial: false };
  }
  return 'before';
}

export function periodComing(row: Row, t: number): Period | null {
  if (row.closed || row.cancelAt !== null || row.planId === null) return null;
  const anchor = row.status === 'trialing' ? row.trialEndsAt : onPlan(row) ? row.anchor : null;
  if (anchor === null || t < anchor) return null;
  if (row.status === 'trialing') return { ...periodAtSteps(anchor, t, row.interval === 'year' ? [{ month: 0, months: 12 }] : []), trial: false };
  const switched = row.nextInterval !== null && row.periodEnd !== null ? [{ month: monthsFromAnchor(anchor, row.periodEnd), months: intervalMonths(row.nextInterval) }] : [];
  return { ...periodAtSteps(anchor, t, [...stepsOf(row), ...switched]), trial: false };
}

export { monthFrom };

export interface InvoiceRow {
  account_id: string;
  id: string;
  number: string;
  kind: 'renewal' | 'start' | 'proration' | 'last' | 'resale';
  status: 'open' | 'paid' | 'void';
  period_start: Date;
  period_end: Date;
  issued_at: Date;
  lines: LineOut[];
  currency: string;
  subtotal_micros: string;
  tax_micros: string;
  total_micros: string;
  billed_to: DetailsOut;
  attempts: { at: string; outcome: 'paid' | 'declined'; reason: string | null; manual?: boolean }[];
  first_failed_at: Date | null;
  next_attempt_at: Date | null;
  paid_at: Date | null;
  payment_id: string | null;
  paid_with: { brand: string; last4: string } | null;
  receipt_id: string | null;
}

export function invoiceOut(r: InvoiceRow): InvoiceOut {
  const m = (v: string) => money(Number(v), r.currency);
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    periodStart: r.period_start.toISOString(),
    periodEnd: r.period_end.toISOString(),
    issuedAt: r.issued_at.toISOString(),
    lines: r.lines,
    subtotal: m(r.subtotal_micros),
    tax: m(r.tax_micros),
    total: m(r.total_micros),
    billedTo: r.billed_to,
    attempts: r.attempts.map((a) => ({ at: a.at, outcome: a.outcome, reason: a.reason })),
    nextAttemptAt: iso(r.next_attempt_at),
    paidAt: iso(r.paid_at),
    paymentId: r.payment_id,
    paidWith: r.paid_with,
    receiptId: r.receipt_id,
  };
}

export function invoiceSeen(invoice: InvoiceOut, reach: CallReach): InvoiceOut {
  if (reach.whole) return invoice;
  const lines = invoice.lines.map((l): LineOut => {
    if (l.subAccountId === null || reach.has(l.subAccountId)) return l;
    return { ...l, subAccountId: null, usage: null, ...(l.kind === 'extra' ? { description: 'Extra active Sub-account outside your reach' } : {}) };
  });
  return { ...invoice, lines };
}

export async function findInvoice(db: ClientBase, accountId: string, id: string, lock = false): Promise<InvoiceRow | undefined> {
  return one<InvoiceRow>(db, `SELECT * FROM billing.invoices WHERE account_id = $1 AND id = $2${lock ? ' FOR UPDATE' : ''}`, [accountId, id]);
}

function taxAddress(details: DetailsOut): TaxAddress | null {
  const a = details.address;
  return a ? { country: a.country, region: a.region, postalCode: a.postalCode } : null;
}

export async function taxOn(deps: Deps, row: Row, subtotal: Money): Promise<Money> {
  if (subtotal.amountMicros <= 0 || !deps.provider.tax) return money(0, subtotal.currency);
  const tax = await deps.provider.tax({ amountMicros: subtotal.amountMicros, currency: subtotal.currency, address: taxAddress(row.details) });
  return money(tax.amountMicros, subtotal.currency);
}

export async function issueInvoice(
  deps: Deps,
  db: ClientBase,
  row: Row,
  spec: { kind: InvoiceRow['kind']; periodKey: string | null; periodStart: number; periodEnd: number; lines: LineOut[]; at: number; planId?: string | null },
): Promise<{ invoice: InvoiceRow; issued: boolean }> {
  if (spec.periodKey !== null) {
    const existing = await one<InvoiceRow>(db, 'SELECT * FROM billing.invoices WHERE account_id = $1 AND period_key = $2', [row.accountId, spec.periodKey]);
    if (existing) return { invoice: existing, issued: false };
  }
  const subtotal = sum(row.currency, spec.lines.map((l) => l.amount));
  const tax = await taxOn(deps, row, subtotal);
  const total = add(subtotal, tax);
  const id = spec.periodKey === null ? uuidv7() : derivedId('billing-invoice', row.accountId, spec.periodKey);
  if (row.invoicePrefix === null) throw new Error('billing: an invoice is issued only on a locked billing row');
  const number = `${row.invoicePrefix}-${String(row.nextNumber).padStart(4, '0')}`;
  row.nextNumber += 1;
  const invoice = await one<InvoiceRow>(
    db,
    `INSERT INTO billing.invoices (account_id, id, number, kind, period_key, period_start, period_end, issued_at, lines, currency,
                                   subtotal_micros, tax_micros, total_micros, billed_to, plan_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
    [
      row.accountId, id, number, spec.kind, spec.periodKey, new Date(spec.periodStart), new Date(spec.periodEnd), new Date(spec.at),
      JSON.stringify(spec.lines), row.currency, subtotal.amountMicros, tax.amountMicros, total.amountMicros, JSON.stringify(row.details), spec.planId ?? row.planId,
    ],
  );
  if (!invoice) throw new Error('the invoice was not written');
  await mailInvoice(deps, db, row, invoice);
  return { invoice, issued: true };
}

export async function mailInvoice(deps: Deps, db: ClientBase, row: Row, invoice: InvoiceRow): Promise<void> {
  await mailTo(db, row, await billingRecipients(db, row), `Invoice ${invoice.number} from ${productLabel(deps)}`, invoiceText(invoice));
}

export async function keepTaxRate(deps: Deps, row: Row): Promise<void> {
  const rate = await taxRateAt(deps.provider, { currency: row.currency, address: taxAddress(row.details) });
  await deps.migrator.query(
    `INSERT INTO billing.tax_rates (account_id, address, rate_bps) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (account_id, address) DO UPDATE SET rate_bps = EXCLUDED.rate_bps, answered_at = now()`,
    [row.accountId, JSON.stringify(row.details.address ?? null), rate],
  );
}

export const CHECK_NEEDED = 'authentication_required';
export const CHECK_NEEDED_WORDS = 'Your bank asks you to confirm payments on this card. Add the card again in billing to confirm it with your bank, then try again.';

async function recordTax(deps: Deps, paid: InvoiceRow): Promise<void> {
  const address = taxAddress(paid.billed_to);
  if (!deps.provider.recordTax || address === null || Number(paid.tax_micros) <= 0) return;
  try {
    await deps.provider.recordTax({ amountMicros: Number(paid.subtotal_micros), currency: paid.currency, address, reference: `billing-invoice:${paid.id}`, paymentId: paid.payment_id });
  } catch (error) {
    deps.onError('billing: recording an invoice\'s tax at the provider', error);
  }
}

export async function reverseTaxOfRefund(deps: Deps, accountId: string, refund: { paymentId: string; refundId: string; amountMicros: number; currency: string }): Promise<boolean> {
  const { rows: found } = await deps.migrator.query<{ invoice_id: string }>('SELECT invoice_id::text FROM billing.payments WHERE payment_id = $1 AND account_id = $2', [refund.paymentId, accountId]);
  if (found.length === 0 || !deps.provider.reverseTax) return false;
  try {
    await deps.provider.reverseTax(refund);
  } catch (error) {
    if (!(error instanceof ProviderRefusal)) throw error;
    deps.onError("billing: reversing a refunded invoice's tax at the provider", error);
  }
  return true;
}

export type ChargeOutcome = { paid: true; invoice: InvoiceRow } | { paid: false; invoice: InvoiceRow; reason: string };

export async function chargeInvoice(deps: Deps, db: ClientBase, row: Row, invoice: InvoiceRow, attemptAt: number, idempotencyKey: string, scheduled = true, costs?: ToolContext['costs'], given?: InvoiceCharge): Promise<ChargeOutcome> {
  const total = Number(invoice.total_micros);
  const confirmation = total > 0 ? (await deps.migrator.query<{ payment_id: string; paid_with: InvoiceRow['paid_with'] }>(
    'SELECT payment_id, paid_with FROM billing.payments WHERE account_id = $1 AND invoice_id = $2 AND amount_micros = $3 AND currency = $4 ORDER BY confirmed_at, payment_id LIMIT 1',
    [row.accountId, invoice.id, total, invoice.currency],
  )).rows[0] : undefined;
  let paymentId = confirmation?.payment_id ?? null;
  let paidWith = confirmation?.paid_with ?? null;
  if (total > 0 && !confirmation) {
    const attempt = await releaseLapsed(
      deps,
      row.accountId,
      PLATFORM_ACCOUNT,
      given ?? { kind: 'open', quote: JSON.stringify({ id: invoice.id, number: invoice.number }), pending: await pendingOpen(deps, row.accountId, invoice.id) },
    );
    const savedToken = attempt.pending?.card_ref ?? row.cardRef;
    if (savedToken === null) return declined(db, row, invoice, attemptAt, 'There is no card on file to charge. Add one in billing.', scheduled);
    const description = `Invoice ${attempt.pending?.number ?? invoice.number}`;
    await costs?.({ amountMicros: total, currency: invoice.currency, description });
    const request: ChargeRequest = {
      providerAccountId: PLATFORM_ACCOUNT,
      amountMicros: total,
      currency: invoice.currency,
      method: 'card',
      savedToken,
      customer: row.accountId,
      description,
      subAccountId: null,
      idempotencyKey: attempt.pending?.charge_key ?? idempotencyKey,
    };
    const answer = await askInvoiceCharge(deps, row, attempt, request);
    if (answer.outcome === 'declined') return declined(db, row, invoice, attemptAt, answer.refusal.message, scheduled);
    if (answer.outcome === 'unknown') throw chargeUnknown(answer.error);
    if (answer.value.status === 'action_required') return declined(db, row, invoice, attemptAt, CHECK_NEEDED_WORDS, scheduled);
    paymentId = answer.value.id;
    const card = attempt.pending ? attempt.pending.card : row.card;
    paidWith = card && { brand: card.brand, last4: card.last4 };
    await deps.migrator.query(
      `INSERT INTO billing.payments (payment_id, account_id, invoice_id, amount_micros, currency, confirmed_at, paid_with) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (payment_id) DO NOTHING`,
      [paymentId, row.accountId, invoice.id, total, invoice.currency, new Date(attemptAt), paidWith],
    );
    if (attempt.kind === 'open') await answeredOpen(deps, row.accountId, request.idempotencyKey);
  }
  const paid = await finishPayment(db, row, invoice, paymentId, paidWith);
  await recordTax(deps, paid);
  return { paid: true, invoice: paid };
}

async function finishPayment(db: ClientBase, row: Row, invoice: InvoiceRow, paymentId: string | null, paidWith: InvoiceRow['paid_with']): Promise<InvoiceRow> {
  const paid = await one<InvoiceRow>(
    db,
    'SELECT * FROM billing.invoice_paid($1, $2, $3, $4, $5)',
    [row.accountId, invoice.id, paymentId, paidWith, paymentId ? uuidv7() : null],
  );
  if (!paid) throw new Error('the paid invoice was not written');
  if (paymentId) await mailTo(db, row, await billingRecipients(db, row), `Receipt for invoice ${paid.number}`, receiptText(paid));
  return paid;
}

export function chargeUnknown(cause: unknown): ToolError {
  return awaitingAnswer({
    code: 'operation_in_progress',
    message: `The payment provider has not answered yet${cause instanceof Error ? ` (${cause.message})` : ''}. Trying again asks about the same payment, never a second one.`,
    retryAfterSeconds: 60,
  });
}

async function declined(db: ClientBase, row: Row, invoice: InvoiceRow, attemptAt: number, reason: string, scheduled: boolean): Promise<ChargeOutcome> {
  const updated = await recordDecline(db, row.accountId, invoice.id, attemptAt, reason, scheduled);
  return { paid: false, invoice: updated, reason };
}

export async function recordDecline(db: ClientBase, accountId: string, invoiceId: string, attemptAt: number, reason: string, scheduled = true): Promise<InvoiceRow> {
  const current = await findInvoice(db, accountId, invoiceId, true);
  if (!current) throw new Error('no such invoice');
  const firstFailed = current.first_failed_at?.getTime() ?? (scheduled ? attemptAt : null);
  const failures = current.attempts.filter((a) => a.outcome === 'declined' && a.manual !== true).length + 1;
  const retry = RETRY_DAYS[failures - 1];
  const next = !scheduled ? current.next_attempt_at : retry === undefined || firstFailed === null ? null : new Date(firstFailed + retry * DAY);
  const updated = await one<InvoiceRow>(
    db,
    `UPDATE billing.invoices SET first_failed_at = $3, next_attempt_at = $4,
            attempts = attempts || jsonb_build_array(jsonb_build_object('at', $5::text, 'outcome', 'declined', 'reason', $6::text, 'manual', $7::boolean))
      WHERE account_id = $1 AND id = $2 RETURNING *`,
    [accountId, invoiceId, firstFailed === null ? null : new Date(firstFailed), next, new Date(attemptAt).toISOString(), reason, !scheduled],
  );
  if (!updated) throw new Error('the declined attempt was not written');
  if (scheduled) await db.query('UPDATE billing.accounts SET version = version WHERE account_id = $1', [accountId]);
  return updated;
}

export async function chargeOpen(deps: Deps, db: ClientBase, row: Row, at: number, key: string, context: ToolContext): Promise<{ last: InvoiceRow | null; declined: string | null }> {
  const open = await rows<InvoiceRow>(db, "SELECT * FROM billing.invoices WHERE account_id = $1 AND status = 'open' ORDER BY issued_at, id FOR UPDATE", [row.accountId]);
  const owed = open.reduce((n, invoice) => n + Math.max(0, Number(invoice.total_micros)), 0);
  const first = open[0];
  if (first !== undefined && owed > 0) await context.costs({ amountMicros: owed, currency: first.currency, description: 'The open invoices' });
  let last: InvoiceRow | null = null;
  for (const invoice of open) {
    const outcome = await chargeInvoice(deps, db, row, invoice, at, `${key}:${invoice.id}`, false);
    last = outcome.invoice;
    if (!outcome.paid) return { last, declined: outcome.reason };
    if (outcome.invoice.payment_id) {
      const paid = outcome.invoice;
      context.keep(async (kept) => {
        const current = await lockRow(kept, row.accountId, at);
        const stillOpen = await findInvoice(kept, row.accountId, paid.id, true);
        if (stillOpen?.status !== 'open') return;
        await finishPayment(kept, current, stillOpen, paid.payment_id, paid.paid_with);
        await kept.query('SELECT billing.settle_up($1)', [row.accountId]);
      });
    }
  }
  if (last !== null) await db.query('SELECT billing.settle_up($1)', [row.accountId]);
  return { last, declined: null };
}

export async function settled(db: ClientBase, row: Row, paidAt: number): Promise<void> {
  const open = await one<{ id: string }>(db, "SELECT id FROM billing.invoices WHERE account_id = $1 AND status = 'open' ORDER BY issued_at, id LIMIT 1", [row.accountId]);
  row.openInvoiceId = open?.id ?? null;
  if (open) return;
  if (row.status === 'past_due') row.status = 'active';
  row.pastDueSince = null;
  row.suspendsAt = null;
  if (row.suspendedFor === 'unpaid') {
    row.suspendedFor = null;
    row.suspendedAt = null;
    if (onPlan(row) && row.periodEnd !== null && row.periodEnd <= paidAt) anchorOnReturn(row, paidAt);
  }
}

function anchorOnReturn(row: Row, paidAt: number): void {
  const interval = nextIntervalOf(row);
  row.anchor = paidAt;
  row.interval = interval;
  row.nextInterval = null;
  row.intervalSteps = interval === 'year' ? [{ month: 0, interval: 'year' }] : [];
}

export async function pastDue(deps: Deps, db: ClientBase, row: Row, invoice: InvoiceRow, reason: string): Promise<void> {
  const firstFailed = invoice.first_failed_at?.getTime() ?? deps.now();
  if (row.status === 'active') row.status = 'past_due';
  if (row.pastDueSince === null) {
    row.pastDueSince = firstFailed;
    row.suspendsAt = firstFailed + SUSPEND_DAYS * DAY;
    const staff = await rows<{ email: string }>(
      db,
      `SELECT u.email FROM public.users u JOIN public.account_user_roles r ON r.account_id = u.account_id AND r.user_id = u.id
        WHERE u.account_id = $1 AND u.deactivated_at IS NULL AND r.built_in IN ('owner', 'admin') ORDER BY u.email`,
      [row.accountId],
    );
    await mailTo(
      db,
      row,
      staff.map((s) => s.email),
      `Payment failed for ${row.accountName}: update your card`,
      `We could not take the payment of ${format(Number(invoice.total_micros), invoice.currency)} for invoice ${invoice.number}: ${reason}\n\n` +
        `${row.accountName} keeps working while we try the card again 1, 3 and 5 days from now. If it is still unpaid on ${new Date(row.suspendsAt).toISOString().slice(0, 10)}, ` +
        'the Account is suspended until it is paid. Add a new card or pay the invoice in billing to settle it now.',
    );
  }
}

const productLabel = (deps: Deps): string => deps.mail.from.replace(/\s*<.*$/, '').trim() || 'us';

async function billingRecipients(db: ClientBase, row: Row): Promise<string[]> {
  if (row.details.email) return [row.details.email];
  const owners = await rows<{ email: string }>(
    db,
    `SELECT u.email FROM public.users u JOIN public.account_user_roles r ON r.account_id = u.account_id AND r.user_id = u.id
      WHERE u.account_id = $1 AND u.deactivated_at IS NULL AND r.built_in = 'owner' ORDER BY u.email`,
    [row.accountId],
  );
  return owners.map((o) => o.email);
}

async function mailTo(db: ClientBase, row: Row, recipients: readonly string[], subject: string, body: string): Promise<void> {
  if (recipients.length === 0) return;
  await db.query('INSERT INTO billing.mail (account_id, id, recipients, subject, body, created_at) VALUES ($1, $2, $3, $4, $5, now())', [row.accountId, uuidv7(), recipients, subject, body]);
}

function linesText(invoice: InvoiceRow): string {
  const m = (v: number) => format(v, invoice.currency);
  const lines = invoice.lines.map((l) => `  ${l.description}: ${m(l.amount.amountMicros)}`);
  return [...lines, `  Subtotal: ${m(Number(invoice.subtotal_micros))}`, `  Tax: ${m(Number(invoice.tax_micros))}`, `  Total: ${m(Number(invoice.total_micros))}`].join('\n');
}

function addressed(invoice: InvoiceRow): string {
  const b = invoice.billed_to;
  const a = b.address;
  return [b.name, a ? [...a.lines, [a.city, a.region, a.postalCode].filter(Boolean).join(' '), a.country].join(', ') : null, b.taxId ? `Tax id ${b.taxId}` : null].filter(Boolean).join('\n');
}

function invoiceText(invoice: InvoiceRow): string {
  return `Invoice ${invoice.number}, issued ${invoice.issued_at.toISOString().slice(0, 10)}, for ${invoice.period_start.toISOString().slice(0, 10)} to ${invoice.period_end.toISOString().slice(0, 10)}.\n${addressed(invoice)}\n\n${linesText(invoice)}`;
}

function receiptText(invoice: InvoiceRow): string {
  const card = invoice.paid_with ? ` with the ${invoice.paid_with.brand} card ending ${invoice.paid_with.last4}` : '';
  return `Receipt ${invoice.receipt_id ?? ''} for invoice ${invoice.number}: ${format(Number(invoice.total_micros), invoice.currency)} paid${card} on ${invoice.paid_at?.toISOString().slice(0, 10) ?? ''}.\n\n${linesText(invoice)}`;
}

export const MAIL_TRIES = 8;

export const mailRetryMs = (attempts: number): number => Math.min(30_000 * 2 ** Math.max(attempts - 1, 0), 6 * 3_600_000);

export const MAIL_CLAIM_MS = 10 * 60_000;

export const MAIL_LEFT_MS = 60 * 60_000;

const MAIL_LEFT_WITHIN_MS = 7 * 24 * 3_600_000;

const UNRESOLVED = 'unresolved: the billing job stopped between taking this send and the email provider\'s answer, so it may or may not have gone';

interface Mail {
  account_id: string;
  id: string;
  recipients: string[];
  subject: string;
  body: string;
}

export async function flushMail(deps: Deps): Promise<void> {
  const send = deps.mail.send;
  const job = uuidv7();
  const at = new Date(deps.now());
  const lease = () => new Date(deps.now() + MAIL_CLAIM_MS);
  const { rows: fresh } = await deps.migrator.query<Mail>(
    `WITH taken AS (
       UPDATE billing.mail SET sent_at = $1
        WHERE (account_id, id) IN (
          SELECT m.account_id, m.id FROM billing.mail m
           WHERE m.sent_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM billing.mail_sends s WHERE s.account_id = m.account_id AND s.mail_id = m.id AND s.state = 'waiting' AND s.retry_at > $1)
           ORDER BY m.created_at LIMIT 200 FOR UPDATE OF m SKIP LOCKED)
        RETURNING account_id, id, recipients, subject, body, created_at),
     held AS (
       INSERT INTO billing.mail_claims (account_id, mail_id, holder, until, due) SELECT account_id, id, $2, $3, NULL FROM taken
       ON CONFLICT (account_id, mail_id) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until, due = NULL)
     SELECT account_id, id, recipients, subject, body FROM taken ORDER BY created_at`,
    [at, job, lease()],
  );
  const { rows: again } = await deps.migrator.query<Mail>(
    `WITH taken AS (
       UPDATE billing.mail_claims c SET holder = $2, until = $3, due = NULL
        WHERE (c.account_id, c.mail_id) IN (
          SELECT account_id, mail_id FROM billing.mail_claims
           WHERE until <= $1 OR (until IS NULL AND due <= $1)
           ORDER BY coalesce(until, due) LIMIT 200 FOR UPDATE SKIP LOCKED)
        RETURNING c.account_id, c.mail_id)
     SELECT m.account_id, m.id, m.recipients, m.subject, m.body FROM billing.mail m JOIN taken t ON t.account_id = m.account_id AND t.mail_id = m.id ORDER BY m.created_at`,
    [at, job, lease()],
  );
  const { rows: left } = await deps.migrator.query<Mail>(
    `WITH taken AS (
       INSERT INTO billing.mail_claims (account_id, mail_id, holder, until, due)
       SELECT m.account_id, m.id, $2, $3, NULL FROM billing.mail m
        WHERE m.sent_at <= $1 AND m.sent_at > $4
          AND NOT EXISTS (SELECT 1 FROM billing.mail_claims c WHERE c.account_id = m.account_id AND c.mail_id = m.id)
          AND EXISTS (
            SELECT 1 FROM unnest(m.recipients) r(recipient)
             WHERE NOT EXISTS (
               SELECT 1 FROM billing.mail_sends s
                WHERE s.account_id = m.account_id AND s.mail_id = m.id AND s.recipient = r.recipient AND s.state IN ('sent', 'failed', 'unresolved')))
        ORDER BY m.sent_at LIMIT 200
       ON CONFLICT (account_id, mail_id) DO NOTHING
       RETURNING account_id, mail_id)
     SELECT m.account_id, m.id, m.recipients, m.subject, m.body FROM billing.mail m JOIN taken t ON t.account_id = m.account_id AND t.mail_id = m.id ORDER BY m.created_at`,
    [new Date(at.getTime() - MAIL_LEFT_MS), job, lease(), new Date(at.getTime() - MAIL_LEFT_WITHIN_MS)],
  );
  for (const mail of [...fresh, ...again, ...left]) await sendMail(deps, send, job, lease, mail);
}

async function sendMail(deps: Deps, send: Mailer['send'], job: string, lease: () => Date, mail: Mail): Promise<void> {
  const q = (sql: string, values: unknown[]) => deps.migrator.query(sql, values);
  const held = await q('UPDATE billing.mail_claims SET until = $4 WHERE account_id = $1 AND mail_id = $2 AND holder = $3', [mail.account_id, mail.id, job, lease()]);
  if (held.rowCount !== 1) return;
  const stopped = await q(`UPDATE billing.mail_sends SET state = 'unresolved', error = $3 WHERE account_id = $1 AND mail_id = $2 AND state = 'sending' RETURNING recipient`, [mail.account_id, mail.id, UNRESOLVED]);
  for (let n = 0; n < (stopped.rowCount ?? 0); n++) {
    deps.onError(
      'billing.mail',
      new Error(`The billing email "${mail.subject}" (${mail.id}) to one of Account ${mail.account_id}'s recipients may not have gone: the billing job stopped while sending it. It is not sent again; check with the email provider and send it by hand if it did not arrive.`),
    );
  }
  const { html, text } = billingEmail({ name: productLabel(deps).replace(/\s+billing$/i, '') }, { subject: mail.subject, body: mail.body });
  for (const to of new Set(mail.recipients)) {
    const now = new Date(deps.now());
    const { rows } = await deps.migrator.query<{ held: boolean; attempts: number | null }>(
      `WITH holds AS (UPDATE billing.mail_claims SET until = $6 WHERE account_id = $1 AND mail_id = $2 AND holder = $5 RETURNING 1),
            taken AS (
              INSERT INTO billing.mail_sends (account_id, mail_id, recipient, state, attempts, at)
              SELECT $1, $2, $3, 'sending', 1, $4 WHERE EXISTS (SELECT 1 FROM holds)
              ON CONFLICT (account_id, mail_id, recipient) DO UPDATE SET state = 'sending', attempts = billing.mail_sends.attempts + 1, retry_at = NULL, at = EXCLUDED.at
                WHERE billing.mail_sends.state = 'waiting' AND billing.mail_sends.retry_at <= EXCLUDED.at
              RETURNING attempts)
       SELECT EXISTS (SELECT 1 FROM holds) AS held, (SELECT attempts FROM taken) AS attempts`,
      [mail.account_id, mail.id, to, now, job, lease()],
    );
    if (rows[0]?.held !== true) return;
    const attempts = rows[0].attempts;
    if (attempts === null) continue;
    let failure: string | null = null;
    let answer: unknown = null;
    try {
      answer = await send({ from: deps.mail.from, to: [to], subject: mail.subject, text, html, key: `billing-mail:${mail.id}` });
    } catch (error) {
      failure = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    }
    if (failure === null) {
      const listed = answer !== null && typeof answer === 'object' ? (answer as { unconfirmed?: unknown }).unconfirmed : undefined;
      const unconfirmed = Array.isArray(listed) && listed.includes(to) ? 'unconfirmed: the email provider gave no answer, so it may not have arrived' : null;
      await q(`UPDATE billing.mail_sends SET state = 'sent', error = $4 WHERE account_id = $1 AND mail_id = $2 AND recipient = $3`, [mail.account_id, mail.id, to, unconfirmed]);
    } else if (attempts >= MAIL_TRIES) {
      await q(`UPDATE billing.mail_sends SET state = 'failed', error = $4 WHERE account_id = $1 AND mail_id = $2 AND recipient = $3`, [mail.account_id, mail.id, to, failure]);
      deps.onError('billing.mail', new Error(`Gave up on the billing email "${mail.subject}" (${mail.id}) to one of Account ${mail.account_id}'s recipients after ${attempts} tries: ${failure}`));
    } else {
      const retryAt = new Date(deps.now() + mailRetryMs(attempts));
      await q(
        `WITH waiting AS (
           UPDATE billing.mail_sends SET state = 'waiting', retry_at = $4, error = $5 WHERE account_id = $1 AND mail_id = $2 AND recipient = $3 RETURNING account_id, mail_id)
         UPDATE billing.mail_claims c SET due = least(c.due, $4) FROM waiting w WHERE c.account_id = w.account_id AND c.mail_id = w.mail_id`,
        [mail.account_id, mail.id, to, retryAt, failure],
      );
    }
  }
  await q(
    `UPDATE billing.mail_claims c
        SET holder = NULL, until = NULL,
            due = least(c.due, (SELECT min(s.retry_at) FROM billing.mail_sends s WHERE s.account_id = c.account_id AND s.mail_id = c.mail_id AND s.state = 'waiting'))
      WHERE c.account_id = $1 AND c.mail_id = $2 AND c.holder = $3
        AND NOT EXISTS (
          SELECT 1 FROM unnest($4::text[]) r(recipient)
           WHERE NOT EXISTS (
             SELECT 1 FROM billing.mail_sends s
              WHERE s.account_id = c.account_id AND s.mail_id = c.mail_id AND s.recipient = r.recipient AND s.state IN ('sent', 'failed', 'unresolved', 'waiting')))`,
    [mail.account_id, mail.id, job, mail.recipients],
  );
}

export async function openSubAccounts(db: ClientBase): Promise<number> {
  const found = await one<{ open: number }>(db, 'SELECT open FROM tenancy.sub_account_counts()');
  return found?.open ?? 0;
}

export function overLimit(deps: Deps, plan: PlanConfig, count: number, adding: boolean): string | null {
  const limit = plan.subAccountLimit;
  if (limit === null || count <= limit) return null;
  const more = planAllowing(deps.plans ?? [], count);
  const next = more && more.id !== plan.id ? more : undefined;
  const allows = (p: PlanConfig) => (p.subAccountLimit === null ? 'any number of Sub-accounts' : `up to ${p.subAccountLimit} Sub-account${p.subAccountLimit === 1 ? '' : 's'}`);
  const holds = `The ${plan.name} Plan allows ${limit} Sub-account${limit === 1 ? '' : 's'} open and not paused`;
  if (adding) {
    return `${holds}, and there ${count - 1 === 1 ? 'is' : 'are'} ${count - 1} already. ${next ? `Upgrade to the ${next.name} Plan, which allows ${allows(next)}, to add more.` : 'Pause or delete one first to add another.'}`;
  }
  const over = count - limit;
  return `${holds}, and there are ${count}: pause or delete ${over} Sub-account${over === 1 ? '' : 's'} first.${next ? ` The ${next.name} Plan allows ${allows(next)}.` : ''}`;
}
