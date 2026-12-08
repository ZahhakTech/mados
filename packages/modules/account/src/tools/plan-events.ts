// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { DueEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, dbOf, json, kept, one } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { subscribersPlan, logSubscription, subState, subscriptionsById, writeSubscription, type SubscriptionRow, type SubscriptionState } from '../plan-store.ts';
import { reportUnconfirmedSeatPayment } from '../seat-renewal.ts';
import { Id, accountTool } from '../shapes.ts';
import { CANCEL_GRACE_MS, PERIOD_END_DUE, PERIOD_END_TOOL, SEATS_PLAN_TOOL, TRIAL_GRACE_MS, completeSignup, couponAfterPaidPeriod, expiredCouponAttention, heldPlan, keepPeriodEnds, lockedSignup, providerReferences, providerTerms, signupApprovalAttention } from './plans.ts';
import { restartHistory } from '../subscription-restart.ts';
import { SUBSCRIPTION_CHANGE, changeAtProvider } from '../subscription-pages.ts';
import { PRODUCTS, RESALE_KIND, brandPaymentAccount, subscriptionChanged } from './reselling.ts';
import { DAY_MS, loadClient, logClient, stateOf, writeClient } from '../store.ts';

export const PLAN_EVENTS_TOOL = 'client-plans.provider-events.apply';
const PAYMENT_KIND = 'plan-payment';

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

function savedCard(data: Record<string, unknown>): string | null {
  const method = data['savedMethod'];
  if (method === null || typeof method !== 'object' || Array.isArray(method)) return null;
  const { token, brand, last4, expMonth, expYear } = method as Record<string, unknown>;
  return JSON.stringify({ token, brand, last4, expMonth, expYear });
}

type LedgerKind = 'paid' | 'failed' | 'refunded' | 'dispute-opened' | 'dispute-won' | 'dispute-lost';

function ledgerKind(type: string): LedgerKind | null {
  if (type === 'payment.succeeded') return 'paid';
  if (type === 'payment.failed') return 'failed';
  if (type === 'refund.succeeded') return 'refunded';
  if (type === 'dispute.created') return 'dispute-opened';
  if (type === 'dispute.won') return 'dispute-won';
  if (type === 'dispute.lost') return 'dispute-lost';
  return null;
}

