// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type Millionths = bigint;

export const PER_UNIT = 1_000_000n;

export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError('ceilDiv needs a positive divisor');
  if (a <= 0n) return -(-a / b);
  return (a + b - 1n) / b;
}

export function roundDownToMinor(amount: Millionths, decimals: number): Millionths {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 6) throw new RangeError(`bad currency decimals ${decimals}`);
  const step = 10n ** BigInt(6 - decimals);
  if (amount >= 0n) return (amount / step) * step;
  return -(((-amount + step - 1n) / step) * step);
}

export function formatMinor(amount: Millionths, decimals = 2, symbol = '$'): string {
  const rounded = roundDownToMinor(amount < 0n ? -amount : amount, decimals);
  const units = rounded / PER_UNIT;
  const frac = (rounded % PER_UNIT).toString().padStart(6, '0').slice(0, decimals);
  return `${amount < 0n ? '-' : ''}${symbol}${units}${decimals > 0 ? `.${frac}` : ''}`;
}
