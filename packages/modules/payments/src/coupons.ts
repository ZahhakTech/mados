// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cancelEvents, scheduleEvent } from '@mados/engine';
import { json, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { dbOf, invalid, iso, logRow, num, one, rowUndoTarget, snap } from './common.ts';
import { share } from './money.ts';
import type { CouponRow } from './store.ts';

export interface CouponCustomer {
  email: string | null;
  contactId: string | null;
}

export function couponFits(coupon: CouponRow, currency: string): boolean {
  return coupon.amount_off_micros === null || coupon.currency === currency;
}

export function couponOff(coupon: CouponRow, base: number, currency: string): number {
  if (coupon.percent_off_bps !== null) return share(base, coupon.percent_off_bps, 10_000, currency);
  return Math.min(base, num(coupon.amount_off_micros));
}

export function couponCovers(coupon: CouponRow, n: number): boolean {
  if (n === 0) return true;
  return coupon.duration === 'forever' || (coupon.duration === 'repeating' && n <= (coupon.cycles ?? 0));
}

export async function redeemCoupon(
  context: ToolContext,
  place: Place,
  coupon: CouponRow,
  use: { contactId: string | null; productIds: string[] } & ({ orderId: string; amount: { amountMicros: number; currency: string } } | { subscriptionId: string }),
): Promise<void> {
  const db = dbOf(context);
  const before = await snap(db, 'coupon', place, coupon.id);
  const row = await one<{ redemptions: number }>(db,
    'UPDATE payments.coupons SET redemptions = redemptions + 1, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING redemptions',
    [place.subAccountId, place.accountId, coupon.id],
  );
  if (!row) throw new Error('the coupon being redeemed disappeared');
  await logRow(context, 'coupon', place, coupon.id, before);
  const productIds = [...new Set(use.productIds.filter((id) => coupon.product_ids.length === 0 || coupon.product_ids.includes(id)))];
  const data = json({ ...use, productIds, code: coupon.code, couponId: coupon.id, redemptions: row.redemptions, maxRedemptions: coupon.max_redemptions });
  const source = 'orderId' in use ? { recordKind: 'order', recordId: use.orderId } : { recordKind: 'subscription', recordId: use.subscriptionId };
  context.activity.event({ type: 'payments.coupon.redeemed', schemaVersion: 1, ...source, data });
  if (row.redemptions === coupon.max_redemptions) {
    context.activity.event({ type: 'payments.coupon.exhausted', schemaVersion: 1, recordKind: 'coupon', recordId: coupon.id, data });
  }
}

const expiryKey = (id: string) => `payments.coupon-expiry:${id}`;

export async function keepCouponExpiry(context: ToolContext, row: CouponRow, previousEnd?: Date | null): Promise<void> {
  const now = context.now();
  const ends = row.ends_at?.getTime();
  if (ends === undefined) {
    if (previousEnd != null) await cancelEvents(dbOf(context), expiryKey(row.id));
    return;
  }
  if (ends < now && (previousEnd === undefined || (previousEnd !== null && previousEnd.getTime() < now))) return;
  await scheduleEvent(dbOf(context), {
    key: expiryKey(row.id), type: 'payments.coupon.expired', recordKind: 'coupon', recordId: row.id,
    data: { couponId: row.id, code: row.code, productIds: row.product_ids, endsAt: new Date(ends).toISOString() },
    at: new Date(Math.max(ends + 1, now)), now,
  });
}

export const couponUndoTarget: RecordUndoTarget = {
  ...rowUndoTarget('coupon'),
  async afterUndo(context, place, items) {
    for (const { recordId, was } of items) {
      const row = await one<CouponRow>(dbOf(context), 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, recordId]);
      if (!row) await cancelEvents(dbOf(context), expiryKey(recordId));
      else {
        const prior = typeof was === 'object' && was !== null && 'ends_at' in was ? was.ends_at : undefined;
        await keepCouponExpiry(context, row, typeof prior === 'string' ? new Date(prior) : prior === null ? null : undefined);
      }
    }
  },
};

