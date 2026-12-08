// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { MoneyError, microsOfAmount } from './money.ts';

export const CURRENCY_CODE = z.string().regex(/^[A-Z]{3}$/, 'a currency code of three capital letters, such as USD');

export const MONEY_INPUT_SAID = "Money: amount in dollars (or the currency's own unit), such as 49.99, or amountMicros in millionths, such as 49990000; with its currency.";
export const MONEY_INPUT_ANY_SAID = "Money: amount in dollars (or the currency's own unit), such as 49.99, or amountMicros in millionths, such as 49990000; currency may be left out.";
export const MONEY_INPUT_WORDS: readonly string[] = [MONEY_INPUT_SAID, MONEY_INPUT_ANY_SAID];

export interface MoneyInputRules {
  currency?: z.ZodString;
  min?: number;
  max?: number;
}

type Given = { amountMicros: number; currency?: string | undefined } | { amount: number; currency?: string | undefined };

function shapes<C extends z.ZodString | z.ZodOptional<z.ZodString>>(currency: C, rules: MoneyInputRules) {
  const min = rules.min ?? Number.MIN_SAFE_INTEGER;
  const max = rules.max ?? Number.MAX_SAFE_INTEGER;
  return z.union([z.object({ amountMicros: z.number().int().min(min).max(max), currency }), z.object({ amount: z.number(), currency })]);
}

function microsOf(given: Given, rules: MoneyInputRules, ctx: z.core.$RefinementCtx<unknown>): number | null {
  if ('amountMicros' in given) return given.amountMicros;
  const problem = (message: string): null => {
    ctx.issues.push({ code: 'custom', message, input: given.amount, path: ['amount'] });
    return null;
  };
  let micros: number;
  try {
    micros = microsOfAmount(given.amount, given.currency ?? null);
  } catch (error) {
    if (error instanceof MoneyError) return problem(error.message);
    throw error;
  }
  if (rules.min !== undefined && micros < rules.min) return problem(rules.min === 0 ? 'An amount here is 0 or more.' : 'That amount is below the least allowed here.');
  if (rules.max !== undefined && micros > rules.max) return problem('That amount is above the most allowed here.');
  return micros;
}

export function moneyInput(rules: MoneyInputRules = {}) {
  return shapes(rules.currency ?? CURRENCY_CODE, rules)
    .transform((given, ctx): { amountMicros: number; currency: string } => {
      const amountMicros = microsOf(given, rules, ctx);
      return amountMicros === null ? z.NEVER : { amountMicros, currency: given.currency };
    })
    .describe(MONEY_INPUT_SAID);
}

export function moneyInputAnyCurrency(rules: MoneyInputRules = {}) {
  return shapes((rules.currency ?? CURRENCY_CODE).optional(), rules)
    .transform((given, ctx): { amountMicros: number; currency?: string } => {
      const amountMicros = microsOf(given, rules, ctx);
      if (amountMicros === null) return z.NEVER;
      return given.currency === undefined ? { amountMicros } : { amountMicros, currency: given.currency };
    })
    .describe(MONEY_INPUT_ANY_SAID);
}
