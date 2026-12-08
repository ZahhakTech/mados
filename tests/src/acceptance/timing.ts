// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Step } from './types.ts';

export const TIMING_MARK = 'TIMING';

const BUDGET_TEXT = /\b\d+ ?ms budget\b|\bspeed budget\b|\bwithin \d+(?:\.\d+)? ?(?:ms|milliseconds?|seconds?)\b/i;

const MISSED_BUDGET = /\bms budget\b|\bspeed budget\b|\btook \d+(?:\.\d+)? ?(?:ms|s|seconds?)\b/i;

export function isTimingStep(step: Pick<Step, 'given' | 'when' | 'then'>): boolean {
  return BUDGET_TEXT.test(`${step.given} ${step.when} ${step.then}`);
}

export function missedBudget(step: Pick<Step, 'given' | 'when' | 'then'>, reason: string): boolean {
  return isTimingStep(step) && MISSED_BUDGET.test(reason);
}

export async function productSpan<T>(h: { settled: () => number }, work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const settledBefore = h.settled();
  const started = performance.now();
  const value = await work();
  const ms = performance.now() - started - (h.settled() - settledBefore);
  return { value, ms: Math.max(0, Math.round(ms)) };
}
