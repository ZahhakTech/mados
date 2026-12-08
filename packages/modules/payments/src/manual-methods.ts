// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { scheduleEvent } from '@mados/engine';
import type { Place } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { type AccountRow, dbOf, payableOn, settingsOf } from './common.ts';
import type { PaymentRow } from './store.ts';

export const MANUAL_METHODS = ['cash', 'check', 'bank-transfer'] as const;
export type ManualMethod = (typeof MANUAL_METHODS)[number];
export const ManualMethodKind = z.enum(MANUAL_METHODS);

export const OfferedManualMethod = z.object({ method: ManualMethodKind, instructions: z.string() });

export interface ManualMethodSetting {
  method: ManualMethod;
  on: boolean;
  instructions: string;
}

export const isManualMethod = (method: string): method is ManualMethod => (MANUAL_METHODS as readonly string[]).includes(method);

export function manualMethodsIn(stored: unknown): ManualMethodSetting[] {
  const list = (Array.isArray(stored) ? (stored as unknown[]) : []).filter((m): m is Record<string, unknown> => m !== null && typeof m === 'object');
  return MANUAL_METHODS.map((method) => {
    const found = list.find((m) => m['method'] === method);
    const instructions = found?.['instructions'];
    return { method, on: found?.['on'] === true, instructions: typeof instructions === 'string' ? instructions : '' };
  });
}

export async function manualMethods(db: ClientBase, place: Place, options: { lock?: boolean } = {}): Promise<ManualMethodSetting[]> {
  const settings: { manual_methods?: unknown } = await settingsOf(db, place, options);
  return manualMethodsIn(settings.manual_methods);
}

export async function offeredManualMethods(db: ClientBase, place: Place): Promise<z.output<typeof OfferedManualMethod>[]> {
  return (await manualMethods(db, place)).filter((m) => m.on).map(({ method, instructions }) => ({ method, instructions }));
}

export async function payableOnOrByHand<T extends AccountRow>(db: ClientBase, place: Place, account: T | null, path?: string): Promise<T | null> {
  return payableOn(account, path, { byHand: account === null && (await offeredManualMethods(db, place)).length > 0 });
}

export const awaitsByHand = (p: Pick<PaymentRow, 'status' | 'payment_account_id' | 'provider_key' | 'provider_payment_id' | 'method'>): boolean =>
  p.status === 'processing' && p.payment_account_id === null && p.provider_key === null && p.provider_payment_id === null && isManualMethod(p.method);

export const AWAITS_BY_HAND_SQL = `p.status = 'processing' AND p.payment_account_id IS NULL AND p.provider_key IS NULL AND p.provider_payment_id IS NULL AND p.method IN (${MANUAL_METHODS.map((m) => `'${m}'`).join(', ')})`;

export const CHECKOUT_STATUS_SQL = `CASE WHEN c.status IN ('paid', 'recovered') AND EXISTS (SELECT 1 FROM payments.payments p
   WHERE p.sub_account_id = c.sub_account_id AND p.account_id = c.account_id AND p.id = c.payment_id AND p.deleted_at IS NULL AND ${AWAITS_BY_HAND_SQL}) THEN 'awaiting-payment' ELSE c.status END`;

export const RELEASE_TOOL = 'payments.orders.release-unpaid';
export const RELEASE_EVENT = 'payments.order-unpaid-due';
export const RELEASE_DAYS_DEFAULT = 7;
export const RELEASE_DAYS_MAX = 365;
const DAY_MS = 86_400_000;

export const releaseKey = (orderId: string): string => `payments.order-release:${orderId}`;

export function releaseDaysIn(settings: { manual_release_days?: unknown }): number {
  const days = settings.manual_release_days;
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= RELEASE_DAYS_MAX ? days : RELEASE_DAYS_DEFAULT;
}

export const releaseAt = (since: Date | string, days: number): number => new Date(since).getTime() + days * DAY_MS;

export async function keepRelease(context: ToolContext, orderId: string, at: number): Promise<void> {
  await scheduleEvent(dbOf(context), { key: releaseKey(orderId), type: RELEASE_EVENT, recordKind: 'order', recordId: orderId, data: { orderId }, at: new Date(at), now: context.now(), tool: RELEASE_TOOL });
}