export async function releaseCoupon(context: ToolContext, place: Place, code: string | null, currency: string): Promise<void> {
  if (!code) return;
  const db = dbOf(context);
  const coupon = await one<CouponRow>(db, 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND upper(code) = upper($3) AND deleted_at IS NULL FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    code,
  ]);
  if (!coupon || !couponFits(coupon, currency) || coupon.redemptions <= 0) return;
  const before = await snap(db, 'coupon', place, coupon.id);
  await db.query('UPDATE payments.coupons SET redemptions = greatest(redemptions - 1, 0), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    coupon.id,
  ]);
  await logRow(context, 'coupon', place, coupon.id, before);
}

async function usesBy(db: ClientBase, place: Place, coupon: CouponRow & { created_at?: Date }, customer: CouponCustomer): Promise<number> {
  const used = await one<{ n: number }>(
    db,
    `SELECT (
        SELECT count(*) FROM payments.checkouts c
         WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.status IN ('paid', 'recovered') AND c.deleted_at IS NULL AND upper(c.coupon_code) = upper($3)
           AND c.created_at >= $4 AND ((c.email IS NOT NULL AND c.email = $5) OR (c.contact_id IS NOT NULL AND c.contact_id = $6::uuid))
      ) + (
        SELECT count(*) FROM payments.subscriptions s
         WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL AND upper(s.coupon_code) = upper($3)
           AND s.created_at >= $4 AND $6::uuid IS NOT NULL AND s.contact_id = $6::uuid AND s.checkout_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM payments.checkouts k WHERE k.sub_account_id = s.sub_account_id AND k.account_id = s.account_id AND k.subscription_id = s.id)
      ) AS n`,
    [place.subAccountId, place.accountId, coupon.code, coupon.created_at ?? new Date(0), customer.email, customer.contactId],
  );
  return Number(used?.n ?? 0);
}

export async function couponFor(
  db: ClientBase,
  place: Place,
  code: string | null | undefined,
  options: { lock?: boolean; customer?: CouponCustomer; path?: string; now: number },
): Promise<CouponRow | null> {
  if (!code) return null;
  const path = options.path ?? 'couponCode';
  const coupon = await one<CouponRow & { created_at: Date }>(
    db,
    `SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND upper(code) = upper($3) AND deleted_at IS NULL${options.lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, code],
  );
  const { now } = options;
  if (!coupon || !coupon.active) throw invalid(path, `The code ${code} is not valid.`);
  if (coupon.starts_at && new Date(coupon.starts_at).getTime() > now) throw invalid(path, `The code ${code} starts on ${iso(coupon.starts_at)?.slice(0, 10)}.`);
  if (coupon.ends_at && new Date(coupon.ends_at).getTime() < now) throw invalid(path, `The code ${code} ended on ${iso(coupon.ends_at)?.slice(0, 10)}.`);
  if (coupon.max_redemptions !== null && coupon.redemptions >= coupon.max_redemptions) throw invalid(path, `The code ${code} has reached its limit of ${coupon.max_redemptions} uses.`);
  if (coupon.per_customer !== null) {
    const customer = options.customer ?? { email: null, contactId: null };
    if (customer.email === null && customer.contactId === null) throw invalid(path, `The code ${code} is limited per customer: give your email address to use it.`);
    if ((await usesBy(db, place, coupon, customer)) >= coupon.per_customer) {
      throw invalid(path, `The code ${code} can be used ${coupon.per_customer === 1 ? 'once' : `${coupon.per_customer} times`} per customer, and you have used it already.`);
    }
  }
  return coupon;
}

export const COUPON_STATES = ['active', 'scheduled', 'expired', 'off'] as const;

export function couponState(c: Pick<CouponRow, 'active' | 'starts_at' | 'ends_at'>, now: number): (typeof COUPON_STATES)[number] {
  if (c.ends_at !== null && new Date(c.ends_at).getTime() < now) return 'expired';
  if (c.starts_at !== null && new Date(c.starts_at).getTime() > now) return 'scheduled';
  return c.active ? 'active' : 'off';
}
