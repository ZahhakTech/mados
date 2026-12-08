// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { stableId } from '@mados/copying';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, PLAN_ROOM_CHECK, PLAN_SEAT_ADD, PRINCIPALS, StaffSeatPrice, accountPlanLimit, callReach, dbOf, forbidden, invalid, kept, lockRoom, notFound, one, rows, type RecordUndoTarget } from '@mados/record-core';
import { bearerText, rightInWords, ToolError, uuidv7, type AnyTool, type ToolContext, type ToolErrorBody } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import {
  allSubscriptions,
  currentSubscription,
  listPlans,
  loadPlan, subscribersPlan,
  logPlan,
  logSubscription,
  planOut,
  planState,
  subOut,
  subState,
  subscriptionUndoTarget,
  subscriptionsById,
  writePlan,
  writeSubscription,
  type PlanRow,
  type PlanState,
  type SubscriptionRow,
  type SubscriptionState,
} from '../plan-store.ts';
import { clearSeatRenewal, pendingSeatRenewal, recordSeatRenewalFailure, retrySeatRenewal, SEAT_RECOVERY_TABLE } from '../seat-renewal.ts';
import { keepRestartQuote, isPendingRestart, restartableEndedSubscription, restartHistory } from '../subscription-restart.ts';
import { canManageClientSubscription } from '../subscription-access.ts';
import { Client, ClientPlan, FeatureSwitch, Id, Interval, Money, Subscription, accountTool, type Coupon, type Money as MoneyOut } from '../shapes.ts';
import {
  SUBSCRIPTION_CHANGE,
  SUBSCRIPTION_END,
  SUBSCRIPTION_PAGE,
  SUBSCRIPTION_RESUME,
  changeAtProvider,
  requestProviderTerms,
  endAtProvider,
  providerPage,
  providerPageOn,
  resumeAtProvider,
  type HeldSubscription,
  type ProviderRefs,
  type SubscriptionReference,
  noPageToPay,
  pageOrRefuse,
} from '../subscription-pages.ts';
import { DAY_MS, PAYMENT_ACCOUNTS, accountName, clientOut, findClients, loadClient, logClient, raiseClientCreated, requireBrand, requireSellingCurrency, stateOf, writeClient } from '../store.ts';
import { featuresOf } from './clients.ts';
import { contactsOf, limitsInForce, ownContactsMessage, ownUsersMessage, planLimits, seatUse } from '../limits.ts';
import { planPrincipalId } from '../plan-setup.ts';
import { BoundedInstant, BoundedMonth } from '@mados/shared/local-time';

const EXAMPLE_PLAN = { clientPlanId: EXAMPLE_ID };

function requireMoney(money: MoneyOut, path: string): void {
  if (money.amountMicros < 0) throw invalid(`${path}.amountMicros`, 'A price cannot be negative.');
}

async function planOnSale(context: ToolContext, id: string): Promise<PlanRow> {
  if (context.tenant.subAccountId !== null) throw notFound();
  const plan = await loadPlan(dbOf(context), id);
  if (context.tenant.brandId !== undefined && plan.brandId !== context.tenant.brandId) throw notFound();
  if (context.tenant.principal.kind === 'visitor' && context.tenant.brandId === undefined) throw notFound();
  const sale = await one<{ available: boolean }>(dbOf(context), 'SELECT account_signup_on_sale($1) AS available', [id]);
  if (!sale?.available) throw notFound();
  return plan;
}

async function brandPaymentAccount(context: ToolContext, brandId: string): Promise<{ paymentAccountId: string | null; appHost: string }> {
  const listed = await context.tools.call('brands.list', {});
  if (!listed.ok) throw new ToolError(listed.error);
  const brand = (listed.data as { brands: { id: string; paymentAccountId: string | null; appHost: string }[] }).brands.find((b) => b.id === brandId);
  if (!brand) throw notFound();
  return { paymentAccountId: brand.paymentAccountId, appHost: brand.appHost };
}

async function assignedPage(context: ToolContext, plan: PlanRow, subscriptionId: string, paymentAccountId: string, coupon: Coupon | undefined, appHost: string, quantity: number): Promise<string | null> {
  return providerPage(context, {
    paymentAccountId,
    reference: { kind: 'subscription', id: subscriptionId },
    name: plan.name,
    price: plan.price,
    quantity,
    interval: plan.interval,
    trialDays: 0,
    setupFee: plan.setupFee,
    firstChargeAt: null,
    coupon,
    email: null,
    returnUrl: `https://${appHost}/`,
  });
}

export const SEATS_RENEW_TOOL = 'client-plans.seats.renew';
export const HANDOVER_PROVIDER_END = 'client-plans.handover.provider-end';
export const SEATS_PLAN_TOOL = 'client-plans.seats.plan';
const SIGNUP_APPROVE = 'client-plans.signups.approve';
const SIGNUP_SET_UP = 'client-plans.signups.set-up';
const SNAPSHOT_READ = 'snapshots.get';
const PLAN_EVENTS = 'client-plans.provider-events.apply';

async function requireSnapshotSource(context: ToolContext, snapshotId: string): Promise<void> {
  const read = await context.tools.call(SNAPSHOT_READ, { id: snapshotId });
  if (!read.ok) {
    if (read.error.code === 'not_found' || read.error.code === 'unknown_tool') throw invalid('snapshotId', 'There is no such Snapshot in this Account.');
    throw new ToolError(read.error);
  }
  const reach = await callReach(dbOf(context));
  const { name, versions } = read.data as { name: string; versions: { fromSubAccountId: string | null }[] };
  if (versions.some((v) => v.fromSubAccountId !== null && !reach.has(v.fromSubAccountId))) {
    throw forbidden(`${name} was made from a Sub-account outside your reach, so you cannot put it on a plan.`, "Ask someone who reaches that Sub-account, such as the Account's Owner.");
  }
}
const SEATS_RENEW_DUE = 'client-plans.seats-renew-due';
const SEATS_RENEW_BEFORE_MS = 3_600_000;

export const PERIOD_END_TOOL = 'client-plans.subscriptions.period-end';
export const PERIOD_END_PLAN_TOOL = 'client-plans.subscriptions.period-end.plan';
export const PERIOD_END_DUE = 'client-plans.subscription-period-end-due';
export const TRIAL_GRACE_MS = 6 * 3_600_000;
export const CANCEL_GRACE_MS = TRIAL_GRACE_MS;

export async function keepPeriodEnds(context: ToolContext, db: ClientBase, sub: { id: string; status: string; currentPeriodEnd: string | null; cancelAt: string | null }): Promise<boolean> {
  const keep = async (kind: 'trial' | 'cancel', at: string, after: number) =>
    scheduleEvent(db, {
      key: `client-plans.${kind}-end:${sub.id}`,
      type: PERIOD_END_DUE,
      recordKind: 'plan-subscription',
      recordId: sub.id,
      data: { kind, at },
      at: new Date(Math.max(context.now(), Date.parse(at) + after)).toISOString(),
      now: context.now(),
      tool: PERIOD_END_TOOL,
    });
  if (sub.status === 'trialing' && sub.currentPeriodEnd !== null) await keep('trial', sub.currentPeriodEnd, TRIAL_GRACE_MS);
  else if (sub.status === 'cancelling' && sub.cancelAt !== null) await keep('cancel', sub.cancelAt, CANCEL_GRACE_MS);
  else return false;
  return true;
}

export async function keepSeatsRenew(context: ToolContext, db: ClientBase, plan: { perSeat: boolean }, sub: { id: string; currentPeriodEnd: string | null }): Promise<void> {
  if (!plan.perSeat || sub.currentPeriodEnd === null) return;
  const at = Math.max(context.now(), Date.parse(sub.currentPeriodEnd) - SEATS_RENEW_BEFORE_MS);
  await scheduleEvent(db, {
    key: `client-plans.seats-renew:${sub.id}`,
    type: SEATS_RENEW_DUE,
    recordKind: 'plan-subscription',
    recordId: sub.id,
    data: { periodEnd: sub.currentPeriodEnd },
    at: new Date(at).toISOString(),
    now: context.now(),
    tool: SEATS_RENEW_TOOL,
  });
}

function seatsCharged(plan: Pick<PlanRow, 'perSeat'>, seats: number | null, users: number): number {
  return plan.perSeat ? Math.max(1, seats ?? 0, users) : 1;
}

function subscriptionCoupon(base: MoneyOut, coupon: Coupon | undefined): SubscriptionState['coupon'] {
  return coupon ? { code: coupon.code, monthsLeft: coupon.months, prices: { base, discounted: discounted(base, coupon), offer: coupon } } : null;
}

function recurringAmounts(unitPrice: MoneyOut, quantity: number, coupon?: Coupon) {
  const regularTotal = { ...unitPrice, amountMicros: unitPrice.amountMicros * quantity };
  return { regularTotal, recurringTotal: discounted(regularTotal, coupon) };
}

function businessRecurringTotal(sub: SubscriptionState, quantity: number, gross: MoneyOut | null): MoneyOut | null {
  const coupon = sub.coupon;
  if (!coupon) return recurringAmounts(sub.overridePrice ?? sub.price, quantity).regularTotal;
  if (coupon.monthsLeft === 0) return gross ? recurringAmounts(gross, quantity).regularTotal : null;
  if (gross && coupon.prices?.offer) return recurringAmounts(gross, quantity, coupon.prices.offer).recurringTotal;
  return quantity === 1 && !sub.overridePrice ? sub.price : null;
}

function beforeCoupon(sub: Pick<SubscriptionState, 'price' | 'coupon'>): MoneyOut {
  if (!sub.coupon) return sub.price;
  if (sub.coupon.prices) return sub.coupon.prices.base;
  throw invalid('price', 'The original price for this coupon could not be verified. Check the subscription at the payment provider and set an explicit renewal price.');
}

export function couponAfterPaidPeriod(plan: PlanRow, sub: Pick<SubscriptionState, 'price' | 'coupon'>): Pick<SubscriptionState, 'price' | 'coupon'> {
  if (sub.coupon === null || sub.coupon.monthsLeft === null || sub.coupon.monthsLeft <= 0) return { price: sub.price, coupon: sub.coupon };
  const monthsLeft = Math.max(0, sub.coupon.monthsLeft - (plan.interval === 'year' ? 12 : 1));
  const price = monthsLeft === 0 && sub.coupon.prices ? sub.coupon.prices.base : sub.price;
  return { price, coupon: { ...sub.coupon, monthsLeft } };
}

export function expiredCouponAttention(context: ToolContext, id: string, sub: SubscriptionState, clientName: string): void {
  if (!sub.coupon || sub.coupon.prices || sub.coupon.monthsLeft !== 0 || sub.overridePrice !== null) return;
  context.activity.event({
    type: 'client-plans.provider-not-changed', schemaVersion: 1, subAccountId: null,
    data: {
      subscriptionId: id,
      attention: {
        key: `client-plans:coupon-price:${id}`, kind: 'client-plans',
        title: `Check the renewal price for ${clientName}'s expired coupon`,
        detail: 'The original price could not be verified. Check this subscription at the payment provider and set its renewal price explicitly.',
        about: { kind: 'plan-subscription', id },
        fix: { label: 'Review the renewal price', tool: null, input: null, url: `/agency/clients/${sub.subAccountId}?tab=plan` },
        right: { module: 'client-plans', action: 'edit' },
      },
    },
  });
}

export async function providerTerms(db: ClientBase, plan: PlanRow, sub: SubscriptionState): Promise<{ name: string; price: MoneyOut; quantity: number; interval: 'month' | 'year' }> {
  const users = plan.perSeat ? await usersOf(db, sub.subAccountId) : 0;
  return { name: plan.name, price: sub.overridePrice ?? beforeCoupon(sub), quantity: seatsCharged(plan, sub.seatsAtRenewal ?? sub.seats, users), interval: plan.interval };
}

export async function providerReferences(db: ClientBase, sub: { id: string; subAccountId: string; paymentAccountId: string }): Promise<ProviderRefs> {
  const kept = await one<{ signup_checkout_id: string | null; provider_subscription_id: string | null; provider_subscription_account_id: string | null }>(
    db,
    'SELECT signup_checkout_id, provider_subscription_id, provider_subscription_account_id FROM plan_subscriptions WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND id = $2',
    [sub.subAccountId, sub.id],
  );
  const references: SubscriptionReference[] = [{ kind: 'subscription', id: sub.id }];
  if (kept?.signup_checkout_id) references.push({ kind: 'checkout', id: kept.signup_checkout_id });
  return { references, providerSubscriptionId: kept?.provider_subscription_account_id === sub.paymentAccountId ? kept.provider_subscription_id : null };
}

