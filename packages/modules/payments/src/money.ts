// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { currencyDisplay } from '@mados/shared/money';
import { ToolError } from '@mados/tools';

export const MICROS = 1_000_000;

export interface Money {
  amountMicros: number;
  currency: string;
}

function refuse(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export function exact(amount: Money, path = 'amount'): Money {
  if (!Number.isSafeInteger(amount.amountMicros)) {
    throw refuse(path, `That amount is too large: amounts stay below ${Math.floor(Number.MAX_SAFE_INTEGER / MICROS)} ${amount.currency}.`);
  }
  return amount;
}

export function sameCurrency(a: Money, b: Money, path = 'amount'): void {
  if (a.currency !== b.currency) throw refuse(path, `Amounts in ${a.currency} and ${b.currency} cannot be put together; use one currency.`);
}

export function add(a: Money, b: Money, path = 'amount'): Money {
  sameCurrency(a, b, path);
  return exact({ amountMicros: exact(a, path).amountMicros + exact(b, path).amountMicros, currency: a.currency }, path);
}

export function subtract(a: Money, b: Money, path = 'amount'): Money {
  sameCurrency(a, b, path);
  return exact({ amountMicros: exact(a, path).amountMicros - exact(b, path).amountMicros, currency: a.currency }, path);
}

export function times(a: Money, quantity: number, path = 'amount'): Money {
  if (!Number.isSafeInteger(quantity)) throw refuse(path, 'A quantity is a whole number.');
  return exact({ amountMicros: exact(a, path).amountMicros * quantity, currency: a.currency }, path);
}

export function sum(currency: string, amounts: readonly Money[], path = 'amount'): Money {
  return amounts.reduce((total, a) => add(total, a, path), { amountMicros: 0, currency });
}

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

export function minorUnit(currency: string): number {
  if (ZERO_DECIMAL.has(currency)) return MICROS;
  if (THREE_DECIMAL.has(currency)) return 1_000;
  return 10_000;
}

export function isWholeMinor(amountMicros: number, currency: string): boolean {
  return Number.isSafeInteger(amountMicros) && amountMicros % minorUnit(currency) === 0;
}

export function roundMinor(amountMicros: number, currency: string): number {
  const unit = minorUnit(currency);
  const sign = amountMicros < 0 ? -1 : 1;
  const abs = Math.abs(amountMicros);
  return sign * Math.floor((abs + unit / 2) / unit) * unit;
}

export function floorMinor(amountMicros: number, currency: string): number {
  const unit = minorUnit(currency);
  return Math.floor(amountMicros / unit) * unit;
}

export function share(amountMicros: number, numerator: number, denominator: number, currency: string): number {
  const result = (BigInt(amountMicros) * BigInt(numerator) * 2n + BigInt(denominator)) / (BigInt(denominator) * 2n);
  return exact({ amountMicros: roundMinor(Number(result), currency), currency }).amountMicros;
}

export function allot(totalMicros: number, weights: readonly number[], currency: string): number[] {
  const unit = BigInt(minorUnit(currency));
  const total = BigInt(exact({ amountMicros: totalMicros, currency }).amountMicros);
  const parts = weights.map((w) => (Number.isSafeInteger(w) && w > 0 ? BigInt(w) : 0n));
  const whole = parts.reduce((a, b) => a + b, 0n);
  if (whole === 0n || total <= 0n) return weights.map(() => 0);
  const units = total / unit;
  const shares = parts.map((w) => (units * w) / whole);
  const rest = parts.map((w, i) => ({ i, left: (units * w) % whole }));
  let over = units - shares.reduce((a, b) => a + b, 0n);
  for (const { i } of rest.sort((a, b) => (a.left === b.left ? a.i - b.i : a.left > b.left ? -1 : 1))) {
    if (over <= 0n) break;
    shares[i] = (shares[i] ?? 0n) + 1n;
    over -= 1n;
  }
  const out = shares.map((s) => Number(s * unit));
  const loose = Number(total % unit);
  if (loose !== 0) {
    let most = 0;
    for (let i = 1; i < out.length; i++) if ((out[i] ?? 0) > (out[most] ?? 0)) most = i;
    out[most] = (out[most] ?? 0) + loose;
  }
  return out;
}

export function money(amountMicros: number | string | bigint, currency: string): Money {
  return { amountMicros: Number(amountMicros), currency };
}

export function format(amountMicros: number, currency: string): string {
  const unit = minorUnit(currency);
  const decimals = unit === MICROS ? 0 : unit === 1_000 ? 3 : 2;
  const negative = amountMicros < 0;
  const abs = Math.abs(amountMicros);
  const whole = Math.floor(abs / MICROS);
  const fraction = Math.floor((abs % MICROS) / unit)
    .toString()
    .padStart(decimals, '0');
  return `${negative ? '-' : ''}${whole}${decimals ? `.${fraction}` : ''} ${currency}`;
}

export function shown(amountMicros: number, currency: string): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency, currencyDisplay: currencyDisplay('en-GB', currency) }).format(amountMicros / MICROS);
}
