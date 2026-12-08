// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { RestartQuote } from './subscription-restart.ts';
import type { ClientBase } from 'pg';
import type { ClientPlanOut, Coupon, Money, SubscriptionOut } from './shapes.ts';

export const RUNNING_SUBSCRIPTION: readonly string[] = ['awaiting-payment', 'trialing', 'active', 'past-due'];

export const PLAN_KIND = 'client-plan';
export const SUBSCRIPTION_KIND = 'plan-subscription';

export interface PlanState {
  brandId: string;
  name: string;
  price: Money;
  interval: 'month' | 'year';
  setupFee: Money | null;
  trialDays: number;
  perSeat: boolean;
  seats: number | null;
  contactsLimit: number | null;
  modules: string[];
  snapshotId: string | null;
  approveSignups: boolean;
  coupons: Coupon[];
}

export interface PlanRow extends PlanState {
  id: string;
  version: number;
  createdAt: Date;
}

interface PlanDb {
  id: string;
  brand_id: string;
  name: string;
  price: Money;
  interval: 'month' | 'year';
  setup_fee: Money | null;
  trial_days: number;
  per_seat: boolean;
  seats: number | null;
  contacts_limit: number | null;
  modules: string[];
  snapshot_id: string | null;
  approve_signups: boolean;
  coupons: Coupon[];
  version: string;
  created_at: Date;
}

const PLAN_COLUMNS = `id, brand_id, name, price, interval, setup_fee, trial_days, per_seat, seats, contacts_limit, modules, snapshot_id, approve_signups, coupons, version::text AS version, created_at`;

function toPlan(r: PlanDb): PlanRow {
  return {
    id: r.id,
    brandId: r.brand_id,
    name: r.name,
    price: r.price,
    interval: r.interval,
    setupFee: r.setup_fee,
    trialDays: r.trial_days,
    perSeat: r.per_seat,
    seats: r.seats,
    contactsLimit: r.contacts_limit,
    modules: r.modules,
    snapshotId: r.snapshot_id,
    approveSignups: r.approve_signups,
    coupons: r.coupons,
    version: Number(r.version),
    createdAt: r.created_at,
  };
}

export async function loadPlan(db: ClientBase, id: string, lock = false): Promise<PlanRow> {
  const plan = await subscribersPlan(db, id, lock);
  if (plan.offSale) throw notFound();
  return plan;
}

export async function subscribersPlan(db: ClientBase, id: string, lock = false): Promise<PlanRow & { offSale: boolean }> {
  const found = await one<PlanDb & { off_sale: boolean }>(db, `SELECT ${PLAN_COLUMNS}, deleted_at IS NOT NULL AS off_sale FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!found) throw notFound();
  return { ...toPlan(found), offSale: found.off_sale };
}

export async function listPlans(db: ClientBase, held = false): Promise<PlanRow[]> {
  return (await rows<PlanDb>(db, `SELECT ${PLAN_COLUMNS} FROM client_plans WHERE account_id = tenancy.account_id()${held ? '' : ' AND deleted_at IS NULL'} ORDER BY created_at, id`)).map(toPlan);
}

export function planState(p: PlanState): PlanState {
  return {
    brandId: p.brandId,
    name: p.name,
    price: p.price,
    interval: p.interval,
    setupFee: p.setupFee,
    trialDays: p.trialDays,
    perSeat: p.perSeat,
    seats: p.seats,
    contactsLimit: p.contactsLimit,
    modules: [...p.modules],
    snapshotId: p.snapshotId,
    approveSignups: p.approveSignups,
    coupons: p.coupons,
  };
}

export function planOut(p: PlanRow): ClientPlanOut {
  return {
    id: p.id,
    brandId: p.brandId,
    name: p.name,
    price: p.price,
    interval: p.interval,
    setupFee: p.setupFee,
    trialDays: p.trialDays,
    perSeat: p.perSeat,
    seats: p.seats,
    limits: { contacts: p.contactsLimit },
    modules: p.modules,
    snapshotId: p.snapshotId,
    approveSignups: p.approveSignups,
    coupons: p.coupons,
    createdAt: p.createdAt.toISOString(),
  };
}

export async function writePlan(db: ClientBase, id: string, s: PlanState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO client_plans (account_id, id, brand_id, name, price, interval, setup_fee, trial_days, per_seat, seats, contacts_limit, modules, snapshot_id, approve_signups, coupons)
     VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (account_id, id) DO UPDATE SET name = EXCLUDED.name, price = EXCLUDED.price, interval = EXCLUDED.interval, setup_fee = EXCLUDED.setup_fee,
       trial_days = EXCLUDED.trial_days, per_seat = EXCLUDED.per_seat, seats = EXCLUDED.seats, contacts_limit = EXCLUDED.contacts_limit, modules = EXCLUDED.modules,
       snapshot_id = EXCLUDED.snapshot_id, approve_signups = EXCLUDED.approve_signups, coupons = EXCLUDED.coupons, deleted_at = NULL, version = client_plans.version + 1
     RETURNING version::text AS version`,
    [
      id,
      s.brandId,
      s.name,
      JSON.stringify(s.price),
      s.interval,
      s.setupFee === null ? null : JSON.stringify(s.setupFee),
      s.trialDays,
      s.perSeat,
      s.seats,
      s.contactsLimit,
      s.modules,
      s.snapshotId,
      s.approveSignups,
      JSON.stringify(s.coupons),
    ],
  );
  return Number(row?.version ?? 1);
}