const HELD: readonly string[] = ['trialing', 'active', 'past-due', 'cancelling'];

export function heldPlan(sub: { id: string; status: string }, clientName: string): HeldSubscription | null {
  return HELD.includes(sub.status) ? { kind: 'plan-subscription', id: sub.id, subAccountId: null, name: `${clientName}'s Client plan` } : null;
}

async function restoreProviderSeats(context: ToolContext, sub: SubscriptionRow, before: Pick<SubscriptionState, 'seats' | 'seatsAtRenewal'>): Promise<void> {
  const db = dbOf(context);
  const plan = await subscribersPlan(db, sub.clientPlanId);
  if (!plan.perSeat) return;
  const next = await providerTerms(db, plan, sub);
  const previous = await providerTerms(db, plan, { ...sub, seats: before.seats, seatsAtRenewal: before.seatsAtRenewal });
  if (previous.quantity === next.quantity) return;
  const paidSeatsChanged = before.seats !== sub.seats;
  const client = await loadClient(db, sub.subAccountId, { trash: true });
  await changeAtProvider(context, sub.paymentAccountId, await providerReferences(db, sub), { ...next, from: paidSeatsChanged ? 'next-charge' : 'renewal' }, {
    ...(paidSeatsChanged ? { charges: chargedFor(previous, next, periodLeft(sub, plan.interval, context.now())) } : {}),
    requireReadySeller: true,
    held: heldPlan(sub, client.name),
  });
}

function sameOverride(first: MoneyOut | null, second: MoneyOut | null): boolean {
  return first?.amountMicros === second?.amountMicros && first?.currency === second?.currency;
}

async function setOverrideAtRenewal(context: ToolContext, sub: SubscriptionState & { id: string }, clientName: string): Promise<void> {
  if (sub.status === 'awaiting-payment') return;
  const db = dbOf(context);
  const plan = await subscribersPlan(db, sub.clientPlanId);
  const changed = await changeAtProvider(context, sub.paymentAccountId, await providerReferences(db, sub),
    { ...(await providerTerms(db, plan, sub)), from: 'renewal' }, { held: heldPlan(sub, clientName), requireReadySeller: true });
  if (changed && sub.overridePrice !== null && sub.coupon?.monthsLeft === 0 && !sub.coupon.prices) {
    context.activity.event({
      type: 'client-plans.renewal-price-confirmed', schemaVersion: 1, subAccountId: null,
      data: { subscriptionId: sub.id, attentionResolved: `client-plans:coupon-price:${sub.id}` },
    });
  }
}

export const planSubscriptionUndoTarget: RecordUndoTarget = {
  ...subscriptionUndoTarget,
  includes: [SUBSCRIPTION_END, SUBSCRIPTION_RESUME, SUBSCRIPTION_CHANGE],
  async mayUndo(context, _place, recordId) {
    const [sub] = await subscriptionsById(dbOf(context), [recordId]);
    if (!sub) return;
    const over = sub.status === 'cancelling' && sub.cancelAt !== null && Date.parse(sub.cancelAt) <= context.now();
    if (sub.status === 'ended' || over) throw invalid('entryId', "This Client plan subscription has ended, so the change cannot be undone; assign the plan again instead.");
  },
  async restore(db, place, id, state, was, context) {
    const to = state as SubscriptionState | null;
    const from = was as SubscriptionState | null;
    if ((to === null || to.status !== from?.status || to.cancelAt !== from.cancelAt) && !(context && (await canManageClientSubscription(context, db, id)))) {
      throw forbidden('Only an authorized manager of this Client plan can undo a change to it.');
    }
    return subscriptionUndoTarget.restore(db, place, id, state, was, context);
  },
  async afterUndo(context, _place, items) {
    const db = dbOf(context);
    for (const { recordId, was } of items) {
      const previous = was as Partial<SubscriptionState> | null;
      if (!previous) continue;
      const [sub] = await subscriptionsById(db, [recordId]);
      if (!sub) continue;
      if (HELD.includes(sub.status)) {
        if (previous.seats !== undefined && previous.seatsAtRenewal !== undefined && (previous.seats !== sub.seats || previous.seatsAtRenewal !== sub.seatsAtRenewal)) {
          await restoreProviderSeats(context, sub, { seats: previous.seats, seatsAtRenewal: previous.seatsAtRenewal });
        } else if (previous.overridePrice !== undefined && !sameOverride(previous.overridePrice, sub.overridePrice)) {
          const client = await loadClient(db, sub.subAccountId, { trash: true });
          await setOverrideAtRenewal(context, sub, client.name);
        }
      }
      if (previous.status === 'awaiting-payment') {
        if (sub.status === 'ended') await endAtProvider(context, sub.paymentAccountId, await providerReferences(db, sub), false);
        continue;
      }
      if (previous.status !== 'cancelling' || sub.status === 'cancelling' || sub.status === 'ended') continue;
      const resumed = await resumeAtProvider(context, sub.paymentAccountId, await providerReferences(db, sub));
      if (resumed === false) throw invalid('entryId', 'The payment provider no longer runs this subscription, so its cancel cannot be taken back; assign the plan again instead.');
    }
  },
};

const SIGNUPS = { windowSeconds: 3600, perAddress: 20, perBrand: 500 } as const;

async function signupAllowed(db: ClientBase, brandId: string, openedFrom: string | null): Promise<void> {
  const counted = await one<{ brand: string; address: string; oldest: Date | null; now: Date }>(
    db,
    `SELECT count(*) AS brand,
            count(*) FILTER (WHERE $2::text IS NOT NULL AND s.opened_from = $2) AS address,
            min(s.created_at) FILTER (WHERE $2::text IS NULL OR s.opened_from = $2) AS oldest, now() AS now
       FROM plan_signups s JOIN client_plans p ON p.account_id = s.account_id AND p.id = s.client_plan_id
      WHERE s.account_id = tenancy.account_id() AND p.brand_id = $1 AND s.created_at > now() - make_interval(secs => $3)`,
    [brandId, openedFrom, SIGNUPS.windowSeconds],
  );
  const overBrand = Number(counted?.brand ?? 0) >= SIGNUPS.perBrand;
  const overAddress = openedFrom !== null && Number(counted?.address ?? 0) >= SIGNUPS.perAddress;
  if (!overBrand && !overAddress) return;
  const now = counted ? new Date(counted.now).getTime() : 0;
  const oldest = counted?.oldest ? new Date(counted.oldest).getTime() : now;
  const retryAfterSeconds = Math.max(1, Math.ceil((oldest + SIGNUPS.windowSeconds * 1000 - now) / 1000));
  throw new ToolError({ code: 'quota_exceeded', message: `Too many sign-ups at once; try again in ${retryAfterSeconds} seconds.`, retryAfterSeconds });
}

type SignupTerms = Pick<PlanRow, 'name' | 'price' | 'interval' | 'perSeat' | 'seats' | 'trialDays' | 'setupFee' | 'coupons'>;

export interface SignupRow {
  checkout_terms: SignupTerms | null;
  id: string;
  client_plan_id: string;
  business_name: string;
  email: string;
  coupon_code: string | null;
  checkout_id: string;
  payment_account_id: string | null;
  paid_at: Date | null;
  sub_account_id: string | null;
  set_up_at: Date | null;
}

export async function lockedSignup(db: ClientBase, by: 'id' | 'checkout_id', value: string): Promise<SignupRow | undefined> {
  return one<SignupRow>(
    db,
    `SELECT id, client_plan_id, business_name, email, coupon_code, checkout_terms, checkout_id, payment_account_id, paid_at, sub_account_id, set_up_at
       FROM plan_signups WHERE account_id = tenancy.account_id() AND ${by === 'id' ? 'id = $1::uuid' : 'checkout_id = $1'} FOR UPDATE`,
    [value],
  );
}

function firstPeriodEnd(interval: 'month' | 'year', now: number): string {
  const end = new Date(now);
  if (interval === 'year') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setTime(end.getTime() + 30 * DAY_MS);
  return end.toISOString();
}

export async function completeSignup(context: ToolContext, signup: SignupRow, options: { setUp: boolean }): Promise<{ client: z.output<typeof Client>; subscriptionId: string }> {
  const db = dbOf(context);
  const currentPlan = await subscribersPlan(db, signup.client_plan_id);
  const plan = { ...currentPlan, ...signup.checkout_terms };
  if (signup.payment_account_id === null) throw invalid('signupId', 'This sign-up has no Payment account.');
  const made = uuidv7();
  try {
    await db.query('SELECT account_create_signup_sub_account($1, $2, $3::jsonb)', [signup.id, made, signup.checkout_terms === null ? null : JSON.stringify(signup.checkout_terms)]);
  } catch (error) {
    if (error instanceof Error && 'constraint' in error && error.constraint === 'paid_signup_workspace_capacity') {
      throw invalid('signupId', error.message);
    }
    throw error;
  }
  const row = await loadClient(db, made);
  logClient(context, made, null, { state: stateOf(row), version: row.version }, false);
  raiseClientCreated(context, made);
  const client = clientOut(row);
  const found = signup.coupon_code === null ? undefined : plan.coupons.find((c) => c.code === signup.coupon_code);
  const id = uuidv7();
  const state: SubscriptionState = {
    subAccountId: client.id,
    clientPlanId: plan.id,
    status: plan.trialDays > 0 ? 'trialing' : 'active',
    price: discounted(plan.price, found),
    overridePrice: null,
    seats: plan.seats,
    seatsAtRenewal: null,
    paymentAccountId: signup.payment_account_id,
    currentPeriodEnd: plan.trialDays > 0 ? new Date(context.now() + plan.trialDays * DAY_MS).toISOString() : firstPeriodEnd(plan.interval, context.now()),
    cancelAt: null,
    coupon: found && !signup.checkout_terms ? { code: found.code, monthsLeft: found.months, prices: null } : subscriptionCoupon(plan.price, found),
  };
  if (plan.trialDays === 0) Object.assign(state, couponAfterPaidPeriod(plan, state));
  const version = await writeSubscription(db, id, state, { signupCheckoutId: signup.checkout_id });
  logSubscription(context, id, null, { state, version });
  expiredCouponAttention(context, id, state, client.name);
  await db.query('SELECT account_record_signup_payment($1)', [signup.id]);
  if (plan.perSeat) await context.tools.call(SEATS_PLAN_TOOL, { subscriptionId: id }, { subAccountId: client.id });
  if (state.status === 'trialing') await context.tools.call(PERIOD_END_PLAN_TOOL, { subscriptionId: id }, { subAccountId: client.id });
  if (options.setUp) {
    const missing = await setUpSignup(context, signup, plan, client.id);
    const [first] = missing;
    if (first) throw new ToolError(first);
  }
  return { client: { ...client, clientPlanId: plan.id }, subscriptionId: id };
}

async function setUpSignup(context: ToolContext, signup: SignupRow, plan: PlanRow, subAccountId: string): Promise<ToolErrorBody[]> {
  const refused: ToolErrorBody[] = [];
  if (plan.snapshotId) {
    const applied = await context.tools.call('snapshots.apply', { id: plan.snapshotId, subAccountIds: [subAccountId] });
    if (!applied.ok) refused.push(applied.error);
  }
  const invited = await context.tools.call('users.invite', { email: signup.email, role: { builtIn: 'admin' } }, { subAccountId });
  if (invited.ok) {
    const invitation = z.object({ id: Id }).parse(invited.data);
    await dbOf(context).query('SELECT account_bind_purchaser_invitation($1, $2)', [signup.id, invitation.id]);
  } else {
    refused.push(invited.error);
  }
  return refused;
}

const signupAttentionKey = (signupId: string) => `client-plans:signup:${signupId}`;

function signupAttention(signup: SignupRow, planName: string, detail: string, retry: boolean) {
  return {
    key: signupAttentionKey(signup.id),
    kind: 'client-plans',
    title: `${signup.business_name}'s paid sign-up to '${planName}' is not set up`,
    detail,
    about: { kind: 'plan-signup', id: signup.id },
    fix: retry ? { label: 'Set it up again', tool: 'client-plans.signups.retry', input: { signupId: signup.id }, url: null } : { label: 'Open the plan', tool: null, input: null, url: null },
    right: { module: 'client-plans', action: 'edit' },
  };
}

