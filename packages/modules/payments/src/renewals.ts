// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { scheduleEvent } from '@mados/engine';
import { monthsAfter } from '@mados/shared/local-time';
import type { ToolContext } from '@mados/tools';
import { dbOf } from './common.ts';

export const RENEW_TOOL = 'payments.subscriptions.renew';
export const RENEW_EVENT = 'payments.subscription-due';
export const DAY_MS = 86_400_000;

export const renewKey = (subscriptionId: string): string => `payments.subscription-renew:${subscriptionId}`;

export async function keepRenewal(context: ToolContext, subscriptionId: string, at: number): Promise<void> {
  await scheduleEvent(dbOf(context), {
    key: renewKey(subscriptionId),
    type: RENEW_EVENT,
    recordKind: 'subscription',
    recordId: subscriptionId,
    data: { subscriptionId },
    at: new Date(at),
    now: context.now(),
    tool: RENEW_TOOL,
  });
}

export interface Cycle {
  interval: string | null;
  every: number | null;
}

export function periodEnd(anchor: number, cycle: Cycle, k: number): number {
  const n = (cycle.every ?? 1) * k;
  if (cycle.interval === 'year') return monthsAfter(anchor, 12 * n);
  if (cycle.interval === 'week') return anchor + 7 * n * DAY_MS;
  if (cycle.interval === 'day') return anchor + n * DAY_MS;
  return monthsAfter(anchor, n);
}

const AVERAGE_DAYS: Readonly<Record<string, number>> = { day: 1, week: 7, month: 30.44, year: 365.25 };

function endAtOrBefore(anchor: number, cycle: Cycle, at: number): number {
  const length = (AVERAGE_DAYS[cycle.interval ?? 'month'] ?? 30.44) * (cycle.every ?? 1) * DAY_MS;
  let k = Math.floor((at - anchor) / length);
  while (periodEnd(anchor, cycle, k) > at) k--;
  while (periodEnd(anchor, cycle, k + 1) <= at) k++;
  return k;
}

export function periodEndAfter(anchor: number, cycle: Cycle, at: number, options: { orAt?: boolean } = {}): number {
  const k = endAtOrBefore(anchor, cycle, at);
  return options.orAt === true && periodEnd(anchor, cycle, k) === at ? at : periodEnd(anchor, cycle, k + 1);
}

export function periodStart(anchor: number, cycle: Cycle, end: number): number {
  const k = endAtOrBefore(anchor, cycle, end);
  const at = periodEnd(anchor, cycle, k);
  return at < end ? at : periodEnd(anchor, cycle, k - 1);
}

export function periodAfter(from: number, interval: string | null, every: number | null): number {
  return periodEnd(from, { interval, every }, 1);
}

export function anchorOf(row: { period_anchor: Date | null; current_period_end: Date }): number {
  return new Date(row.period_anchor ?? row.current_period_end).getTime();
}
