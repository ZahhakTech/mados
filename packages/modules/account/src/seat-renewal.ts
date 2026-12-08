// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { scheduleEvent } from '@mados/engine';
import { dbOf, one } from '@mados/record-core';
import { format } from '@mados/shared/money';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { SubscriptionRow } from './plan-store.ts';

export const SEAT_RECOVERY_TABLE = 'client_plan_pending_seat_renewals';
const MINUTE = 60_000;
const pendingWhere = 'account_id = tenancy.account_id() AND sub_account_id = $1 AND subscription_id = $2';
const warningKey = (id: string) => 'client-plans:seat-renewal:' + id;

type Failure = 'unavailable' | 'refused' | 'unsupported';

interface Pending {
  period_end: Date;
  desired_seats: number;
  payment_account_id: string;
  failure: Failure;
  attempts: number;
}

export function pendingSeatRenewal(db: ClientBase, sub: SubscriptionRow): Promise<Pending | undefined> {
  return one(db, `SELECT period_end, desired_seats, payment_account_id, failure, attempts FROM client_plan_pending_seat_renewals WHERE ${pendingWhere}`, [sub.subAccountId, sub.id]);
}

export async function clearSeatRenewal(context: ToolContext, sub: SubscriptionRow): Promise<void> {
  await dbOf(context).query(`DELETE FROM client_plan_pending_seat_renewals WHERE ${pendingWhere}`, [sub.subAccountId, sub.id]);
  context.activity.event({
    type: 'client-plans.seat-renewal.closed',
    schemaVersion: 1,
    subAccountId: sub.subAccountId,
    data: { subscriptionId: sub.id, attentionResolved: warningKey(sub.id) },
  });
}

export async function retrySeatRenewal(context: ToolContext, sub: SubscriptionRow, delayMs: number): Promise<void> {
  await scheduleEvent(dbOf(context), {
    key: 'client-plans.seats-recover:' + sub.id, type: 'client-plans.seats-renew-due', tool: 'client-plans.seats.renew',
    recordKind: 'plan-subscription', recordId: sub.id, data: { recovering: true }, now: context.now(), at: new Date(context.now() + delayMs).toISOString(),
  });
}

export async function recordSeatRenewalFailure(
  context: ToolContext, sub: SubscriptionRow, clientName: string, wanted: number, pending: Pending | undefined,
  failure: Failure, detail: string,
): Promise<void> {
  const attempts = pending?.failure === failure ? pending.attempts + 1 : 1;
  await dbOf(context).query(
    `INSERT INTO client_plan_pending_seat_renewals (sub_account_id, account_id, subscription_id, payment_account_id, period_end, desired_seats, failure, attempts)
     VALUES ($1, tenancy.account_id(), $2, $3, $4, $5, $6, $7) ON CONFLICT (sub_account_id, account_id, subscription_id)
     DO UPDATE SET payment_account_id = EXCLUDED.payment_account_id, desired_seats = EXCLUDED.desired_seats, failure = EXCLUDED.failure, attempts = EXCLUDED.attempts`,
    [sub.subAccountId, sub.id, sub.paymentAccountId, sub.currentPeriodEnd, wanted, failure, attempts],
  );
  if (!pending || pending.desired_seats !== wanted || pending.failure !== failure) {
    context.activity.event({
      type: 'client-plans.seat-renewal.blocked',
      schemaVersion: 1,
      subAccountId: sub.subAccountId,
      data: {
        subscriptionId: sub.id,
        attention: {
          key: warningKey(sub.id), kind: 'client-plans',
          title: `Check the renewal seat count for ${clientName}`,
          detail: `The payment provider has not confirmed the change to ${wanted} seats. ${detail} Check the selling Payment account and the subscription at the provider before its next invoice.`,
          about: { kind: 'plan-subscription', id: sub.id },
          right: { module: 'client-plans', action: 'edit' },
        },
      },
    });
  }
  if (failure === 'unavailable' || (failure === 'refused' && attempts < 3)) {
    const minutes = Math.min(24 * 60, 5 * 2 ** Math.min(attempts - 1, 9));
    await retrySeatRenewal(context, sub, minutes * MINUTE);
  }
  if (!context.activity.recorded) context.activity.keep();
}

export async function reportUnconfirmedSeatPayment(context: ToolContext, sub: SubscriptionRow, paymentId: string, amountMicros: number, currency: string): Promise<void> {
  const pending = await pendingSeatRenewal(dbOf(context), sub);
  if (!pending || pending.payment_account_id !== sub.paymentAccountId || !sub.currentPeriodEnd || pending.period_end.getTime() > Date.parse(sub.currentPeriodEnd)) return;
  const amount = format(amountMicros, currency);
  context.activity.event({
    type: 'client-plans.seat-renewal.payment-review',
    schemaVersion: 1,
    subAccountId: sub.subAccountId,
    data: {
      subscriptionId: sub.id,
      paymentId,
      attention: {
        key: `client-plans:seat-payment:${sub.id}:${paymentId}`,
        kind: 'client-plans',
        title: 'Review a collected payment after an unconfirmed seat change',
        detail: `The provider reported ${amount} on receipt ${paymentId} before confirming the requested ${pending.desired_seats} seats. Compare the provider invoice with this subscription and decide whether the customer needs a credit. The payment remains recorded.`,
        about: { kind: 'plan-subscription', id: sub.id },
        right: { module: 'client-plans', action: 'edit' },
      },
    },
  });
}
