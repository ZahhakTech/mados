// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const ECB_DAILY = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
export const RATES_KEPT_MS = 3 * 3_600_000;
const FAILED_KEPT_MS = 60_000;
const OLDEST_MS = 7 * 86_400_000;

export interface ExchangeRates {
  day: string;
  perEuro: ReadonlyMap<string, string>;
}

export type Exchange = () => Promise<ExchangeRates>;

export const noRate = (currency: string, why?: string): string => `no exchange rate for ${currency} could be read${why === undefined ? '' : ` (${why})`}`;

export function parseEcb(xml: string): ExchangeRates {
  const days = Array.from(xml.matchAll(/<Cube\s+time=(['"])(\d{4}-\d{2}-\d{2})\1\s*>/g), (m) => m[2] ?? '');
  const day = days[0];
  if (days.length !== 1 || day === undefined) throw new Error(`the ECB's feed names ${days.length} days, not one`);
  const perEuro = new Map<string, string>();
  for (const m of xml.matchAll(/<Cube\s+currency=(['"])([A-Z]{3})\1\s+rate=(['"])(\d{1,9}(?:\.\d{1,9})?)\3\s*\/>/g)) {
    const currency = m[2] ?? '';
    const rate = m[4] ?? '';
    if (perEuro.has(currency) || !(Number(rate) > 0)) throw new Error(`the ECB's feed gives ${currency} twice or at nothing`);
    perEuro.set(currency, rate);
  }
  if (!perEuro.has('USD')) throw new Error("the ECB's feed gives no USD rate");
  return { day, perEuro };
}

function decimal(text: string): { n: bigint; d: bigint } | null {
  const m = /^-?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (m === null) return null;
  const fraction = m[2] ?? '';
  return { n: BigInt(`${m[1] ?? '0'}${fraction}`), d: 10n ** BigInt(fraction.length) };
}

function perEuroOf(currency: string, rates: ExchangeRates): { n: bigint; d: bigint } | null {
  const c = currency.toUpperCase();
  const r = decimal(c === 'EUR' ? '1' : (rates.perEuro.get(c) ?? ''));
  return r === null || r.n <= 0n ? null : r;
}

export function usdMicros(amount: string, currency: string, rates: ExchangeRates): bigint | null {
  const a = decimal(amount);
  if (a === null) throw new Error(`Twilio gave a price we cannot read: ${amount}`);
  const usd = perEuroOf('USD', rates);
  const other = perEuroOf(currency, rates);
  if (usd === null || other === null) return null;
  const num = a.n * usd.n * other.d * 1_000_000n;
  const den = a.d * usd.d * other.n;
  return (num + den - 1n) / den;
}

export const usdText = (micros: bigint): string => `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;

function signOf(currency: string): string {
  try {
    const sign = new Intl.NumberFormat('en', { style: 'currency', currency }).formatToParts(0).find((p) => p.type === 'currency')?.value;
    return sign === undefined || /^[A-Z]+$/.test(sign) ? `${currency} ` : sign;
  } catch {
    return `${currency} `;
  }
}

export function convertedWords(amount: string, currency: string, rates: ExchangeRates): string {
  const c = currency.toUpperCase();
  const usd = Number(rates.perEuro.get('USD'));
  const other = c === 'EUR' ? 1 : Number(rates.perEuro.get(c));
  return `${signOf(c)}${amount.trim()} at the ECB's ${String(Number((usd / other).toPrecision(6)))} USD per ${c} of ${rates.day}`;
}

export function ecbRates(o: { fetch?: typeof fetch; now?: () => number } = {}): Exchange {
  const now = o.now ?? Date.now;
  let kept: { until: number; rates: Promise<ExchangeRates> } | null = null;
  const read = async (): Promise<ExchangeRates> => {
    const get = o.fetch ?? globalThis.fetch;
    let answer: Response;
    try {
      answer = await get(ECB_DAILY, { headers: { accept: 'application/xml, text/xml' }, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new Error(`the ECB's feed could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!answer.ok) throw new Error(`the ECB's feed answered ${answer.status}`);
    const rates = parseEcb(await answer.text());
    if (now() - Date.parse(`${rates.day}T00:00:00Z`) > OLDEST_MS) throw new Error(`the ECB's newest rates are of ${rates.day}, over a week ago`);
    return rates;
  };
  return () => {
    if (kept === null || now() >= kept.until) {
      const rates = read();
      const entry = { until: now() + RATES_KEPT_MS, rates };
      kept = entry;
      rates.catch(() => {
        entry.until = Math.min(entry.until, now() + FAILED_KEPT_MS);
      });
    }
    return kept.rates;
  };
}
