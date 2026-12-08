// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { monthsAfter } from '@mados/shared/local-time';

export function monthFrom(anchor: number, n: number): number {
  return monthsAfter(anchor, n);
}

export interface IntervalStep {
  month: number;
  months: number;
}

export function periodAtSteps(anchor: number, at: number, steps: readonly IntervalStep[]): { start: number; end: number } {
  const all = [{ month: 0, months: 1 }, ...steps].sort((a, b) => a.month - b.month);
  let from = all[0] ?? { month: 0, months: 1 };
  for (const step of all) if (monthFrom(anchor, step.month) <= at) from = step;
  let k = from.month + Math.max(0, Math.floor((at - monthFrom(anchor, from.month)) / (30.44 * 86_400_000 * from.months))) * from.months;
  while (k > from.month && monthFrom(anchor, k) > at) k -= from.months;
  while (monthFrom(anchor, k + from.months) <= at) k += from.months;
  return { start: monthFrom(anchor, k), end: monthFrom(anchor, k + from.months) };
}

export function monthsFromAnchor(anchor: number, at: number): number {
  let k = 0;
  while (monthFrom(anchor, k) < at) k++;
  return k;
}

export function periodEndFrom(anchor: number, start: number, months: number): number {
  let k = 0;
  while (monthFrom(anchor, k + 1) <= start) k++;
  return monthFrom(anchor, k + months);
}
