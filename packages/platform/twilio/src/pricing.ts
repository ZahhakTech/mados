// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TwilioClient } from './client.ts';
import { priceMicros } from './billing.ts';
import { ecbRates, noRate, usdMicros, type Exchange } from './fx.ts';

type NumberType = 'local' | 'mobile' | 'toll-free';

export const PRICES_KEPT_MS = 3 * 3_600_000;
export const FAILED_KEPT_MS = 5 * 60_000;

const TWILIO_TYPE: Readonly<Record<NumberType, string>> = { local: 'local', mobile: 'mobile', 'toll-free': 'toll free' };

interface CountryPrices {
  phone_number_prices?: { number_type?: unknown; base_price?: unknown; current_price?: unknown }[];
  price_unit?: unknown;
}

export interface NumberPrices {
  month(type: NumberType, country: string): Promise<number | null>;
}

export function numberPrices(client: TwilioClient, now: () => number = Date.now, exchange: Exchange = ecbRates({ now })): NumberPrices {
  const kept = new Map<string, { until: number; prices: Map<string, number> }>();
  const read = async (country: string): Promise<Map<string, number>> => {
    const answer = (await client.call({ host: 'pricing', method: 'GET', path: `/v1/PhoneNumbers/Countries/${encodeURIComponent(country)}` })) as CountryPrices | null;
    const prices = new Map<string, number>();
    const unit = typeof answer?.price_unit === 'string' ? answer.price_unit.toUpperCase() : 'USD';
    const refused = (why?: string, cause?: unknown) => new Error(`Twilio priced numbers in ${country} in ${unit}, not USD, and ${noRate(unit, why)}`, { cause });
    for (const p of answer?.phone_number_prices ?? []) {
      const price = p.current_price ?? p.base_price;
      const text = typeof price === 'number' ? price.toFixed(6) : typeof price === 'string' ? price : null;
      if (typeof p.number_type !== 'string' || text === null || text === '') continue;
      let micros: bigint | null;
      if (unit === 'USD') micros = priceMicros(text);
      else {
        const rates = await exchange().catch((error: unknown) => {
          throw refused(error instanceof Error ? error.message : String(error), error);
        });
        micros = usdMicros(text, unit, rates);
      }
      if (micros === null) throw refused();
      prices.set(p.number_type.toLowerCase(), Number(micros));
    }
    return prices;
  };
  return {
    async month(type, country) {
      const iso = country.toUpperCase();
      let entry = kept.get(iso);
      if (entry === undefined || now() >= entry.until) {
        try {
          entry = { until: now() + PRICES_KEPT_MS, prices: await read(iso) };
        } catch {
          entry = { until: now() + FAILED_KEPT_MS, prices: entry?.prices ?? new Map<string, number>() };
        }
        kept.set(iso, entry);
      }
      return entry.prices.get(TWILIO_TYPE[type]) ?? null;
    },
  };
}