export function signupApprovalAttention(signup: SignupRow, planName: string) {
  return {
    key: signupAttentionKey(signup.id),
    kind: 'client-plans',
    title: `${signup.business_name}'s paid sign-up to '${planName}' waits for your approval`,
    detail: `Approving it makes ${signup.business_name}'s Sub-account on '${planName}', loads the plan's Snapshot and invites ${signup.email} as its Admin.`,
    about: { kind: 'plan-signup', id: signup.id },
    fix: { label: 'Approve', tool: SIGNUP_APPROVE, input: { signupId: signup.id }, url: null },
    right: { module: 'client-plans', action: 'edit' as const },
  };
}

function queueSetUp(context: ToolContext, signup: SignupRow): void {
  context.activity.event({ type: 'client-plans.signup.retried', schemaVersion: 1, subAccountId: null, data: { signupId: signup.id, clientPlanId: signup.client_plan_id, setUp: true } });
}

async function waitingSignups(db: ClientBase, planId: string): Promise<SignupRow[]> {
  return rows<SignupRow>(
    db,
    `SELECT id, client_plan_id, business_name, email, coupon_code, checkout_terms, checkout_id, payment_account_id, paid_at, sub_account_id, set_up_at
       FROM plan_signups WHERE account_id = tenancy.account_id() AND client_plan_id = $1 AND paid_at IS NOT NULL AND set_up_at IS NULL ORDER BY created_at LIMIT 100`,
    [planId],
  );
}

function monthlyMicros(price: MoneyOut, interval: 'month' | 'year'): number {
  return interval === 'year' ? Math.round(price.amountMicros / 12) : price.amountMicros;
}

function periodLeft(sub: { status: string; currentPeriodEnd: string | null }, interval: 'month' | 'year', now: number): number | null {
  if (sub.status === 'trialing') return null;
  const end = sub.currentPeriodEnd ? Date.parse(sub.currentPeriodEnd) : now;
  return Math.max(0, Math.min(1, (end - now) / ((interval === 'year' ? 365 : 30) * DAY_MS)));
}

function chargedFor(was: Awaited<ReturnType<typeof providerTerms>>, now: Awaited<ReturnType<typeof providerTerms>>, left: number | null): MoneyOut {
  if (left === null) return { amountMicros: 0, currency: now.price.currency };
  const each = (t: typeof was) => t.price.amountMicros * t.quantity;
  const owed = was.interval === now.interval ? (each(now) - each(was)) * left : each(now) - each(was) * left;
  return { amountMicros: Math.max(0, Math.round(owed)), currency: now.price.currency };
}

function discounted(price: MoneyOut, coupon: { percentOff: number | null; amountOff: MoneyOut | null } | undefined): MoneyOut {
  if (!coupon) return price;
  if (coupon.percentOff !== null) return { ...price, amountMicros: Math.round((price.amountMicros * (100 - coupon.percentOff)) / 100) };
  if (coupon.amountOff !== null && coupon.amountOff.currency === price.currency) return { ...price, amountMicros: Math.max(0, price.amountMicros - coupon.amountOff.amountMicros) };
  return price;
}

async function seatsWithOneMore(db: ClientBase, plan: PlanRow, sub: { subAccountId: string; seats: number | null }): Promise<{ holders: number; paid: number; seats: number; adds: boolean }> {
  const use = await seatUse(db, sub.subAccountId);
  const holders = use.users + use.waiting + 1;
  const paid = seatsCharged(plan, sub.seats, 0);
  return { holders, paid, seats: Math.max(paid, holders), adds: holders > paid };
}

async function extraSeatPrice(db: ClientBase, plan: PlanRow | null, current: SubscriptionRow | null) {
  if (!current || !plan?.perSeat || current.status === 'ended' || current.status === 'awaiting-payment') return null;
  if (!(await seatsWithOneMore(db, plan, current)).adds) return null;
  return { price: current.overridePrice ?? current.price, interval: plan.interval };
}

function renewalHolders(use: { users: number; waiting: number }): number {
  return Math.max(1, use.users + use.waiting);
}

async function usersOf(db: ClientBase, subAccountId: string): Promise<number> {
  return (await seatUse(db, subAccountId)).users;
}

