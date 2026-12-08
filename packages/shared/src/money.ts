// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const MICROS = 1_000_000;

export interface Money {
  amountMicros: number;
  currency: string;
}

export class MoneyError extends Error {
  readonly path: string;
  readonly reason: 'currency' | 'range' | 'quantity';
  constructor(path: string, reason: MoneyError['reason'], message: string) {
    super(message);
    this.name = 'MoneyError';
    this.path = path;
    this.reason = reason;
  }
}

export function exact(amount: Money, path = 'amount'): Money {
  if (!Number.isSafeInteger(amount.amountMicros)) {
    throw new MoneyError(path, 'range', `That amount is too large: amounts stay below ${Math.floor(Number.MAX_SAFE_INTEGER / MICROS)} ${amount.currency}.`);
  }
  return amount;
}

export function sameCurrency(a: { currency: string }, b: { currency: string }): boolean {
  return a.currency === b.currency;
}

export function requireSameCurrency(a: Money, b: Money, path = 'amount'): void {
  if (!sameCurrency(a, b)) throw new MoneyError(path, 'currency', `Amounts in ${a.currency} and ${b.currency} cannot be put together; use one currency.`);
}

export function add(a: Money, b: Money, path = 'amount'): Money {
  requireSameCurrency(a, b, path);
  return exact({ amountMicros: exact(a, path).amountMicros + exact(b, path).amountMicros, currency: a.currency }, path);
}

export function subtract(a: Money, b: Money, path = 'amount'): Money {
  requireSameCurrency(a, b, path);
  return exact({ amountMicros: exact(a, path).amountMicros - exact(b, path).amountMicros, currency: a.currency }, path);
}

export function times(a: Money, quantity: number, path = 'amount'): Money {
  if (!Number.isSafeInteger(quantity)) throw new MoneyError(path, 'quantity', 'A quantity is a whole number.');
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

export function decimalsOf(currency: string): number {
  const unit = minorUnit(currency);
  return unit === MICROS ? 0 : unit === 1_000 ? 3 : 2;
}

const WRITTEN = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/;

export function microsOfAmount(amount: number, currency: string | null, path = 'amount'): number {
  const written = Number.isFinite(amount) ? WRITTEN.exec(String(amount)) : null;
  if (written === null) throw new MoneyError(path, 'range', "An amount is a number in the currency's own unit, such as 49.99.");
  const [, sign = '', whole = '', fraction = '', exponent = '+0'] = written;
  const digits = `${whole}${fraction}`.replace(/0+$/, '');
  const point = whole.length + Number(exponent);
  const places = Math.max(digits.length - point, 0);
  const most = currency === null ? 6 : decimalsOf(currency);
  if (places > most) {
    const which = currency === null ? 'An amount' : `A ${currency} amount`;
    throw new MoneyError(path, 'range', most === 0 ? `${which} is a whole number: ${String(amount)} has decimals.` : `${which} has at most ${most} decimal places: ${String(amount)} has ${places}.`);
  }
  const micros = digits === '' ? 0n : BigInt(digits) * 10n ** BigInt(point - digits.length + 6);
  const signed = sign === '-' ? -micros : micros;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new MoneyError(path, 'range', `That amount is too large: amounts stay below ${Math.floor(Number.MAX_SAFE_INTEGER / MICROS)}${currency === null ? '' : ` ${currency}`}.`);
  }
  return Number(signed);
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

export function money(amountMicros: number | string | bigint, currency: string): Money {
  return { amountMicros: Number(amountMicros), currency };
}

const signCounts = new Map<string, Map<string, number>>();
const displays = new Map<string, 'symbol' | 'narrowSymbol'>();

function signOf(locale: string, currency: string, currencyDisplay: 'symbol' | 'narrowSymbol'): string | undefined {
  return new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay }).formatToParts(0).find((p) => p.type === 'currency')?.value;
}

function signableCodes(locale: string): Set<string> {
  const codes = new Set(Intl.supportedValuesOf('currency'));
  const names = [new Intl.DisplayNames([locale], { type: 'currency', fallback: 'none' }), new Intl.DisplayNames(['en'], { type: 'currency', fallback: 'none' })];
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      for (let c = 65; c <= 90; c++) {
        const code = String.fromCharCode(a, b, c);
        if (names.some((n) => n.of(code) !== undefined)) codes.add(code);
      }
    }
  }
  return codes;
}

export function currencyDisplay(locale: string, currency: string): 'symbol' | 'narrowSymbol' {
  const key = `${locale}|${currency}`;
  const known = displays.get(key);
  if (known) return known;
  let display: 'symbol' | 'narrowSymbol' = 'symbol';
  try {
    if (signOf(locale, currency, 'symbol') === currency) {
      let counts = signCounts.get(locale);
      if (!counts) {
        counts = new Map();
        for (const code of signableCodes(locale)) {
          const sign = signOf(locale, code, 'narrowSymbol');
          if (sign !== undefined && sign !== code) counts.set(sign, (counts.get(sign) ?? 0) + 1);
        }
        signCounts.set(locale, counts);
      }
      const narrow = signOf(locale, currency, 'narrowSymbol');
      if (narrow !== undefined && narrow !== currency && counts.get(narrow) === 1) display = 'narrowSymbol';
    }
  } catch {
  }
  displays.set(key, display);
  return display;
}

export function format(amountMicros: number | bigint, currency: string): string {
  const unit = BigInt(minorUnit(currency));
  const decimals = decimalsOf(currency);
  const micros = BigInt(amountMicros);
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;
  const whole = abs / BigInt(MICROS);
  const fraction = ((abs % BigInt(MICROS)) / unit).toString().padStart(decimals, '0');
  return `${negative ? '-' : ''}${whole.toString()}${decimals ? `.${fraction}` : ''} ${currency}`;
}

export type Micros = number | bigint | string;

export function microsOf(value: Micros): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  const text = value.trim();
  const whole = /^[+-]?\d+/.exec(text)?.[0];
  return whole === undefined ? 0n : BigInt(whole);
}

export function totalOf(amounts: readonly Micros[]): bigint {
  let total = 0n;
  for (const a of amounts) total += microsOf(a);
  return total;
}

export function totalsByCurrency(items: readonly { amountMicros: Micros; currency: string }[]): { currency: string; amountMicros: bigint }[] {
  const by = new Map<string, bigint>();
  for (const i of items) by.set(i.currency, (by.get(i.currency) ?? 0n) + microsOf(i.amountMicros));
  return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, amountMicros]) => ({ currency, amountMicros }));
}

export function asNumber(micros: bigint): { amountMicros: number; exact: boolean } {
  const amountMicros = Number(micros);
  return { amountMicros, exact: Number.isSafeInteger(amountMicros) && BigInt(amountMicros) === micros };
}