export function logPlan(context: ToolContext, id: string, before: { state: PlanState; version: number } | null, after: { state: PlanState; version: number }): void {
  context.activity.change({
    recordKind: PLAN_KIND,
    recordId: id,
    subAccountId: null,
    before: before ? json(before.state) : null,
    after: json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export const planUndoTarget: RecordUndoTarget = {
  account: { module: 'client-plans', action: 'manage-settings' },
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state) {
    if (state === null) {
      const row = await one<{ version: string }>(
        db,
        'UPDATE client_plans SET deleted_at = now(), version = version + 1 WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version',
        [id],
      );
      return { version: Number(row?.version ?? 0) };
    }
    return { version: await writePlan(db, id, state as PlanState) };
  },
};

export type SubscriptionCoupon = {
  code: string;
  monthsLeft: number | null;
  prices?: { base: Money; discounted: Money; offer?: Coupon } | null;
};

export interface SubscriptionState {
  subAccountId: string;
  clientPlanId: string;
  status: SubscriptionOut['status'];
  price: Money;
  overridePrice: Money | null;
  seats: number | null;
  seatsAtRenewal: number | null;
  paymentAccountId: string;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
  coupon: SubscriptionCoupon | null;
}

export interface SubscriptionRow extends SubscriptionState {
  id: string;
  version: number;
}

interface SubDb {
  id: string;
  sub_account_id: string;
  client_plan_id: string;
  status: SubscriptionOut['status'];
  price: Money;
  override_price: Money | null;
  seats: number | null;
  seats_at_renewal: number | null;
  payment_account_id: string;
  current_period_end: Date | null;
  cancel_at: Date | null;
  coupon: SubscriptionCoupon | null;
  version: string;
}

const SUB_COLUMNS = `id, sub_account_id, client_plan_id, status, price, override_price, seats, seats_at_renewal, payment_account_id, current_period_end, cancel_at,
  CASE WHEN coupon IS NOT NULL THEN coupon || jsonb_build_object('prices', coupon_prices) END AS coupon, version::text AS version`;

function toSub(r: SubDb): SubscriptionRow {
  return {
    id: r.id,
    subAccountId: r.sub_account_id,
    clientPlanId: r.client_plan_id,
    status: r.status,
    price: r.price,
    overridePrice: r.override_price,
    seats: r.seats,
    seatsAtRenewal: r.seats_at_renewal,
    paymentAccountId: r.payment_account_id,
    currentPeriodEnd: r.current_period_end?.toISOString() ?? null,
    cancelAt: r.cancel_at?.toISOString() ?? null,
    coupon: r.coupon,
    version: Number(r.version),
  };
}

export async function currentSubscription(db: ClientBase, subAccountId: string, lock = false): Promise<SubscriptionRow | null> {
  const found = await one<SubDb>(
    db,
    `SELECT ${SUB_COLUMNS} FROM plan_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND status <> 'ended'
      ORDER BY created_at DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [subAccountId],
  );
  return found ? toSub(found) : null;
}

export async function subscriptionById(db: ClientBase, subAccountId: string, id: string): Promise<SubscriptionRow | null> {
  const found = await one<SubDb>(db, `SELECT ${SUB_COLUMNS} FROM plan_subscriptions WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND id = $2`, [subAccountId, id]);
  return found ? toSub(found) : null;
}

export async function subscriptionsById(db: ClientBase, ids: readonly string[]): Promise<SubscriptionRow[]> {
  return (await rows<SubDb>(db, `SELECT ${SUB_COLUMNS} FROM plan_subscriptions WHERE account_id = tenancy.account_id() AND id = ANY ($1::uuid[]) FOR UPDATE`, [[...ids]])).map(toSub);
}

export async function allSubscriptions(db: ClientBase): Promise<SubscriptionRow[]> {
  return (await rows<SubDb>(db, `SELECT ${SUB_COLUMNS} FROM plan_subscriptions WHERE account_id = tenancy.account_id() ORDER BY created_at`)).map(toSub);
}

export function subState(s: SubscriptionState): SubscriptionState {
  return {
    subAccountId: s.subAccountId,
    clientPlanId: s.clientPlanId,
    status: s.status,
    price: s.price,
    overridePrice: s.overridePrice,
    seats: s.seats,
    seatsAtRenewal: s.seatsAtRenewal,
    paymentAccountId: s.paymentAccountId,
    currentPeriodEnd: s.currentPeriodEnd,
    cancelAt: s.cancelAt,
    coupon: s.coupon,
  };
}

export function subOut(s: SubscriptionRow): SubscriptionOut {
  return {
    id: s.id,
    subAccountId: s.subAccountId,
    clientPlanId: s.clientPlanId,
    status: s.status,
    price: s.overridePrice ?? s.price,
    seats: s.seats,
    paymentAccountId: s.paymentAccountId,
    currentPeriodEnd: s.currentPeriodEnd,
    cancelAt: s.cancelAt,
    coupon: s.coupon === null ? null : { code: s.coupon.code, monthsLeft: s.coupon.monthsLeft },
  };
}

export async function writeSubscription(db: ClientBase, id: string, s: SubscriptionState, made?: { signupCheckoutId?: string; restart?: { from: string; origin: string; pause: string; url: string; pageId: string | null; checkAt: string; quote: RestartQuote } }): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO plan_subscriptions (sub_account_id, account_id, id, client_plan_id, status, price, override_price, seats, seats_at_renewal, payment_account_id, current_period_end, cancel_at, coupon, signup_checkout_id, restart_from_id, restart_origin_id, restart_pause_id, restart_checkout_url, restart_page_id, restart_page_check_at, restart_quote)
     VALUES ($1, tenancy.account_id(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
     ON CONFLICT (sub_account_id, account_id, id) DO UPDATE SET client_plan_id = EXCLUDED.client_plan_id, status = EXCLUDED.status, price = EXCLUDED.price,
       override_price = EXCLUDED.override_price, seats = EXCLUDED.seats, seats_at_renewal = EXCLUDED.seats_at_renewal, payment_account_id = EXCLUDED.payment_account_id,
       current_period_end = EXCLUDED.current_period_end, cancel_at = EXCLUDED.cancel_at, coupon = $12::jsonb, version = plan_subscriptions.version + 1
     RETURNING version::text AS version`,
    [
      s.subAccountId,
      id,
      s.clientPlanId,
      s.status,
      JSON.stringify(s.price),
      s.overridePrice === null ? null : JSON.stringify(s.overridePrice),
      s.seats,
      s.seatsAtRenewal,
      s.paymentAccountId,
      s.currentPeriodEnd,
      s.cancelAt,
      s.coupon === null ? null : JSON.stringify({ ...s.coupon, prices: s.coupon.prices ?? null }),
      made?.signupCheckoutId ?? null,
      made?.restart?.from ?? null, made?.restart?.origin ?? null, made?.restart?.pause ?? null, made?.restart?.url ?? null, made?.restart?.pageId ?? null, made?.restart?.checkAt ?? null, made?.restart ? JSON.stringify(made.restart.quote) : null,
    ],
  );
  return Number(row?.version ?? 1);
}

export function logSubscription(context: ToolContext, id: string, before: { state: SubscriptionState; version: number } | null, after: { state: SubscriptionState; version: number }): void {
  context.activity.change({
    recordKind: SUBSCRIPTION_KIND,
    recordId: id,
    subAccountId: after.state.subAccountId,
    before: before ? json(before.state) : null,
    after: json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export const subscriptionUndoTarget: RecordUndoTarget = {
  account: { module: 'client-plans', action: 'edit' },
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM plan_subscriptions WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state) {
    if (state === null) {
      const [now] = await subscriptionsById(db, [id]);
      if (!now) throw notFound();
      return { version: await writeSubscription(db, id, { ...subState(now), status: 'ended' }) };
    }
    return { version: await writeSubscription(db, id, state as SubscriptionState) };
  },
};