export function planTools(restartQuotePool?: Pool): AnyTool[] {
  const create = accountTool({
    name: 'client-plans.create',
    forAgencies: true,
    title: 'Build a Client plan',
    description:
      "A plan a Brand sells its Sub-accounts: a price per month or year (per seat when perSeat), a setup fee, a trial, seats, a Contacts limit, the modules switched on, a Snapshot applied at sign-up (made from Sub-accounts you reach), and whether sign-ups wait for the Account's approval.",
    input: z.object({
      brandId: Id,
      name: z.string().trim().min(1),
      price: Money,
      interval: Interval,
      setupFee: Money.optional(),
      trialDays: z.number().int().min(0).optional(),
      perSeat: z.boolean().optional(),
      seats: z.number().int().min(1).optional(),
      limits: z.object({ contacts: z.number().int().min(1).optional() }).optional(),
      modules: z.array(z.string()).optional(),
      snapshotId: Id.optional(),
      approveSignups: z.boolean().optional(),
    }),
    output: ClientPlan,
    tables: ['client_plans'],
    actionClass: 'reversible',
    permission: { module: 'client-plans', action: 'manage-settings' },
    includes: [PAYMENT_ACCOUNTS, SNAPSHOT_READ],
    examples: [{ brandId: EXAMPLE_ID, name: 'Pro', price: { amountMicros: 99_000_000, currency: 'USD' }, interval: 'month' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      await requireBrand(context, input.brandId, 'brandId');
      requireMoney(input.price, 'price');
      await requireSellingCurrency(context, input.brandId, input.price.currency, 'price.currency');
      if (input.setupFee) {
        requireMoney(input.setupFee, 'setupFee');
        await requireSellingCurrency(context, input.brandId, input.setupFee.currency, 'setupFee.currency');
      }
      if (input.snapshotId !== undefined) await requireSnapshotSource(context, input.snapshotId);
      const id = uuidv7();
      const state: PlanState = {
        brandId: input.brandId,
        name: input.name,
        price: input.price,
        interval: input.interval,
        setupFee: input.setupFee ?? null,
        trialDays: input.trialDays ?? 0,
        perSeat: input.perSeat ?? false,
        seats: input.seats ?? null,
        contactsLimit: input.limits?.contacts ?? null,
        modules: input.modules ?? [],
        snapshotId: input.snapshotId ?? null,
        approveSignups: input.approveSignups ?? false,
        coupons: [],
      };
      const version = await writePlan(db, id, state);
      await db.query('SELECT account_plan_set_up($1)', [id]);
      logPlan(context, id, null, { state, version });
      return planOut(await loadPlan(db, id));
    },
  });

  const update = accountTool({
    name: 'client-plans.update',
    forAgencies: true,
    title: 'Change a Client plan',
    description: 'Changes a Client plan. A price change applies to new subscribers only; existing subscriptions keep theirs.',
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      price: Money.optional(),
      trialDays: z.number().int().min(0).optional(),
      seats: z.number().int().min(1).optional(),
      limits: z.object({ contacts: z.number().int().min(1).optional() }).optional(),
      modules: z.array(z.string()).optional(),
      approveSignups: z.boolean().optional(),
    }),
    output: ClientPlan,
    tables: ['client_plans'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'client-plans', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, name: 'Pro Plus' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await loadPlan(db, input.id, true);
      if (input.price) {
        requireMoney(input.price, 'price');
        if (input.price.currency !== before.price.currency) throw invalid('price.currency', `This plan sells in ${before.price.currency}.`);
      }
      const next: PlanState = {
        ...planState(before),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.price === undefined ? {} : { price: input.price }),
        ...(input.trialDays === undefined ? {} : { trialDays: input.trialDays }),
        ...(input.seats === undefined ? {} : { seats: input.seats }),
        ...(input.limits?.contacts === undefined ? {} : { contactsLimit: input.limits.contacts }),
        ...(input.modules === undefined ? {} : { modules: input.modules }),
        ...(input.approveSignups === undefined ? {} : { approveSignups: input.approveSignups }),
      };
      if (JSON.stringify(planState(before)) === JSON.stringify(next)) return kept(context, planOut(before));
      const version = await writePlan(db, input.id, next);
      await db.query('SELECT account_plan_set_up($1)', [input.id]);
      if (!next.approveSignups) for (const waiting of await waitingSignups(db, input.id)) queueSetUp(context, waiting);
      logPlan(context, input.id, { state: planState(before), version: before.version }, { state: next, version });
      return planOut(await loadPlan(db, input.id));
    },
  });

  const coupon = accountTool({
    name: 'client-plans.coupons.create',
    forAgencies: true,
    title: 'Add a coupon to a Client plan',
    description: 'A code that takes a percentage or an amount off the plan, for some billing months or for ever.',
    input: z.object({
      clientPlanId: Id,
      code: z.string().trim().min(1),
      percentOff: z.number().int().min(1).max(100).optional(),
      amountOff: Money.optional(),
      months: z.number().int().min(1).optional(),
    }),
    output: ClientPlan,
    tables: ['client_plans'],
    actionClass: 'reversible',
    permission: { module: 'client-plans', action: 'manage-settings' },
    examples: [{ ...EXAMPLE_PLAN, code: 'WELCOME', percentOff: 20, months: 3 }],
    handler: async (input, context) => {
      if ((input.percentOff === undefined) === (input.amountOff === undefined)) throw invalid('percentOff', 'Give either percentOff or amountOff, not both or neither.');
      const db = dbOf(context);
      const before = await loadPlan(db, input.clientPlanId, true);
      if (before.coupons.some((c) => c.code.toLowerCase() === input.code.toLowerCase())) throw invalid('code', `The plan already has a coupon ${input.code}.`);
      const next = { ...planState(before), coupons: [...before.coupons, { id: uuidv7(), code: input.code, percentOff: input.percentOff ?? null, amountOff: input.amountOff ?? null, months: input.months ?? null }] };
      const version = await writePlan(db, before.id, next);
      logPlan(context, before.id, { state: planState(before), version: before.version }, { state: next, version });
      return planOut(await loadPlan(db, before.id));
    },
  });

  const checkout = accountTool({
    name: 'client-plans.checkout',
    forAgencies: true,
    title: 'Buy a Client plan',
    description:
      "A visitor on a Brand's sign-up page buys a Client plan through the Brand's Payment account: checkoutUrl is the payment provider's own page for a subscription it runs (each period charged, retried and kept on the card there), when its provider runs them. Nothing is created until the provider reports the payment (or the trial starts); then the Sub-account is made in the Brand under businessName, the plan's Snapshot applied, and the first User invited at email.",
    input: z.object({ clientPlanId: Id, businessName: z.string().trim().min(1).max(200), email: z.email(), couponCode: z.string().max(100).optional() }),
    output: z.object({
      checkoutId: z.string(),
      checkoutUrl: z.url(),
      amountDue: Money,
      renewal: z.object({
        name: z.string(),
        interval: Interval,
        regularTotal: Money,
        recurringTotal: Money,
        seats: z.object({ quantity: z.number().int(), unitPrice: Money }).nullable(),
        trialDays: z.number().int(),
        setupFee: Money.nullable(),
        coupon: z.object({ code: z.string(), months: z.number().int().nullable() }).nullable(),
      }),
      paymentAccountId: Id,
      signupId: Id,
    }),
    scope: 'account',
    fromSubAccount: "A Client plan is bought on its Brand's sign-up page, or by the Account's staff at Account scope; to put an existing Sub-account on a plan, use client-plans.assign from Account scope.",
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { host: true, token: () => null, mayCall: ['brands.list', SUBSCRIPTION_PAGE] },
    includes: [SUBSCRIPTION_PAGE],
    tables: ['plan_signups'],
    actionClass: 'compensatable',
    spends: { estimate: () => ({ amountMicros: 0, currency: 'USD', description: 'The first payment goes to the Brand, not the caller.' }) },
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ clientPlanId: EXAMPLE_ID, businessName: 'Dunmore', email: 'owner@dunmore.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const visitor = context.tenant.principal.kind === 'visitor';
      const plan = await planOnSale(context, input.clientPlanId);
      const found = input.couponCode === undefined ? undefined : plan.coupons.find((c) => c.code.toLowerCase() === input.couponCode?.toLowerCase());
      if (input.couponCode !== undefined && !found) throw invalid('couponCode', `There is no coupon ${input.couponCode} on this plan.`);
      const { paymentAccountId, appHost } = await brandPaymentAccount(context, plan.brandId);
      if (paymentAccountId === null) throw noPageToPay(context, null);
      const address = visitor ? (context.clientAddress ?? null) : null;
      const openedFrom = address === null ? null : createHash('sha256').update(`plan-signup\n${address}`, 'utf8').digest('hex');
      if (visitor) await signupAllowed(db, plan.brandId, openedFrom);
      const checkoutId = randomUUID();
      const signupId = uuidv7();
      const created = await db.query<{ checkout_terms: SignupTerms }>(
        `INSERT INTO plan_signups (account_id, id, client_plan_id, business_name, email, coupon_code, checkout_id, payment_account_id, opened_from, checkout_plan_version)
         VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING checkout_terms`,
        [signupId, plan.id, input.businessName, input.email.toLowerCase(), found?.code ?? null, checkoutId, paymentAccountId, openedFrom, plan.version],
      );
      const terms = created.rows[0]?.checkout_terms;
      if (!terms) throw new Error('The signup is missing its checkout terms.');
      const coupon = terms.coupons[0];
      if (input.couponCode !== undefined && !coupon) throw invalid('couponCode', `There is no coupon ${input.couponCode} on this plan.`);
      const quantity = seatsCharged(terms, terms.seats, 0);
      const { regularTotal, recurringTotal } = recurringAmounts(terms.price, quantity, coupon);
      const firstPeriod = terms.trialDays > 0 ? 0 : recurringTotal.amountMicros;
      const amountDue = { ...regularTotal, amountMicros: firstPeriod + (terms.setupFee?.amountMicros ?? 0) };
      const renewal = {
        name: terms.name,
        interval: terms.interval,
        regularTotal,
        recurringTotal,
        seats: terms.perSeat ? { quantity, unitPrice: terms.price } : null,
        trialDays: terms.trialDays,
        setupFee: terms.setupFee,
        coupon: coupon ? { code: coupon.code, months: coupon.months } : null,
      };
      context.activity.event({ type: 'client-plans.signup.started', schemaVersion: 1, subAccountId: null, data: { signupId, clientPlanId: plan.id, checkoutId } });
      const page = await providerPage(context, {
        paymentAccountId,
        reference: { kind: 'checkout', id: checkoutId },
        name: terms.name,
        price: terms.price,
        quantity,
        interval: terms.interval,
        trialDays: terms.trialDays,
        setupFee: terms.setupFee,
        firstChargeAt: null,
        coupon,
        email: input.email.toLowerCase(),
        returnUrl: `https://${appHost}/`,
      });
      return { checkoutId, checkoutUrl: pageOrRefuse(context, page, paymentAccountId), amountDue, renewal, paymentAccountId, signupId };
    },
  });

  const signupPage = accountTool({
    name: 'client-plans.signup-page.get',
    forAgencies: true,
    title: "Check a Client plan's sign-up link",
    description:
      "For a Brand's sign-up page: whether its Client plan can be bought there now (valid), or not (gone: no such plan, deleted, another Brand's, or the Brand takes no payments online). It says nothing else about the plan, and changes nothing; client-plans.checkout buys it.",
    input: z.object({ clientPlanId: Id }),
    output: z.object({ status: z.enum(['valid', 'gone']) }),
    scope: 'either',
    principals: [...PRINCIPALS, 'visitor'],
    visitor: { host: true, token: () => null, mayCall: ['brands.list'] },
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ clientPlanId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const gone = { status: 'gone' as const };
      let plan: PlanRow;
      try {
        plan = await planOnSale(context, input.clientPlanId);
      } catch (error) {
        if (error instanceof ToolError && error.body.code === 'not_found') return gone;
        throw error;
      }
      try {
        if ((await brandPaymentAccount(context, plan.brandId)).paymentAccountId === null) return gone;
      } catch (error) {
        if (error instanceof ToolError && error.body.code === 'not_found') return gone;
        throw error;
      }
      return { status: 'valid' as const };
    },
  });

  const approve = accountTool({
    name: SIGNUP_APPROVE,
    forAgencies: true,
    calls: ['snapshots.apply', 'users.invite'],
    title: 'Approve a sign-up',
    description: "Approves a paid sign-up for a plan that asks for approval, which creates its Sub-account in the Brand on the plan, applies the plan's Snapshot and invites its first User.",
    input: z.object({ signupId: Id }),
    output: Client,
    tables: ['plan_signups', 'sub_accounts', 'client_settings', 'plan_subscriptions'],
    actionClass: 'reversible',
    permission: { module: 'client-plans', action: 'edit' },
    examples: [{ signupId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const signup = await lockedSignup(db, 'id', input.signupId);
      if (!signup) throw notFound();
      if (signup.paid_at === null) throw invalid('signupId', 'This sign-up is not paid yet.');
      if (signup.sub_account_id !== null) return kept(context, clientOut(await loadClient(db, signup.sub_account_id, { trash: true })));
      const plan = await subscribersPlan(db, signup.client_plan_id);
      if (!plan.approveSignups) throw invalid('signupId', `'${plan.name}' asks no approval: its sign-ups are set up on their own.`);
      const { client } = await completeSignup(context, signup, { setUp: true });
      await db.query('UPDATE plan_signups SET set_up_at = now(), version = version + 1 WHERE account_id = tenancy.account_id() AND id = $1', [signup.id]);
      context.activity.event({ type: 'client-plans.signup.set-up', schemaVersion: 1, subAccountId: null, data: { signupId: signup.id, attentionResolved: signupAttentionKey(signup.id) } });
      return client;
    },
  });

  const setUp = accountTool({
    name: SIGNUP_SET_UP,
    calls: ['snapshots.apply', 'users.invite'],
    title: "Set up a paid sign-up's Sub-account",
    description:
      "For the platform's job after a paid sign-up of a plan that asks no approval, acting as the plan's Account workflow principal with the Role of whoever set the plan up: makes the Sub-account (for a plan with a Snapshot, which loads into it first), loads the Snapshot and invites the client as its Admin. A right that Role lacks is raised in Needs attention for an Admin. Each sign-up is set up once.",
    input: z.object({ signupId: Id }),
    output: z.object({ subAccountId: Id.nullable(), done: z.boolean() }),
    principals: ['workflow'],
    tables: ['plan_signups', 'plan_subscriptions'],
    actionClass: 'irreversible',
    undo: { none: 'A Sub-account set up stays; its Snapshot and invitation are undone from their own Activity log entries.' },
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ signupId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const signup = await lockedSignup(db, 'id', input.signupId);
      if (!signup || signup.paid_at === null || context.tenant.principal.id !== planPrincipalId(signup.client_plan_id)) throw notFound();
      if (signup.set_up_at !== null) return kept(context, { subAccountId: signup.sub_account_id, done: true });
      const plan = await subscribersPlan(db, signup.client_plan_id);
      const refused: string[] = [];
      let subAccountId = signup.sub_account_id;
      if (subAccountId === null) {
        const may = await one<{ ok: boolean }>(db, "SELECT tenancy.caller_may('clients', 'create') AS ok");
        if (may?.ok === true) subAccountId = (await completeSignup(context, signup, { setUp: false })).client.id;
        else refused.push('create in Clients');
      }
      if (subAccountId !== null) for (const error of await setUpSignup(context, signup, plan, subAccountId)) refused.push(error.message);
      if (refused.length > 0) {
        context.activity.event({
          type: 'client-plans.signup.not-set-up',
          schemaVersion: 1,
          subAccountId: null,
          data: {
            signupId: signup.id,
            attention: signupAttention(signup, plan.name, `The Role of whoever set up '${plan.name}' does not allow it: ${refused.join('; ')}. An Admin saves the plan again, then finishes ${signup.business_name} by hand.`, false),
          },
        });
      } else {
        context.activity.event({ type: 'client-plans.signup.set-up', schemaVersion: 1, subAccountId: null, data: { signupId: signup.id, attentionResolved: signupAttentionKey(signup.id) } });
      }
      await db.query('UPDATE plan_signups SET set_up_at = now(), version = version + 1 WHERE account_id = tenancy.account_id() AND id = $1', [signup.id]);
      return { subAccountId, done: refused.length === 0 };
    },
  });

  const stuck = accountTool({
    name: 'client-plans.signups.stuck',
    forAgencies: true,
    title: "Report a paid sign-up that could not be set up",
    description:
      "For the platform's job only: a paid sign-up whose set-up was refused before it ran is raised in Needs attention for an Admin, naming the plan and the client, with a retry. Its payment stays recorded.",
    input: z.object({ signupId: Id, reason: z.string().max(500) }),
    output: z.object({ raised: z.boolean() }),
    principals: ['system'],
    tables: ['plan_signups'],
    actionClass: 'irreversible',
    undo: { none: 'A Needs attention item goes when the sign-up is set up.' },
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ signupId: EXAMPLE_ID, reason: "The Role of whoever set up this plan was deleted." }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const signup = await lockedSignup(db, 'id', input.signupId);
      if (!signup || signup.paid_at === null || signup.set_up_at !== null) return kept(context, { raised: false });
      const plan = await one<{ name: string }>(db, 'SELECT name FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1', [signup.client_plan_id]);
      context.activity.event({
        type: 'client-plans.signup.stuck',
        schemaVersion: 1,
        subAccountId: null,
        data: {
          signupId: signup.id,
          reason: input.reason,
          attention: signupAttention(
            signup,
            plan?.name ?? 'its plan',
            `${signup.business_name} (${signup.email}) paid, and nothing was set up: ${input.reason} The payment is kept. Give the plan a set-up Role by saving it again as an Admin, or retry once that Role is fixed.`,
            true,
          ),
        },
      });
      return { raised: true };
    },
  });

  const retry = accountTool({
    name: 'client-plans.signups.retry',
    forAgencies: true,
    title: "Set up a paid sign-up again",
    description: "Runs a paid sign-up's set-up again, as the Client plan with the Role of whoever set it up: for one that was refused or stopped part-way and is not set up yet.",
    input: z.object({ signupId: Id }),
    output: z.object({ queued: z.boolean() }),
    tables: ['plan_signups'],
    actionClass: 'irreversible',
    undo: { none: 'The set-up runs as the plan; what it makes is undone from its own entries.' },
    permission: { module: 'client-plans', action: 'edit' },
    examples: [{ signupId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const signup = await lockedSignup(db, 'id', input.signupId);
      if (!signup) throw notFound();
      if (signup.paid_at === null) throw invalid('signupId', 'This sign-up is not paid yet.');
      if (signup.set_up_at !== null) return kept(context, { queued: false });
      const plan = await subscribersPlan(db, signup.client_plan_id);
      if (plan.approveSignups) throw invalid('signupId', `'${plan.name}' asks for approval: approve the sign-up with client-plans.signups.approve.`);
      const may = await one<{ ok: boolean }>(db, "SELECT account_plan_role_may($1, 'client-plans', 'view') AS ok", [plan.id]);
      if (may?.ok !== true) {
        context.activity.event({
          type: 'client-plans.signup.stuck',
          schemaVersion: 1,
          subAccountId: null,
          data: {
            signupId: signup.id,
            attention: signupAttention(
              signup,
              plan.name,
              `${signup.business_name} (${signup.email}) paid, and nothing was set up: '${plan.name}' has no set-up Role that may view Client plans. The payment is kept. Save the plan again as an Admin, which sets it up.`,
              true,
            ),
          },
        });
        return { queued: false };
      }
      queueSetUp(context, signup);
      return { queued: true };
    },
  });

  const assign = accountTool({
    name: 'client-plans.assign',
    forAgencies: true,
    title: 'Put a Sub-account on a Client plan',
    description:
      "Puts an existing Sub-account on a plan of its Brand, awaiting payment. It answers the address of the payment provider's own page for the subscription (paymentRequestUrl) for the caller to pass on to the client: nothing is sent to the client and nothing is charged by this call. The plan applies once the provider reports the payment.",
    input: z.object({ subAccountId: Id, clientPlanId: Id, couponCode: z.string().optional() }),
    output: z.object({ subscription: Subscription, paymentRequestUrl: z.url() }),
    includes: [SUBSCRIPTION_PAGE],
    tables: ['plan_subscriptions'],
    actionClass: 'reversible',
    permission: { module: 'client-plans', action: 'edit' },
    examples: [{ subAccountId: EXAMPLE_ID, clientPlanId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const client = await loadClient(db, input.subAccountId, { lock: true });
      const plan = await loadPlan(db, input.clientPlanId);
      if (plan.brandId !== client.brandId) throw invalid('clientPlanId', "Only the plans of the Sub-account's own Brand apply to it.");
      const found = input.couponCode === undefined ? undefined : plan.coupons.find((c) => c.code.toLowerCase() === input.couponCode?.toLowerCase());
      if (input.couponCode !== undefined && !found) throw invalid('couponCode', `There is no coupon ${input.couponCode} on this plan.`);
      const current = await currentSubscription(db, client.id, true);
      if (current && current.status !== 'cancelling' && current.clientPlanId === plan.id && (found === undefined || found.code === current.coupon?.code)) {
        const { appHost } = await brandPaymentAccount(context, plan.brandId);
        let page: string | null = null;
        if (current.status === 'awaiting-payment') {
          const prices = current.coupon?.prices;
          if (current.coupon && !prices?.offer) throw invalid('couponCode', 'The terms of the coupon on this unpaid assignment could not be verified. Use its original payment link.');
          const quantity = seatsCharged(plan, current.seats, plan.perSeat ? await usersOf(db, current.subAccountId) : 0);
          page = await assignedPage(context, { ...plan, price: prices?.base ?? current.price }, current.id, current.paymentAccountId, prices?.offer, appHost, quantity);
        }
        return kept(context, { subscription: subOut({ ...subState(current), id: current.id, version: current.version }), paymentRequestUrl: current.status === 'awaiting-payment' ? pageOrRefuse(context, page, current.paymentAccountId) : `https://${appHost}/pay/${current.id}` });
      }
      if (current && current.status !== 'cancelling') throw invalid('subAccountId', `${client.name} is already on a plan; change it with client-plans.change.`);
      const { paymentAccountId, appHost } = await brandPaymentAccount(context, plan.brandId);
      if (paymentAccountId === null) throw invalid('clientPlanId', "The plan's Brand has no Payment account to take payments yet; choose one first.");
      if (current) {
        const ended = { ...subState(current), status: 'ended' as const, cancelAt: current.cancelAt ?? new Date(context.now()).toISOString() };
        logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: ended, version: await writeSubscription(db, current.id, ended) });
      }
      const id = uuidv7();
      const state: SubscriptionState = {
        subAccountId: client.id,
        clientPlanId: plan.id,
        status: 'awaiting-payment',
        price: discounted(plan.price, found),
        overridePrice: null,
        seats: plan.seats,
        seatsAtRenewal: null,
        paymentAccountId,
        currentPeriodEnd: null,
        cancelAt: null,
        coupon: subscriptionCoupon(plan.price, found),
      };
      const version = await writeSubscription(db, id, state);
      logSubscription(context, id, null, { state, version });
      const page = await assignedPage(context, plan, id, paymentAccountId, found, appHost, (await providerTerms(db, plan, state)).quantity);
      return { subscription: subOut({ ...state, id, version }), paymentRequestUrl: pageOrRefuse(context, page, paymentAccountId) };
    },
  });

  const change = accountTool({
    name: 'client-plans.change',
    forAgencies: true,
    title: "Change a Sub-account's Client plan",
    description:
      "Moves a Sub-account to another plan of its Brand from now, charging or crediting the proration: what is left of the period paid, at the new plan's price less the old one's. The payment provider that runs its subscription charges a dearer plan's difference at once, and keeps a cheaper one's as a credit off the next charges. In a trial nothing was paid, so nothing is prorated and the new plan's price is charged from the trial's end. A downgrade switches off the modules the new plan lacks and keeps their data.",
    input: z.object({ subAccountId: Id, clientPlanId: Id }),
    output: z.object({ subscription: Subscription, proration: Money, switchedOff: z.array(z.string()) }),
    tables: ['plan_subscriptions', 'client_settings'],
    actionClass: 'compensatable',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'client-plans', action: 'edit' },
    includes: [SUBSCRIPTION_CHANGE],
    examples: [{ subAccountId: EXAMPLE_ID, clientPlanId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const client = await loadClient(db, input.subAccountId, { lock: true });
      const plan = await loadPlan(db, input.clientPlanId);
      if (plan.brandId !== client.brandId) throw invalid('clientPlanId', "The Sub-account can use only its own Brand's plans.");
      const current = await currentSubscription(db, client.id, true);
      if (!current || !['active', 'trialing', 'past-due'].includes(current.status)) throw invalid('subAccountId', `${client.name} is on no plan.`);
      if (current.clientPlanId === plan.id) {
        return kept(context, { subscription: subOut({ ...subState(current), id: current.id, version: current.version }), proration: { amountMicros: 0, currency: plan.price.currency }, switchedOff: [] });
      }
      const old = await subscribersPlan(db, current.clientPlanId);
      const left = periodLeft(current, old.interval, context.now());
      const proration = { amountMicros: Math.round((monthlyMicros(plan.price, plan.interval) - monthlyMicros(current.price, old.interval)) * (left ?? 0)), currency: plan.price.currency };
      const before = await featuresOf(db, client);
      const coupon = current.coupon ? { ...current.coupon, prices: { base: plan.price, discounted: plan.price } } : null;
      const next: SubscriptionState = { ...subState(current), clientPlanId: plan.id, price: plan.price, seats: plan.seats, overridePrice: null, coupon };
      const version = await writeSubscription(db, current.id, next);
      logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: next, version });
      const after = await featuresOf(db, { ...client, clientPlanId: plan.id });
      const switchedOff = after.filter((f) => !f.on && before.find((b) => b.module === f.module)?.on).map((f) => f.module);
      if (proration.amountMicros !== 0) {
        context.activity.event({ type: 'client-plans.proration', schemaVersion: 1, subAccountId: client.id, data: { subscriptionId: current.id, ...proration } });
      }
      const terms = await providerTerms(db, plan, next);
      await changeAtProvider(context, current.paymentAccountId, await providerReferences(db, { ...next, id: current.id }), { ...terms, from: left === null ? 'renewal' : 'now' }, {
        charges: chargedFor(await providerTerms(db, old, current), terms, left),
        held: heldPlan(current, client.name),
      });
      return { subscription: subOut({ ...next, id: current.id, version }), proration, switchedOff };
    },
  });

  const override = accountTool({
    name: 'client-plans.price-override.set',
    forAgencies: true,
    title: 'Give one Sub-account its own price',
    description:
      "A special price for one Sub-account's subscription from its next renewal (each seat's, on a plan priced per seat; a coupon still running comes off it); null clears it. The payment provider that runs the subscription charges it from then.",
    input: z.object({ subAccountId: Id, price: Money.nullable() }),
    output: Subscription,
    tables: ['plan_subscriptions'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'client-plans', action: 'edit' },
    includes: [SUBSCRIPTION_CHANGE],
    examples: [{ subAccountId: EXAMPLE_ID, price: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const client = await loadClient(db, input.subAccountId);
      const current = await currentSubscription(db, input.subAccountId, true);
      if (!current) throw notFound();
      if (input.price) {
        requireMoney(input.price, 'price');
        if (input.price.currency !== current.price.currency) throw invalid('price.currency', `The subscription is charged in ${current.price.currency}.`);
      }
      if (sameOverride(current.overridePrice, input.price)) return kept(context, subOut({ ...subState(current), id: current.id, version: current.version }));
      const next: SubscriptionState = { ...subState(current), overridePrice: input.price };
      const version = await writeSubscription(db, current.id, next);
      logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: next, version });
      await setOverrideAtRenewal(context, { ...next, id: current.id }, client.name);
      return subOut({ ...next, id: current.id, version });
    },
  });

  const restart = accountTool({
    name: 'client-plans.restart',
    forAgencies: true,
    title: "Restart a business’s Client plan",
    description: "Resumes the named subscription before its cancellation takes effect, without a new checkout or a charge. Once its cancellation paused this business, opens a payment page for a fresh subscription in the same workspace. It stays paused until its provider confirms payment.",
    scope: 'either',
    input: z.object({ subAccountId: Id, subscriptionId: Id }),
    output: z.object({ subscription: Subscription, paymentRequestUrl: bearerText(z.url()).nullable() }),
    notShownOnce: ['paymentRequestUrl'],
    tables: ['plan_subscriptions'],
    actionClass: 'compensatable',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'client-plans', action: 'view' },
    includes: [SUBSCRIPTION_RESUME, SUBSCRIPTION_PAGE, 'payments.subscription-checkouts.expired', 'brands.theme.get', PERIOD_END_PLAN_TOOL],
    examples: [{ subAccountId: EXAMPLE_ID, subscriptionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (context.tenant.subAccountId !== null && context.tenant.subAccountId !== input.subAccountId) throw notFound();
      const client = await loadClient(db, input.subAccountId, { lock: true });
      const current = await currentSubscription(db, client.id, true);
      const ended = client.pausedAt === null ? null : await restartableEndedSubscription(db, client);
      if (client.pausedAt !== null && !ended) throw forbidden('This business was paused separately from its Client plan.');
      const requested = await restartHistory(db, client.id, input.subscriptionId);
      if (!requested) throw notFound();
      if (!(await canManageClientSubscription(context, db, input.subscriptionId))) throw forbidden('Only an authorized manager of this Client plan can restart it.');
      const history = current ? await restartHistory(db, client.id, current.id) : undefined;
      if (current && current.id !== input.subscriptionId && history?.restart_from_id !== input.subscriptionId && history?.restart_pause_id !== input.subscriptionId) throw notFound();
      if (ended) {
        if (current) {
          if (current.status !== 'awaiting-payment' || history?.restart_pause_id !== ended.id || !history.restart_checkout_url) throw notFound();
          let expired = false;
          if (history.restart_page_id && history.restart_page_check_at && history.restart_page_check_at.getTime() <= context.now()) {
            const checked = await context.tools.call('payments.subscription-checkouts.expired', { paymentAccountId: current.paymentAccountId,
              reference: { kind: 'subscription', id: current.id }, pageId: history.restart_page_id });
            if (!checked.ok) throw new ToolError(checked.error);
            expired = (checked.data as { expired: boolean }).expired;
          }
          if (!expired) return kept(context, { subscription: subOut(current), paymentRequestUrl: history.restart_checkout_url });
          const closed = { ...subState(current), status: 'ended' as const, cancelAt: new Date(context.now()).toISOString() };
          const version = await writeSubscription(db, current.id, closed);
          logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: closed, version });
        }
        if (input.subscriptionId !== ended.id && requested.restart_pause_id !== ended.id) throw notFound();
        const room = await one<{ available: boolean }>(db, 'SELECT account_room_for_restart($1) AS available', [client.id]);
        if (!room?.available) throw invalid('subAccountId', 'The Account’s Plan has no room to reopen this business.');
        const plan = await loadPlan(db, ended.clientPlanId);
        if (plan.brandId !== client.brandId) throw notFound();
        const attempt = await one<{ id: string }>(db, `SELECT id FROM plan_subscriptions p
          WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND restart_pause_id = $2
            AND NOT EXISTS (SELECT 1 FROM plan_subscriptions n WHERE n.account_id = p.account_id AND n.sub_account_id = p.sub_account_id AND n.restart_from_id = p.id)
          LIMIT 1`, [client.id, ended.id]);
        const from = attempt?.id ?? ended.id;
        const id = stableId('client-plan-restart', context.tenant.accountId, client.id, from);
        const terms = await providerTerms(db, plan, { ...ended, price: ended.overridePrice ?? plan.price, coupon: null });
        const place = context.tenant.subAccountId === null ? { subAccountId: client.id } : {};
        const theme = await context.tools.call('brands.theme.get', {}, place);
        if (!theme.ok) throw new ToolError(theme.error);
        const host = (theme.data as { appHost: string }).appHost;
        const quote = await keepRestartQuote(restartQuotePool, context.tenant.accountId, client.id, id, {
          ...terms, seats: ended.seatsAtRenewal ?? ended.seats, paymentAccountId: ended.paymentAccountId, returnUrl: `https://${host}/s/${client.id}/settings/billing`,
        });
        const page = await providerPageOn(context, { name: quote.name, price: quote.price, quantity: quote.quantity, interval: quote.interval,
          paymentAccountId: quote.paymentAccountId, reference: { kind: 'subscription', id }, fixedReference: true,
          setupFee: null, trialDays: 0, firstChargeAt: null, coupon: undefined, email: null, returnUrl: quote.returnUrl });
        const url = pageOrRefuse(context, page.url, ended.paymentAccountId);
        const next: SubscriptionState = { ...subState(ended), status: 'awaiting-payment', currentPeriodEnd: null, cancelAt: null,
          seats: quote.seats, paymentAccountId: quote.paymentAccountId, seatsAtRenewal: null, price: quote.price, overridePrice: null, coupon: null };
        const origin = (await restartHistory(db, client.id, ended.id))?.restart_origin_id ?? ended.id;
        const version = await writeSubscription(db, id, next, { restart: { from, origin, pause: ended.id, url, quote, pageId: page.pageId ?? null, checkAt: new Date(context.now() + DAY_MS).toISOString() } });
        logSubscription(context, id, null, { state: next, version });
        return { subscription: subOut({ ...next, id, version }), paymentRequestUrl: url };
      }
      if (!current) throw notFound();
      if (current.status !== 'cancelling') {
        if (current.status === 'awaiting-payment') throw invalid('subscriptionId', 'This Client plan is still awaiting its first payment.');
        return kept(context, { subscription: subOut(current), paymentRequestUrl: null });
      }
      if (!current.cancelAt || Date.parse(current.cancelAt) <= context.now()) throw invalid('subscriptionId', 'The paid period has ended.');
      const previous = await one<{ status: 'trialing' | 'active' | 'past-due' }>(db,
        `SELECT before->>'status' AS status FROM activity_log_lines
          WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND record_kind = 'plan-subscription' AND record_id = $2
            AND after->>'status' = 'cancelling' AND before->>'status' IN ('trialing','active','past-due')
            AND (after->>'cancelAt')::timestamptz = $3
          ORDER BY version_after DESC LIMIT 1`, [client.id, current.id, current.cancelAt]);
      if (!previous) throw invalid('subscriptionId', 'The state before cancellation could not be verified.');
      const resumed = await resumeAtProvider(context, current.paymentAccountId, await providerReferences(db, current));
      if (resumed !== true) throw invalid('subscriptionId', 'The payment provider could not confirm that this subscription will renew.');
      const next: SubscriptionState = { ...subState(current), status: previous.status, cancelAt: null };
      const version = await writeSubscription(db, current.id, next);
      logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: next, version });
      if (next.status === 'trialing') {
        const planned = await context.tools.call(PERIOD_END_PLAN_TOOL, { subscriptionId: current.id }, context.tenant.subAccountId === null ? { subAccountId: client.id } : {});
        if (!planned.ok) throw new ToolError(planned.error);
      }
      return { subscription: subOut({ ...next, id: current.id, version }), paymentRequestUrl: null };
    },
  });

  const subscription = accountTool({
    name: 'client-plans.subscription.get',
    forAgencies: true,
    title: "Read this business's Client plan subscription",
    description: "Use this to see the recurring Client plan price, term, status and cancellation date for the current Sub-account. It names the subscription the caller may restart or keep, and says whether they may cancel it.",
    input: z.object({}),
    output: z.object({ subscription: z.object({
      id: Id, planName: z.string(), interval: Interval, unitPrice: Money, renewalSeatPrice: Money.nullable(), recurringTotal: Money.nullable(), quantity: z.number().int(), perSeat: z.boolean(),
      status: Subscription.shape.status, currentPeriodEnd: Subscription.shape.currentPeriodEnd, cancelAt: Subscription.shape.cancelAt,
      canCancel: z.boolean(), restartSubscriptionId: Id.nullable(),
    }).nullable() }),
    scope: 'sub-account',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const id = context.tenant.subAccountId;
      if (id === null) throw notFound();
      const db = dbOf(context);
      const client = await loadClient(db, id);
      const current = await currentSubscription(db, id);
      const paused = client.pausedAt !== null;
      const ended = paused ? await restartableEndedSubscription(db, client) : null;
      if (paused && (!ended || (current && !(await isPendingRestart(db, current.id, ended.id))))) {
        throw forbidden('Billing recovery is unavailable for this paused business.');
      }
      const shown = current ?? ended;
      if (!shown) return { subscription: null };
      const mayManage = await canManageClientSubscription(context, db, ended?.id ?? shown.id);
      if (paused && !mayManage) throw forbidden('Only a manager of the subscription can open billing in this paused business.');
      const plan = await subscribersPlan(db, shown.clientPlanId);
      const quote = shown.status === 'awaiting-payment' ? (await restartHistory(db, id, shown.id))?.restart_quote : null;
      const quantity = quote?.quantity ?? (plan.perSeat ? seatsCharged(plan, shown.seatsAtRenewal ?? shown.seats, await usersOf(db, id)) : 1);
      const gross = quote?.price ?? shown.overridePrice ?? (shown.coupon ? shown.coupon.prices?.base ?? null : shown.price);
      const recurringTotal = quote ? recurringAmounts(quote.price, quantity).regularTotal : businessRecurringTotal(shown, quantity, gross);
      const stillCancelling = shown.status === 'cancelling' && shown.cancelAt !== null && Date.parse(shown.cancelAt) > context.now();
      const restartId = ended && (!plan.offSale || current !== null) ? ended.id : stillCancelling ? shown.id : null;
      return { subscription: {
        id: shown.id, planName: quote?.name ?? plan.name, interval: quote?.interval ?? plan.interval, unitPrice: subOut(shown).price, renewalSeatPrice: plan.perSeat ? gross : null, recurringTotal, quantity, perSeat: plan.perSeat,
        status: shown.status, currentPeriodEnd: shown.currentPeriodEnd, cancelAt: shown.cancelAt,
        canCancel: mayManage && !paused && shown.status !== 'cancelling', restartSubscriptionId: mayManage ? restartId : null,
      } };
    },
  });

  const cancel = accountTool({
    name: 'client-plans.cancel',
    forAgencies: true,
    title: "Cancel a Sub-account's Client plan",
    description:
      "Ends the subscription at the period's end, then pauses the Sub-account; nothing is deleted. Undone before that end, it renews as before, at the payment provider that runs it too; one not paid yet ends at once, and that cannot be undone. Account staff with billing access, the business Owner, or the verified purchaser may cancel.",
    input: z.object({ subAccountId: Id, subscriptionId: Id.optional().describe('The subscription the person confirmed, when known.') }),
    output: Subscription,
    scope: 'either',
    tables: ['plan_subscriptions', 'client_settings'],
    actionClass: 'reversible',
    permission: { module: 'client-plans', action: 'view' },
    includes: [SUBSCRIPTION_END],
    examples: [{ subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const sub = context.tenant.subAccountId;
      if (sub !== null && sub !== input.subAccountId) throw notFound();
      const client = await loadClient(db, input.subAccountId, { lock: true });
      const current = await currentSubscription(db, client.id, true);
      if (!(await canManageClientSubscription(context, db, current?.id ?? null))) {
        throw forbidden(`Only the Account's staff who may ${rightInWords('client-plans', 'edit')}, the Sub-account's Owner, or its verified purchaser may cancel this Client plan.`);
      }
      if (!current) throw invalid('subAccountId', `${client.name} is on no plan.`);
      if (input.subscriptionId !== undefined && current.id !== input.subscriptionId) throw invalid('subscriptionId', 'This subscription changed. Read the current plan before cancelling.');
      if (current.status === 'cancelling') return kept(context, subOut({ ...subState(current), id: current.id, version: current.version }));
      const ending = current.status === 'awaiting-payment' || current.currentPeriodEnd === null;
      const next: SubscriptionState = ending
        ? { ...subState(current), status: 'ended', cancelAt: new Date(context.now()).toISOString() }
        : { ...subState(current), status: 'cancelling', cancelAt: current.currentPeriodEnd };
      const version = await writeSubscription(db, current.id, next);
      logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: next, version });
      await endAtProvider(context, current.paymentAccountId, await providerReferences(db, current), !ending);
      if (!ending) {
        const planned = await context.tools.call(PERIOD_END_PLAN_TOOL, { subscriptionId: current.id }, sub === null ? { subAccountId: client.id } : {});
        if (!planned.ok) throw new ToolError(planned.error);
      }
      if (ending && current.status !== 'awaiting-payment' && client.pausedAt === null) {
        const paused = { ...stateOf(client), pausedAt: new Date(context.now()).toISOString() };
        const v = await writeClient(db, client.id, paused);
        logClient(context, client.id, { state: stateOf(client), version: client.version }, { state: paused, version: v });
      }
      return subOut({ ...next, id: current.id, version });
    },
  });

  const list = accountTool({
    name: 'client-plans.list',
    forAgencies: true,
    title: "List the Account's Client plans",
    description: "The Client plans the Account's Brands sell, oldest first, with their prices, trials, seats, limits, modules, Snapshot and coupons. brandId narrows them to one Brand's.",
    input: z.object({ brandId: Id.optional() }),
    output: z.object({ plans: z.array(ClientPlan) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    examples: [{}, { brandId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const plans = await listPlans(dbOf(context));
      return { plans: plans.filter((p) => input.brandId === undefined || p.brandId === input.brandId).map(planOut) };
    },
  });

  const seats = accountTool({
    name: 'client-plans.seats.get',
    title: "Read a Sub-account's seats and limits",
    description:
      "A Sub-account's plan, subscription, Users and Contacts in use against its limits, and its modules switched on or off. From a Sub-account session the id may be left out.",
    input: z.object({ subAccountId: Id.optional() }),
    output: z.object({
      subAccountId: Id,
      clientPlanId: Id.nullable(),
      subscription: Subscription.nullable(),
      users: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
      contacts: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
      seatsAtRenewal: z.number().int().nullable(),
      seatPrice: StaffSeatPrice,
      features: z.array(FeatureSwitch),
    }),
    scope: 'either',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ subAccountId: EXAMPLE_ID }, {}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const id = input.subAccountId ?? context.tenant.subAccountId;
      if (id === null) throw invalid('subAccountId', 'Name the Sub-account.');
      if (context.tenant.subAccountId !== null && context.tenant.subAccountId !== id) throw notFound();
      const client = await loadClient(db, id);
      const current = await currentSubscription(db, id);
      const applies = current && current.status !== 'awaiting-payment' ? current : null;
      const plan = applies ? await subscribersPlan(db, applies.clientPlanId) : null;
      const use = await seatUse(db, id);
      const projected = renewalHolders(use);
      const limits = limitsInForce(client.limits, planLimits(applies && plan ? { sub: applies, plan } : null));
      return {
        subAccountId: id,
        clientPlanId: applies?.clientPlanId ?? null,
        subscription: current ? subOut(current) : null,
        users: { used: use.users, limit: limits.users.inForce },
        contacts: { used: await contactsOf(db, id), limit: limits.contacts.inForce },
        seatsAtRenewal: applies?.seatsAtRenewal ?? (plan?.perSeat === true && projected !== applies?.seats ? projected : null),
        seatPrice: await extraSeatPrice(db, plan, applies),
        features: await featuresOf(db, client),
      };
    },
  });

  const seatQuote = accountTool({
    name: 'client-plans.seats.quote',
    title: 'Read the price of inviting one staff User',
    description: "The extra recurring price of inviting one User to this Sub-account now, or none when the invitation uses an included seat. A staff manager can check before inviting someone.",
    input: z.object({}),
    output: z.object({ seatPrice: StaffSeatPrice }),
    scope: 'sub-account',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'users', action: 'manage-settings' },
    examples: [{}],
    handler: async (_input, context) => {
      const id = context.tenant.subAccountId;
      if (id === null) throw notFound();
      const db = dbOf(context);
      const current = await currentSubscription(db, id);
      const plan = current ? await subscribersPlan(db, current.clientPlanId) : null;
      return { seatPrice: await extraSeatPrice(db, plan, current) };
    },
  });

  const move = accountTool({
    name: 'client-plans.subscriptions.move',
    forAgencies: true,
    title: 'Move subscriptions to another Payment account',
    description:
      "Moves running Client plan subscriptions to another of the Account's Payment accounts; past payments stay with the account that took them. A card is kept by the Payment account that took it, so where a payment provider runs the subscription, the old account stops charging at the end of the period paid (at once for one not paid up), and each client gives its card on the new account's page (paymentRequests), which charges nothing before then. A subscription set to end is not started again there.",
    input: z.object({ subscriptionIds: z.array(Id).min(1), paymentAccountId: Id }),
    output: z.object({ subscriptions: z.array(Subscription), paymentRequests: z.array(z.object({ subscriptionId: Id, url: z.url() })) }),
    tables: ['plan_subscriptions'],
    actionClass: 'compensatable',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'client-plans', action: 'manage-settings' },
    includes: [SUBSCRIPTION_END, SUBSCRIPTION_PAGE],
    examples: [{ subscriptionIds: [EXAMPLE_ID], paymentAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const found = await subscriptionsById(db, input.subscriptionIds);
      for (const id of input.subscriptionIds) if (!found.some((s) => s.id === id)) throw new ToolError({ code: 'not_found', message: `Subscription ${id} was not found.` });
      const listed = await context.tools.call('payments.accounts.list', {});
      const accounts = listed.ok ? (listed.data as { accounts: { id: string; subAccountId: string | null; canTakePayments: boolean }[] }).accounts : [];
      const target = accounts.find((a) => a.id === input.paymentAccountId && a.subAccountId === null);
      if (!target) throw notFound();
      if (!target.canTakePayments) throw invalid('paymentAccountId', `Payment account ${target.id} cannot take payments yet.`);
      const out = [];
      const moved: SubscriptionRow[] = [];
      for (const s of found) {
        if (s.paymentAccountId === input.paymentAccountId || s.status === 'ended') {
          out.push(subOut(s));
          continue;
        }
        const next = { ...subState(s), paymentAccountId: input.paymentAccountId };
        const version = await writeSubscription(db, s.id, next);
        logSubscription(context, s.id, { state: subState(s), version: s.version }, { state: next, version });
        out.push(subOut({ ...next, id: s.id, version }));
        moved.push(s);
      }
      if (!context.activity.recorded) return kept(context, { subscriptions: out, paymentRequests: [] });
      const paymentRequests = [];
      const hosts = new Map<string, string>();
      for (const s of moved) {
        const paidUp = (s.status === 'active' || s.status === 'trialing') && s.currentPeriodEnd !== null && Date.parse(s.currentPeriodEnd) > context.now();
        await endAtProvider(context, s.paymentAccountId, await providerReferences(db, s), paidUp || s.status === 'cancelling');
        if (s.status === 'cancelling') continue;
        const plan = await subscribersPlan(db, s.clientPlanId);
        const client = await loadClient(db, s.subAccountId, { trash: true });
        const appHost = hosts.get(client.brandId) ?? (await brandPaymentAccount(context, client.brandId)).appHost;
        hosts.set(client.brandId, appHost);
        const terms = await providerTerms(db, plan, s);
        const coupon = s.coupon === null ? undefined : plan.coupons.find((c) => c.code === s.coupon?.code);
        const url = await providerPage(context, {
          paymentAccountId: input.paymentAccountId,
          reference: { kind: 'subscription', id: s.id },
          ...terms,
          trialDays: 0,
          setupFee: s.status === 'awaiting-payment' ? plan.setupFee : null,
          firstChargeAt: paidUp ? s.currentPeriodEnd : null,
          coupon: coupon ? { ...coupon, months: s.coupon?.monthsLeft ?? coupon.months } : undefined,
          email: null,
          returnUrl: `https://${appHost}/`,
        });
        if (url !== null) paymentRequests.push({ subscriptionId: s.id, url });
      }
      return { subscriptions: out, paymentRequests };
    },
  });

  const revenue = accountTool({
    name: 'revenue.get',
    title: "Read the Account's recurring revenue",
    description:
      "One month that has started (YYYY-MM): monthly recurring revenue per currency (a yearly price counts a twelfth) from Client plans and resold products, the month's net payments, each line's movement and how it was worked out, trials, failed payments, refunds and cancellations, for Sub-accounts in reach.",
    input: z.object({ month: BoundedMonth }),
    output: z.object({
      month: z.string(),
      mrr: z.array(Money),
      net: z.array(Money),
      lines: z.array(z.object({ subAccountId: Id, source: z.enum(['client-plan', 'resale']), mrr: Money, movement: z.enum(['new', 'expanded', 'contracted', 'lost', 'steady']), how: z.string() })),
      trials: z.array(z.object({ subAccountId: Id })),
      failedPayments: z.array(z.object({ subAccountId: Id, amount: Money })),
      refunds: z.array(z.object({ subAccountId: Id, amount: Money })),
      cancellations: z.array(z.object({ subAccountId: Id, at: BoundedInstant })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ month: '2026-11' }],
    handler: async (input, context) => {
      const now = new Date(context.now()).toISOString().slice(0, 7);
      if (input.month > now) throw invalid('month', `${input.month} has not started yet.`);
      const db = dbOf(context);
      const subs = await allSubscriptions(db);
      const inReach = await findClients(db, subs.map((s) => s.subAccountId));
      const plans = new Map((await listPlans(db, true)).map((p) => [p.id, p]));
      const mrr = new Map<string, number>();
      const lines = [];
      const trials = [];
      const cancellations = [];
      for (const s of subs) {
        if (!inReach.has(s.subAccountId)) continue;
        const plan = plans.get(s.clientPlanId);
        if (s.status === 'trialing') trials.push({ subAccountId: s.subAccountId });
        if (s.cancelAt && s.status === 'cancelling') cancellations.push({ subAccountId: s.subAccountId, at: s.cancelAt });
        if (!plan || !['active', 'past-due', 'cancelling'].includes(s.status)) continue;
        const monthly = monthlyMicros(s.price, plan.interval);
        mrr.set(s.price.currency, (mrr.get(s.price.currency) ?? 0) + monthly);
        lines.push({
          subAccountId: s.subAccountId,
          source: 'client-plan' as const,
          mrr: { amountMicros: monthly, currency: s.price.currency },
          movement: 'steady' as const,
          how: plan.interval === 'year' ? `a twelfth of the yearly price of ${plan.name}` : `the monthly price of ${plan.name}`,
        });
      }
      const resale = await rows<{ sub_account_id: string; price: MoneyOut; status: string }>(
        db,
        "SELECT sub_account_id, price, status FROM resale_subscriptions WHERE account_id = tenancy.account_id() AND status IN ('active', 'past-due', 'cancelling')",
      );
      for (const r of resale) {
        mrr.set(r.price.currency, (mrr.get(r.price.currency) ?? 0) + r.price.amountMicros);
        lines.push({ subAccountId: r.sub_account_id, source: 'resale' as const, mrr: r.price, movement: 'steady' as const, how: 'the monthly price of a resold product' });
      }
      const net = new Map<string, number>();
      const from = `${input.month}-01`;
      const last = new Date(Date.UTC(Number(input.month.slice(0, 4)), Number(input.month.slice(5, 7)), 0)).toISOString().slice(0, 10);
      const txs = await context.tools.call('payments.transactions.list', { from, to: last, limit: 200 });
      if (txs.ok) {
        for (const t of (txs.data as { transactions: { kind: string; amount: MoneyOut }[] }).transactions) {
          if (t.kind === 'payout') continue;
          const sign = t.kind === 'refund' ? -1 : 1;
          net.set(t.amount.currency, (net.get(t.amount.currency) ?? 0) + sign * t.amount.amountMicros);
        }
      }
      const ledger = await rows<{ sub_account_id: string; kind: 'paid' | 'failed' | 'refunded'; amount_micros: string; currency: string }>(
        db,
        `SELECT sub_account_id, kind, amount_micros::text, currency FROM plan_payments
          WHERE account_id = tenancy.account_id() AND repeats_paid_receipt IS NULL AND subscription_kind = 'plan' AND kind IN ('paid', 'failed', 'refunded') AND at >= $1::date AND at < ($2::date + 1) ORDER BY at`,
        [from, last],
      );
      const failedPayments = [];
      const refunds = [];
      for (const p of ledger) {
        if (!inReach.has(p.sub_account_id)) continue;
        const amount = { amountMicros: Number(p.amount_micros), currency: p.currency };
        if (p.kind === 'failed') failedPayments.push({ subAccountId: p.sub_account_id, amount });
        else net.set(p.currency, (net.get(p.currency) ?? 0) + (p.kind === 'refunded' ? -1 : 1) * amount.amountMicros);
        if (p.kind === 'refunded') refunds.push({ subAccountId: p.sub_account_id, amount });
      }
      const money = (m: Map<string, number>) => [...m].map(([currency, amountMicros]) => ({ amountMicros, currency })).sort((a, b) => a.currency.localeCompare(b.currency));
      return { month: input.month, mrr: money(mrr), net: money(net), lines, trials, failedPayments, refunds, cancellations };
    },
  });

  const room = accountTool({
    name: PLAN_ROOM_CHECK,
    title: "Check the Sub-account's plan has room",
    description:
      "Whether the Sub-account's limit in force allows one more User or one more Contact, and if not, a message naming the limit and who set it. The limit in force is the Sub-account's own (clients.limits.set), else its Client plan's (its seats, its Contact limit), else none; Contacts are held to the Account's own Plan's limit too (billing.limits.check: Free's 1,000), whatever the Sub-account's limits give it, and past it the message says which Plan allows more. Restoring Contacts checks the same limit.",
    input: z.object({ kind: z.enum(['user', 'contact']) }),
    output: z.object({ left: z.number().int().nullable(), overLimit: z.boolean().optional(), message: z.string().nullable(), seatPrice: Money.nullable() }),
    scope: 'sub-account',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    nestedIn: ['users.invite', 'contacts.create', 'contacts.upsert', 'contacts.upsert.holders', 'contacts.import.start', 'contacts.restore', 'activity-log.undo'],
    includes: [ACCOUNT_PLAN_LIMIT],
    permission: { module: 'client-plans', action: 'view' },
    examples: [{ kind: 'user' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const id = context.tenant.subAccountId;
      const none = { left: null, message: null, seatPrice: null };
      if (id === null) return none;
      const client = await loadClient(db, id);
      const own = input.kind === 'user' ? client.limits.users : client.limits.contacts;
      const current = await currentSubscription(db, id);
      const plan = !current || current.status === 'awaiting-payment' || current.status === 'ended' ? null : await subscribersPlan(db, current.clientPlanId);
      if (input.kind === 'user') {
        const seatPrice = (await extraSeatPrice(db, plan, current))?.price ?? null;
        if (own === null) {
          if (!current || !plan || plan.perSeat || current.seats === null) return { ...none, seatPrice };
          await lockRoom(db, id, 'user');
          const use = await seatUse(db, id);
          return {
            left: Math.max(0, current.seats - use.users - use.waiting),
            message: `${client.name}'s plan '${plan.name}' has ${current.seats} seats, and all ${current.seats} are taken by its Users and the invitations still waiting. Remove a User or cancel an invitation, or move ${client.name} to a plan with more seats.`,
            seatPrice: null,
          };
        }
        await lockRoom(db, id, 'user');
        const use = await seatUse(db, id);
        return { left: Math.max(0, own - use.users - use.waiting), message: ownUsersMessage(await accountName(db), client.name, own), seatPrice };
      }
      const ours = await accountPlanLimit(context, 'contacts');
      const theirs = own ?? plan?.contactsLimit ?? null;
      if (theirs === null && ours.limit === null) return none;
      await lockRoom(db, id, 'contact');
      const held = await contactsOf(db, id);
      const caps: { left: number; message: string }[] = [];
      if (own !== null) caps.push({ left: own - held, message: ownContactsMessage(await accountName(db), client.name, own) });
      else if (plan && plan.contactsLimit !== null) {
        caps.push({
          left: plan.contactsLimit - held,
          message: `${client.name}'s plan '${plan.name}' allows ${plan.contactsLimit.toLocaleString('en')} Contacts, and the limit is reached. Delete Contacts, or move ${client.name} to a plan with a higher limit.`,
        });
      }
      if (ours.limit !== null) caps.push({ left: ours.limit - held, message: ours.message });
      const tight = caps.reduce((a, b) => (b.left <= a.left ? b : a));
      return { seatPrice: null, left: Math.max(0, tight.left), ...(tight.left < 0 ? { overLimit: true } : {}), message: tight.message };
    },
  });

  const seatAdd = accountTool({
    name: PLAN_SEAT_ADD,
    title: 'Add a seat for a new User',
    description:
      "On a Client plan priced per seat, takes a seat on the Sub-account's subscription for a User being invited: a seat it has paid for that its Users and waiting invitations leave free, at no charge, or else one more seat, at the plan's price per seat. Only inviting a User asks it.",
    input: z.object({ expectedSeatPrice: StaffSeatPrice.optional() }),
    output: z.object({ seats: z.number().int().nullable() }),
    scope: 'sub-account',
    principals: PRINCIPALS,
    tables: ['plan_subscriptions'],
    actionClass: 'reversible',
    nestedIn: ['users.invite'],
    permission: { module: 'users', action: 'manage-settings' },
    includes: [SUBSCRIPTION_CHANGE],
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const id = context.tenant.subAccountId;
      const current = id === null ? null : await currentSubscription(db, id, true);
      if (id === null || !current || current.status === 'awaiting-payment' || current.status === 'ended') return kept(context, { seats: null });
      const plan = await subscribersPlan(db, current.clientPlanId);
      if (!plan.perSeat) return kept(context, { seats: null });
      const one = await seatsWithOneMore(db, plan, current);
      const expected = input.expectedSeatPrice;
      if (one.adds && expected !== undefined) {
        const price = current.overridePrice ?? current.price;
        if (!expected || expected.interval !== plan.interval || expected.price.currency !== price.currency || expected.price.amountMicros < price.amountMicros) {
          throw invalid('expectedSeatPrice', 'The price of this seat changed. Review the current price before inviting them.');
        }
      }
      const atRenewal =
        current.seatsAtRenewal === null || current.seatsAtRenewal >= one.holders ? current.seatsAtRenewal : one.holders < one.seats ? one.holders : null;
      if (!one.adds && atRenewal === current.seatsAtRenewal) return kept(context, { seats: one.paid });
      const next: SubscriptionState = { ...subState(current), seats: one.adds ? one.seats : current.seats, seatsAtRenewal: atRenewal };
      const version = await writeSubscription(db, current.id, next);
      logSubscription(context, current.id, { state: subState(current), version: current.version }, { state: next, version });
      const terms = await providerTerms(db, plan, next);
      await changeAtProvider(context, current.paymentAccountId, await providerReferences(db, current), { ...terms, from: one.adds ? 'next-charge' : 'renewal' }, {
        requireReadySeller: true,
        ...(one.adds ? { charges: chargedFor(await providerTerms(db, plan, current), terms, periodLeft(current, plan.interval, context.now())) } : {}),
        held: heldPlan(current, (await loadClient(db, id)).name),
      });
      return { seats: next.seats ?? one.paid };
    },
  });

  const handoverProviderEnd = accountTool({
    name: HANDOVER_PROVIDER_END,
    title: 'End handed-over Client plans at the payment provider',
    description:
      "For the platform's timers only: once a Sub-account was handed over to another Account, ends at the payment provider each Client plan subscription the handover ended here, at once, so the client is charged nothing more by this Account.",
    input: DueEvent,
    output: z.object({ ended: z.number().int().nonnegative() }),
    scope: 'account',
    principals: ['system'],
    tables: ['plan_subscriptions'],
    actionClass: 'irreversible',
    undo: { none: 'A handover is not undone; the receiving Account sells its own plan to the client.' },
    permission: { module: 'client-plans', action: 'edit' },
    platformCalls: [SUBSCRIPTION_END],
    examples: [{ eventId: EXAMPLE_ID, type: 'client-plans.handover-provider-end', recordKind: null, recordId: null, data: { handoverId: EXAMPLE_ID, subscriptions: [] }, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const none = () => kept(context, { ended: 0 });
      if (!(await takeDue(db, input.eventId))) return none();
      const listed = Array.isArray(input.data['subscriptions']) ? (input.data['subscriptions'] as Record<string, unknown>[]) : [];
      let ended = 0;
      for (const s of listed) {
        const id = typeof s['id'] === 'string' ? s['id'] : null;
        const paymentAccountId = typeof s['paymentAccountId'] === 'string' ? s['paymentAccountId'] : null;
        if (id === null || paymentAccountId === null) continue;
        const references = (Array.isArray(s['references']) ? s['references'] : []) as SubscriptionReference[];
        const providerSubscriptionId = typeof s['providerSubscriptionId'] === 'string' ? s['providerSubscriptionId'] : null;
        await endAtProvider(context, paymentAccountId, { references, providerSubscriptionId }, false);
        context.activity.change({ recordKind: 'plan-subscription-at-provider', recordId: id, subAccountId: null, before: { runningAtProvider: true }, after: { runningAtProvider: false, handedOver: true }, versionBefore: 1, versionAfter: 2 });
        ended++;
      }
      return ended === 0 ? none() : { ended };
    },
  });

  const seatsRenew = accountTool({
    name: SEATS_RENEW_TOOL,
    title: "Count the seats a per-seat plan's renewal charges",
    description:
      "For the platform's timers only: an hour before a Client plan priced per seat renews, sets its renewal to the seats its Users and waiting invitations hold then, when that is fewer than it has (a User removed drops a seat there), and the payment provider that runs it charges that many from the renewal.",
    input: DueEvent,
    output: z.object({ subscriptionId: Id.nullable(), seatsAtRenewal: z.number().int().nullable() }),
    scope: 'sub-account',
    principals: ['system'],
    tables: ['plan_subscriptions', SEAT_RECOVERY_TABLE],
    actionClass: 'reversible',
    permission: { module: 'client-plans', action: 'edit' },
    platformCalls: [SUBSCRIPTION_CHANGE],
    examples: [{ eventId: EXAMPLE_ID, type: SEATS_RENEW_DUE, recordKind: 'plan-subscription', recordId: EXAMPLE_ID, data: { periodEnd: '2027-01-04T10:00:00.000Z' }, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const none = () => kept(context, { subscriptionId: input.recordId, seatsAtRenewal: null });
      if (!(await takeDue(db, input.eventId)) || input.recordId === null) return none();
      const here = context.tenant.subAccountId;
      if (here === null) return none();
      const client = await loadClient(db, here, { lock: true, trash: true });
      const sub = (await subscriptionsById(db, [input.recordId])).find((s) => s.subAccountId === here);
      if (!sub) return none();
      const recovering = input.data['recovering'] === true;
      const pending = await pendingSeatRenewal(db, sub);
      if (recovering && !pending) return none();
      if (!recovering && sub.currentPeriodEnd !== input.data['periodEnd']) return none();
      const plan = await subscribersPlan(db, sub.clientPlanId);
      if (!sub.currentPeriodEnd || !['active', 'trialing', 'past-due'].includes(sub.status) || !plan.perSeat || (pending && pending.payment_account_id !== sub.paymentAccountId)) {
        if (!pending) return none();
        await clearSeatRenewal(context, sub);
        return { subscriptionId: sub.id, seatsAtRenewal: null };
      }
      if (context.now() >= Date.parse(sub.currentPeriodEnd) && pending) return none();
      const use = await seatUse(db, sub.subAccountId);
      const held = renewalHolders(use);
      const atRenewal = held < (sub.seats ?? 0) ? held : null;
      if (atRenewal === sub.seatsAtRenewal) {
        if (pending) await clearSeatRenewal(context, sub);
        else context.activity.keep();
        return { subscriptionId: sub.id, seatsAtRenewal: atRenewal };
      }
      if (context.now() >= Date.parse(sub.currentPeriodEnd)) {
        await recordSeatRenewalFailure(context, sub, client.name, held, pending, 'unavailable',
          'The scheduled seat count ran after the billing period ended. Check the invoice for that period.');
        return { subscriptionId: sub.id, seatsAtRenewal: sub.seatsAtRenewal };
      }
      const next: SubscriptionState = { ...subState(sub), seatsAtRenewal: atRenewal };
      const wanted = atRenewal ?? Math.max(held, sub.seats ?? 0);
      let changed: boolean | null;
      try {
        const terms = await providerTerms(db, plan, next);
        changed = await requestProviderTerms(context, sub.paymentAccountId, await providerReferences(db, sub), { ...terms, from: 'renewal' }, true);
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        const unavailable = error.body.fields?.some(field => field.path === 'paymentAccountId') || !['invalid_input', 'forbidden', 'not_found'].includes(error.body.code);
        await recordSeatRenewalFailure(context, sub, client.name, wanted, pending, unavailable ? 'unavailable' : 'refused', error.message);
        return { subscriptionId: sub.id, seatsAtRenewal: sub.seatsAtRenewal };
      }
      if (changed !== true) {
        await recordSeatRenewalFailure(context, sub, client.name, wanted, pending, 'unsupported',
          changed === false ? 'The provider did not find the running subscription.' : 'This payment provider did not confirm the change.');
        return { subscriptionId: sub.id, seatsAtRenewal: sub.seatsAtRenewal };
      }
      const version = await writeSubscription(db, sub.id, next);
      logSubscription(context, sub.id, { state: subState(sub), version: sub.version }, { state: next, version });
      if (pending) await clearSeatRenewal(context, sub);
      return { subscriptionId: sub.id, seatsAtRenewal: atRenewal };
    },
  });

  const seatsPlan = accountTool({
    name: SEATS_PLAN_TOOL,
    title: "Plan the seat count before a per-seat plan's renewal",
    description:
      "Only as part of applying the payment provider's event for a Client plan's new period paid, or of making a paid sign-up's Sub-account (its first period): keeps the one due event an hour before that period ends, in the subscription's Sub-account, at which its renewal's seats are counted (client-plans.seats.renew). A plan not priced per seat plans nothing.",
    input: z.object({ subscriptionId: Id }),
    output: z.object({ planned: z.boolean() }),
    scope: 'sub-account',
    principals: [...PRINCIPALS, 'provider'],
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    nestedIn: [PLAN_EVENTS, SIGNUP_APPROVE, SIGNUP_SET_UP],
    examples: [{ subscriptionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const here = context.tenant.subAccountId;
      const sub = here === null ? undefined : (await subscriptionsById(db, [input.subscriptionId])).find((s) => s.subAccountId === here);
      if (!sub || sub.status === 'ended') return { planned: false };
      const plan = await subscribersPlan(db, sub.clientPlanId);
      await keepSeatsRenew(context, db, plan, sub);
      if (plan.perSeat && await pendingSeatRenewal(db, sub)) await retrySeatRenewal(context, sub, 5 * 60_000);
      return { planned: plan.perSeat && sub.currentPeriodEnd !== null };
    },
  });

  const periodEndPlan = accountTool({
    name: PERIOD_END_PLAN_TOOL,
    title: "Plan a Client plan's end of trial or cancel",
    description:
      "Only as part of making a paid sign-up's Sub-account on a plan with a trial, or of cancelling a Client plan to end with its period: keeps the due event, in the subscription's Sub-account, at which client-plans.subscriptions.period-end moves it on if the payment provider has said nothing by then (a trial goes past due some hours after its end; a cancelled plan ends at its cancelAt and its Sub-account pauses).",
    input: z.object({ subscriptionId: Id }),
    output: z.object({ planned: z.boolean() }),
    scope: 'sub-account',
    principals: [...PRINCIPALS, 'provider'],
    tables: [],
    actionClass: 'read',
    permission: { module: 'client-plans', action: 'view' },
    nestedIn: [PLAN_EVENTS, SIGNUP_APPROVE, SIGNUP_SET_UP, 'client-plans.cancel'],
    examples: [{ subscriptionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const here = context.tenant.subAccountId;
      const sub = here === null ? undefined : (await subscriptionsById(db, [input.subscriptionId])).find((s) => s.subAccountId === here);
      return { planned: sub ? await keepPeriodEnds(context, db, sub) : false };
    },
  });

  return [create, update, list, coupon, checkout, signupPage, approve, setUp, stuck, retry, assign, change, override, subscription, cancel, restart, seats, seatQuote, move, revenue, room, seatAdd, seatsRenew, seatsPlan, periodEndPlan, handoverProviderEnd];
}

export { clientOut };