async function paidThrough(db: ClientBase, subscriptionId: string, paymentId: string | null, input: EventInput): Promise<boolean> {
  if (paymentId === null) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM plan_payments WHERE account_id = tenancy.account_id() AND subscription_kind = 'plan' AND subscription_id = $1
      AND kind = 'paid' AND provider_payment_id = $2 AND payment_account_id::text = $3 AND provider = $4 LIMIT 1`,
    [subscriptionId, paymentId, input.paymentAccountId, input.provider],
  );
  return rows.length > 0;
}

const aboutPayment = (type: string): boolean => type === 'refund.succeeded' || type.startsWith('dispute.');

async function subscriptionIdOf(db: ClientBase, input: EventInput): Promise<{ id: string; kindOf: 'plan' | 'resale' } | null> {
  const { data, type } = input;
  const named = str(data['subscriptionId']);
  if (named !== null) return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(named) ? { id: named, kindOf: 'plan' } : null;
  const payment = str(data['paymentId']);
  if (!aboutPayment(type) || payment === null) return null;
  const { rows } = await db.query<{ subscription_id: string; subscription_kind: 'plan' | 'resale' }>(
    `SELECT DISTINCT subscription_id, subscription_kind FROM plan_payments
      WHERE account_id = tenancy.account_id() AND payment_account_id::text = $1 AND provider = $2
        AND provider_payment_id = $3 AND kind = 'paid' LIMIT 2`,
    [input.paymentAccountId, input.provider, payment],
  );
  const paid = rows.length === 1 ? rows[0] : null;
  return paid ? { id: paid.subscription_id, kindOf: paid.subscription_kind } : null;
}

async function lockedSubscription(db: ClientBase, id: string): Promise<SubscriptionRow | null> {
  const found = await one<{ sub_account_id: string }>(db, 'SELECT sub_account_id FROM plan_subscriptions WHERE account_id = tenancy.account_id() AND id = $1', [id]);
  if (!found) return null;
  await loadClient(db, found.sub_account_id, { lock: true, trash: true });
  return (await subscriptionsById(db, [id]))[0] ?? null;
}

async function nextPeriodEnd(db: ClientBase, sub: SubscriptionRow, now: number, data: Record<string, unknown>): Promise<string> {
  const said = str(data['periodEnd']);
  if (said !== null && Number.isFinite(Date.parse(said))) return new Date(Date.parse(said)).toISOString();
  const plan = await one<{ interval: 'month' | 'year' }>(db, 'SELECT interval FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1', [sub.clientPlanId]);
  const from = Math.max(now, sub.currentPeriodEnd === null ? 0 : Date.parse(sub.currentPeriodEnd));
  const end = new Date(from);
  if (plan?.interval === 'year') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setTime(end.getTime() + 30 * DAY_MS);
  return end.toISOString();
}

async function moveTo(context: ToolContext, db: ClientBase, sub: SubscriptionRow, next: SubscriptionState): Promise<void> {
  const before = subState(sub);
  if (JSON.stringify(before) === JSON.stringify(subState(next))) return;
  const version = await writeSubscription(db, sub.id, next);
  logSubscription(context, sub.id, { state: before, version: sub.version }, { state: next, version });
}

async function specialPriceAtProvider(context: ToolContext, db: ClientBase, sub: SubscriptionState & { id: string }, providerSubscriptionId: string | null, clientName: string): Promise<void> {
  const plan = await subscribersPlan(db, sub.clientPlanId);
  try {
    const refs = await providerReferences(db, sub);
    await changeAtProvider(context, sub.paymentAccountId, { ...refs, providerSubscriptionId: refs.providerSubscriptionId ?? providerSubscriptionId }, { ...(await providerTerms(db, plan, sub)), from: 'renewal' }, { held: heldPlan(sub, clientName) });
  } catch (error) {
    context.activity.event({
      type: 'client-plans.provider-not-changed',
      schemaVersion: 1,
      subAccountId: null,
      data: {
        subscriptionId: sub.id,
        attention: {
          key: `client-plans:provider-price:${sub.id}`,
          kind: 'client-plans',
          title: `${clientName}'s special price did not reach the payment provider, which still charges the plan's price`,
          detail: `${error instanceof Error ? error.message : 'The payment provider did not answer.'} Set the special price again to send it.`,
          about: { kind: 'plan-subscription', id: sub.id },
          right: { module: 'client-plans', action: 'edit' },
        },
      },
    });
  }
}

async function endSubscription(context: ToolContext, db: ClientBase, sub: SubscriptionRow, client: Awaited<ReturnType<typeof loadClient>>): Promise<void> {
  await moveTo(context, db, sub, { ...subState(sub), status: 'ended', cancelAt: sub.cancelAt ?? new Date(context.now()).toISOString() });
  if (client.pausedAt === null && client.deletedAt === null) {
    const paused = { ...stateOf(client), pausedAt: new Date(context.now()).toISOString() };
    const v = await writeClient(db, client.id, paused);
    logClient(context, client.id, { state: stateOf(client), version: client.version }, { state: paused, version: v });
  }
}

const trialUnpaidKey = (subscriptionId: string): string => `client-plans:trial-unpaid:${subscriptionId}`;

type EventInput = { provider: string; paymentAccountId: string; eventId: string; type: string; data: Record<string, unknown> };

type Applied = { applied: boolean; refund?: { reason: string } };

const giveBack = (context: ToolContext, reason: string, applied = false): Applied => (applied ? { applied, refund: { reason } } : kept(context, { applied, refund: { reason } }));

async function recordPayment(context: ToolContext, db: ClientBase, sub: { id: string; subAccountId: string; currency: string }, input: EventInput, kind: LedgerKind, kindOf: 'plan' | 'resale' = 'plan'): Promise<boolean> {
  const amount = int(input.data['amountMicros']);
  const currency = str(input.data['currency']) ?? sub.currency;
  const recorded = await one<{ id: string | null }>(db, 'SELECT account_record_subscription_money($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id', [
    kindOf,
    sub.id,
    input.provider,
    input.eventId,
    kind,
    str(input.data['paymentId']),
    str(input.data['refundId']),
    amount,
    currency,
  ]);
  const id = recorded?.id ?? null;
  if (id === null) return false;
  context.activity.change({
    recordKind: PAYMENT_KIND,
    recordId: id,
    subAccountId: sub.subAccountId,
    before: null,
    after: json({ subscriptionId: sub.id, ...(kindOf === 'resale' ? { resold: true } : {}), kind, amount: { amountMicros: amount, currency }, providerPaymentId: str(input.data['paymentId']) }),
    versionBefore: null,
    versionAfter: 1,
  });
  return true;
}

async function keepProviderId(db: ClientBase, kind: 'plan' | 'resale', id: string, input: EventInput): Promise<void> {
  const providerId = str(input.data['providerSubscriptionId']);
  if (providerId !== null) await db.query('SELECT account_keep_provider_subscription($1, $2, $3, $4)', [kind, id, input.provider, providerId]);
}

async function signupEvent(context: ToolContext, db: ClientBase, input: EventInput, checkoutId: string): Promise<Applied> {
  const signup = await lockedSignup(db, 'checkout_id', checkoutId);
  if (!signup || signup.payment_account_id !== input.paymentAccountId || input.type !== 'payment.succeeded') return kept(context, { applied: false });
  const plan = await one<{ name: string; approve_signups: boolean; snapshot_id: string | null; price: { currency: string } }>(
    db,
    'SELECT name, approve_signups, snapshot_id, price FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1',
    [signup.client_plan_id],
  );
  const paid = await one<{ outcome: 'paid' | 'already-paid' | 'capacity-refused' | 'return-payment' }>(db, 'SELECT account_accept_signup_payment($1, $2, $3, $4, $5, $6, $7::jsonb) AS outcome', [
    signup.id,
    input.provider,
    input.eventId,
    str(input.data['paymentId']),
    int(input.data['amountMicros']),
    str(input.data['currency']) ?? plan?.price.currency ?? 'USD',
    savedCard(input.data),
  ]);
  if (paid?.outcome === 'capacity-refused' || paid?.outcome === 'return-payment') {
    const fresh = paid.outcome === 'capacity-refused';
    if (fresh) context.activity.event({ type: 'client-plans.signup.capacity-refused', schemaVersion: 1, subAccountId: null, data: { signupId: signup.id, clientPlanId: signup.client_plan_id, checkoutId } });
    return giveBack(context, 'The agency could not open a business for this payment.', fresh);
  }
  if (!plan || paid?.outcome !== 'paid') return kept(context, { applied: false });
  const base = { signupId: signup.id, clientPlanId: signup.client_plan_id };
  if (plan.approve_signups) {
    context.activity.event({ type: 'client-plans.signup.paid', schemaVersion: 1, subAccountId: null, data: { ...base, approvalNeeded: true, attention: signupApprovalAttention(signup, plan.name) } });
    return { applied: true };
  }
  const made = plan.snapshot_id === null ? await completeSignup(context, { ...signup, paid_at: new Date(context.now()) }, { setUp: false }) : null;
  if (made !== null) await keepProviderId(db, 'plan', made.subscriptionId, input);
  context.activity.event({ type: 'client-plans.signup.paid', schemaVersion: 1, subAccountId: null, data: { ...base, approvalNeeded: false, subAccountId: made?.client.id ?? null, setUp: true } });
  return { applied: true };
}

async function heldSubscription(db: ClientBase, data: Record<string, unknown>): Promise<string | null> {
  const providerId = str(data['providerSubscriptionId']);
  const checkoutId = str(data['checkoutId']);
  if (providerId === null && checkoutId === null) return null;
  const found = await one<{ id: string }>(
    db,
    `SELECT id FROM plan_subscriptions WHERE account_id = tenancy.account_id() AND (provider_subscription_id = $1 OR signup_checkout_id = $2)
      ORDER BY provider_subscription_id = $1 DESC NULLS LAST, created_at DESC LIMIT 1`,
    [providerId, checkoutId],
  );
  return found?.id ?? null;
}

async function resaleEvent(context: ToolContext, db: ClientBase, input: EventInput, by: 'checkout_id' | 'id' | 'provider_subscription_id', value: string): Promise<Applied | null> {
  if (by === 'id' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return null;
  const found = await one<{ sub_account_id: string }>(db, `SELECT sub_account_id FROM resale_subscriptions WHERE account_id = tenancy.account_id() AND ${by} = $1`, [value]);
  if (!found) return null;
  const client = await loadClient(db, found.sub_account_id, { lock: true, trash: true });
  const row = await one<{ id: string; product_key: string; status: string; price: unknown; next_price: unknown; cancel_at: Date | null; payment_account_id: string | null; version: string }>(
    db,
    `SELECT id, product_key, status, price, next_price, cancel_at, payment_account_id, version::text AS version FROM resale_subscriptions
      WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND ${by} = $2 FOR UPDATE`,
    [client.id, value],
  );
  if (!row) return null;
  if (input.type === 'payment.succeeded' && row.status === 'ended') return giveBack(context, `${row.product_key} had ended before this payment.`);
  const takenBy = row.payment_account_id ?? (await brandPaymentAccount(context, client.brandId));
  if (takenBy !== input.paymentAccountId) return kept(context, { applied: false });
  await keepProviderId(db, 'resale', row.id, input);
  const money = ledgerKind(input.type);
  const price = row.price as { currency?: unknown } | null;
  const currency = typeof price?.currency === 'string' ? price.currency : 'USD';
  const recorded = money === null ? false : await recordPayment(context, db, { id: row.id, subAccountId: client.id, currency }, input, money, 'resale');
  if (money !== null && !recorded) return kept(context, { applied: false });
  if (money !== null && aboutPayment(input.type)) return { applied: true };
  const canceled = input.type === 'subscription.updated' && str(input.data['status']) === 'canceled';
  const attention = `reselling:subscription:${row.id}`;
  const charged = input.type === 'payment.succeeded' && row.status !== 'ended' ? await chargeOurPrice(context, db, input, client, row.product_key, row.id, currency) : false;
  let next: { status: string; price: unknown; next_price: unknown; cancel_at: Date | null } | null = null;
  if (input.type === 'payment.succeeded' && row.status !== 'ended') {
    const renewal = row.status === 'active' || row.status === 'past-due';
    next = { ...row, status: row.status === 'cancelling' ? 'cancelling' : 'active', ...(renewal && row.next_price !== null ? { price: row.next_price, next_price: null } : {}) };
    if (row.status === 'past-due') context.activity.event({ type: 'reselling.payment-recovered', schemaVersion: 1, subAccountId: client.id, data: { subscriptionId: row.id, attentionResolved: attention } });
  } else if (input.type === 'payment.failed' && row.status === 'active') {
    next = { ...row, status: 'past-due' };
    context.activity.event({
      type: 'reselling.payment-failed',
      schemaVersion: 1,
      subAccountId: client.id,
      data: {
        subscriptionId: row.id,
        attention: {
          key: attention,
          kind: 'reselling',
          title: `The payment for ${row.product_key} failed; the provider retries it`,
          detail: 'Update the card on file meanwhile, or the product switches off when the retries run out.',
          about: { kind: RESALE_KIND, id: row.id },
          right: { module: 'reselling', action: 'manage-settings' },
        },
      },
    });
  } else if (canceled && row.status !== 'ended') {
    next = { ...row, status: 'ended', cancel_at: row.cancel_at ?? new Date(context.now()) };
  }
  if (next === null || JSON.stringify([next.status, next.price, next.next_price]) === JSON.stringify([row.status, row.price, row.next_price])) {
    return charged || recorded ? { applied: true } : kept(context, { applied: false });
  }
  const written = await one<{ version: string }>(
    db,
    `UPDATE resale_subscriptions SET status = $3, price = $4, next_price = $5, cancel_at = $6, version = version + 1
      WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 RETURNING version::text AS version`,
    [client.id, row.id, next.status, JSON.stringify(next.price), next.next_price === null ? null : JSON.stringify(next.next_price), next.cancel_at],
  );
  context.activity.change({
    recordKind: RESALE_KIND,
    recordId: row.id,
    subAccountId: client.id,
    before: json({ status: row.status, price: row.price, nextPrice: row.next_price }),
    after: json({ status: next.status, price: next.price, nextPrice: next.next_price }),
    versionBefore: Number(row.version),
    versionAfter: Number(written?.version ?? row.version),
  });
  if (next.status !== row.status) subscriptionChanged(context, { id: row.id, productKey: row.product_key, status: next.status, subAccountId: client.id });
  return { applied: true };
}

async function chargeOurPrice(context: ToolContext, db: ClientBase, input: EventInput, client: { id: string; brandId: string }, productKey: string, subscriptionId: string, currency: string): Promise<boolean> {
  const product = PRODUCTS.find((p) => p.key === productKey);
  if (!product) return false;
  const priced = await one<{ interval: 'month' | 'year' }>(db, 'SELECT interval FROM resale_prices WHERE account_id = tenancy.account_id() AND product_key = $1 AND brand_id = $2', [productKey, client.brandId]);
  const paymentId = str(input.data['paymentId']);
  const chargeReference = paymentId === null || /^ *$/.test(paymentId) ? input.eventId : 'receipt-' + createHash('sha256').update(JSON.stringify([
    context.tenant.accountId, input.paymentAccountId, subscriptionId, paymentId, int(input.data['amountMicros']), str(input.data['currency']) ?? currency,
  ])).digest('hex');
  const result = await context.tools.call('billing.resale.charge', {
    provider: input.provider,
    eventId: chargeReference,
    subAccountId: client.id,
    product: product.title,
    price: product.ourPrice,
    interval: priced?.interval ?? 'month',
  });
  if (!result.ok) {
    if (result.error.code === 'unknown_tool') return false;
    throw new ToolError(result.error);
  }
  return (result.data as { invoice: unknown }).invoice !== null;
}

export function planEventTools(): AnyTool[] {
  const apply = accountTool({
    name: PLAN_EVENTS_TOOL,
    title: "Apply a payment provider's event to a Client plan subscription",
    description:
      "For the payment provider's signed events only, handed on by payments.events.receive: a Client plan subscription's payment makes it active for its next period, a failed one past due while the provider retries, a refund is recorded against the payment it returns, and a subscription the provider cancelled ends and pauses its Sub-account. A paid sign-up's checkout makes its Sub-account (or waits for approval), and a resold product's subscription goes on, past due or off the same way. Each event applies once.",
    input: z.object({ provider: z.string().min(1), paymentAccountId: z.string().min(1), eventId: z.string().min(1), type: z.string().min(1), data: z.record(z.string(), z.unknown()) }),
    output: z.object({ applied: z.boolean(), refund: z.object({ reason: z.string() }).optional() }),
    tables: ['plan_subscriptions', 'plan_payments', 'client_settings', 'plan_signups', 'resale_subscriptions'],
    actionClass: 'irreversible',
    undo: { none: "What the payment provider reported happened at the provider; a later event of its moves the subscription again." },
    principals: ['provider'],
    permission: { module: 'client-plans', action: 'edit' },
    includes: [SUBSCRIPTION_CHANGE],
    examples: [{ provider: 'fake', paymentAccountId: EXAMPLE_ID, eventId: 'evt_1', type: 'payment.succeeded', data: { subscriptionId: EXAMPLE_ID, paymentId: 'pay_1', amountMicros: 99_000_000, currency: 'USD' } }],
    handler: async (input, context): Promise<Applied> => {
      const db = dbOf(context);
      const checkoutId = str(input.data['checkoutId']);
      const named = str(input.data['subscriptionId']);
      const providerId = str(input.data['providerSubscriptionId']);
      const held = named === null ? await heldSubscription(db, input.data) : null;
      if (named === null && held === null && checkoutId !== null) {
        return (await resaleEvent(context, db, input, 'checkout_id', checkoutId)) ?? signupEvent(context, db, input, checkoutId);
      }
      const found = held !== null ? { id: held, kindOf: 'plan' as const } : await subscriptionIdOf(db, input);
      const subscriptionId = found?.id ?? null;
      const sub = found === null || found.kindOf === 'resale' ? null : await lockedSubscription(db, found.id);
      if (!sub && subscriptionId !== null) {
        const resale = await resaleEvent(context, db, input, 'id', subscriptionId);
        if (resale) return resale;
      }
      if (!sub && subscriptionId === null && providerId !== null) {
        const resale = await resaleEvent(context, db, input, 'provider_subscription_id', providerId);
        if (resale) return resale;
      }
      if (!sub && input.type === 'payment.succeeded') {
        const moved = await one<{ id: string; sub_account_id: string; currency: string | null }>(db, 'SELECT id, sub_account_id, currency FROM public.account_handed_over_subscription($1, $2, $3)', [
          named ?? subscriptionId,
          providerId,
          checkoutId,
        ]);
        if (moved) {
          const fresh = await recordPayment(context, db, { id: moved.id, subAccountId: moved.sub_account_id, currency: moved.currency ?? str(input.data['currency']) ?? 'USD' }, input, 'paid');
          return giveBack(context, 'Its Sub-account was handed over to another Account before this payment.', fresh);
        }
      }
      if (!sub) return kept(context, { applied: false });
      const earlier = sub.paymentAccountId !== input.paymentAccountId && aboutPayment(input.type) && (await paidThrough(db, sub.id, str(input.data['paymentId']), input));
      if (sub.paymentAccountId !== input.paymentAccountId && !earlier) {
        return input.type === 'payment.succeeded' ? giveBack(context, 'Its Client plan subscription had moved to another Payment account before this payment.') : kept(context, { applied: false });
      }
      if (!earlier) await keepProviderId(db, 'plan', sub.id, input);
      const kind = ledgerKind(input.type);
      const canceled = input.type === 'subscription.updated' && str(input.data['status']) === 'canceled';
      if (kind === null && !canceled) return kept(context, { applied: false });
      if (kind !== null && !(await recordPayment(context, db, { id: sub.id, subAccountId: sub.subAccountId, currency: sub.price.currency }, input, kind))) {
        return kept(context, { applied: false });
      }
      if (kind === 'paid' && sub.status === 'ended') return giveBack(context, 'Its Client plan had ended before this payment.', true);
      if (kind === 'paid' && sub.status === 'cancelling' && sub.cancelAt !== null && Date.parse(await nextPeriodEnd(db, sub, context.now(), input.data)) > Date.parse(sub.cancelAt)) {
        return giveBack(context, 'Its Client plan was cancelled to end before the period this payment is for.', true);
      }
      const attention = `client-plans:subscription:${sub.id}`;
      const client = await loadClient(db, sub.subAccountId, { trash: true });
      if (kind === 'paid') {
        if (sub.status === 'awaiting-payment' && (await restartHistory(db, client.id, sub.id))?.restart_pause_id) {
          const result = await one<{ refusal: string | null }>(db, 'SELECT account_resume_paid_restart($1, $2, $3, $4) AS refusal', [client.id, sub.id, input.provider, input.eventId]);
          if (!result || result.refusal !== null) {
            await moveTo(context, db, sub, { ...subState(sub), status: 'ended', cancelAt: new Date(context.now()).toISOString() });
            return giveBack(context, result?.refusal ?? 'The business could not be reopened.', true);
          }
          const resumed = { ...stateOf(client), pausedAt: null };
          const version = await writeClient(db, client.id, resumed);
          logClient(context, client.id, { state: stateOf(client), version: client.version }, { state: resumed, version });
        }
        const periodEnd = await nextPeriodEnd(db, sub, context.now(), input.data);
        const renewal = sub.currentPeriodEnd !== null && Date.parse(periodEnd) > Date.parse(sub.currentPeriodEnd);
        if (renewal) await reportUnconfirmedSeatPayment(context, sub, str(input.data['paymentId']) ?? input.eventId, int(input.data['amountMicros']), str(input.data['currency']) ?? sub.price.currency);
        const paidUp: SubscriptionState = {
          ...subState(sub),
          status: sub.status === 'cancelling' ? ('cancelling' as const) : ('active' as const),
          currentPeriodEnd: sub.currentPeriodEnd !== null && !renewal ? sub.currentPeriodEnd : periodEnd,
          ...(renewal ? { seats: sub.seatsAtRenewal ?? sub.seats, seatsAtRenewal: null } : {}),
        };
        const next = sub.currentPeriodEnd === null || renewal ? { ...paidUp, ...couponAfterPaidPeriod(await subscribersPlan(db, sub.clientPlanId), paidUp) } : paidUp;
        if (sub.coupon && sub.coupon.monthsLeft !== 0) expiredCouponAttention(context, sub.id, next, client.name);
        await moveTo(context, db, sub, next);
        if (next.currentPeriodEnd !== sub.currentPeriodEnd) {
          const planned = await context.tools.call(SEATS_PLAN_TOOL, { subscriptionId: sub.id }, { subAccountId: sub.subAccountId });
          if (!planned.ok) throw new ToolError(planned.error);
        }
        if (sub.status === 'past-due') {
          context.activity.event({ type: 'client-plans.payment-recovered', schemaVersion: 1, subAccountId: null, data: { subscriptionId: sub.id, attentionResolved: attention } });
          context.activity.event({ type: 'client-plans.payment-recovered', schemaVersion: 1, subAccountId: sub.subAccountId, data: { subscriptionId: sub.id, attentionResolved: trialUnpaidKey(sub.id) } });
        }
        if (sub.currentPeriodEnd === null && sub.overridePrice !== null) await specialPriceAtProvider(context, db, { ...next, id: sub.id }, str(input.data['providerSubscriptionId']), client.name);
      } else if (kind === 'failed' && (sub.status === 'active' || sub.status === 'past-due' || sub.status === 'trialing')) {
        await moveTo(context, db, sub, { ...subState(sub), status: 'past-due' });
        context.activity.event({
          type: 'client-plans.payment-failed',
          schemaVersion: 1,
          subAccountId: null,
          data: {
            subscriptionId: sub.id,
            attention: {
              key: attention,
              kind: 'client-plans',
              title: `${client.name}'s Client plan payment failed; the provider retries it`,
              about: { kind: 'plan-subscription', id: sub.id },
              right: { module: 'client-plans', action: 'edit' },
            },
          },
        });
      } else if (canceled && sub.status !== 'ended') {
        await endSubscription(context, db, sub, client);
      } else if (kind === null) {
        return kept(context, { applied: false });
      }
      return { applied: true };
    },
  });
  const periodEnd = accountTool({
    name: PERIOD_END_TOOL,
    title: "Move a Client plan on at its trial's end or its cancelAt",
    description:
      "For the platform's timers only: a trial whose first charge the payment provider has not reported some hours after it ended goes past due, with a Needs attention item; a cancelled Client plan whose cancelAt has come ends and its Sub-account pauses, as the provider's own cancel does (which then changes nothing). A subscription that moved on meanwhile is left as it is.",
    input: DueEvent,
    output: z.object({ subscriptionId: Id.nullable(), status: z.string().nullable() }),
    scope: 'sub-account',
    principals: ['system'],
    tables: ['plan_subscriptions', 'client_settings'],
    actionClass: 'irreversible',
    undo: { none: "What the provider would have reported; its next event moves the subscription again, and a plan that ended is assigned again." },
    permission: { module: 'client-plans', action: 'edit' },
    examples: [{ eventId: EXAMPLE_ID, type: PERIOD_END_DUE, recordKind: 'plan-subscription', recordId: EXAMPLE_ID, data: { kind: 'cancel', at: '2027-01-04T10:00:00.000Z' }, activityId: null, occurredAt: '2027-01-04T10:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const none = () => kept(context, { subscriptionId: input.recordId, status: null });
      const here = context.tenant.subAccountId;
      if (!(await takeDue(db, input.eventId)) || input.recordId === null || here === null) return none();
      const kind = input.data['kind'];
      const at = input.data['at'];
      if ((kind !== 'trial' && kind !== 'cancel') || typeof at !== 'string') return none();
      const client = await loadClient(db, here, { lock: true, trash: true });
      const sub = (await subscriptionsById(db, [input.recordId])).find((s) => s.subAccountId === here);
      if (!sub || !(kind === 'trial' ? sub.status === 'trialing' && sub.currentPeriodEnd === at : sub.status === 'cancelling' && sub.cancelAt === at)) return none();
      if (Date.parse(at) + (kind === 'trial' ? TRIAL_GRACE_MS : CANCEL_GRACE_MS) > context.now()) {
        await keepPeriodEnds(context, db, sub);
        return none();
      }
      if (kind === 'cancel') {
        await endSubscription(context, db, sub, client);
        return { subscriptionId: sub.id, status: 'ended' };
      }
      await moveTo(context, db, sub, { ...subState(sub), status: 'past-due' });
      context.activity.event({
        type: 'client-plans.trial-unpaid',
        schemaVersion: 1,
        subAccountId: here,
        data: {
          subscriptionId: sub.id,
          attention: {
            key: trialUnpaidKey(sub.id),
            kind: 'client-plans',
            title: `${client.name}'s trial ended and the payment provider has reported no payment for it`,
            detail: 'Its Client plan is past due until the provider reports its first charge paid.',
            about: { kind: 'plan-subscription', id: sub.id },
            right: { module: 'client-plans', action: 'edit' },
          },
        },
      });
      return { subscriptionId: sub.id, status: 'past-due' };
    },
  });
  return [apply, periodEnd];
}
