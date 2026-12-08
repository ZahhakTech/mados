// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { getExampleNumber, isSupportedCountry, parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';
import examples from 'libphonenumber-js/mobile/examples';
import { isTimeZone, offsetAt } from './local-time.ts';

export const DEFAULT_PHONE_COUNTRY = 'US';

const TYPED = /^[+\d\s().\-/]+$/;

export function normalisePhone(raw: string, country: string | null = DEFAULT_PHONE_COUNTRY): string | null {
  const text = raw.trim();
  if (text === '' || !TYPED.test(text)) return null;
  const written = text.startsWith('00') ? `+${text.slice(2)}` : text;
  const region: CountryCode = country !== null && isSupportedCountry(country) ? country : DEFAULT_PHONE_COUNTRY;
  const parsed = parsePhoneNumberFromString(written, region);
  return parsed?.isPossible() ? parsed.number : null;
}

export function dialablePhone(raw: string, country: string | null = DEFAULT_PHONE_COUNTRY): string | null {
  const phone = normalisePhone(raw, country);
  return phone !== null && parsePhoneNumberFromString(phone)?.isValid() === true ? phone : null;
}

export function displayPhone(phone: string, country: string | null = null): string {
  const parsed = parsePhoneNumberFromString(phone.trim());
  if (!parsed) return phone;
  const national = country !== null && (parsed.country === country ||
    (parsed.countryCallingCode === '44' && ['GB', 'GG', 'IM', 'JE'].includes(country)));
  return national ? parsed.formatNational() : parsed.formatInternational();
}

export function examplePhone(country: string | null = DEFAULT_PHONE_COUNTRY): string {
  const region: CountryCode = country !== null && isSupportedCountry(country) ? country : DEFAULT_PHONE_COUNTRY;
  return (getExampleNumber(region, examples) ?? getExampleNumber(DEFAULT_PHONE_COUNTRY, examples))?.formatInternational() ?? '';
}

export function isE164(value: string): boolean {
  return value.startsWith('+') && normalisePhone(value) === value;
}

export function phoneCountry(phone: string): string | null {
  return parsePhoneNumberFromString(phone.trim())?.country ?? null;
}

export function phoneCallingCode(phone: string): string | null {
  return parsePhoneNumberFromString(phone.trim())?.countryCallingCode ?? null;
}

type WithZones = Intl.Locale & { getTimeZones?: () => string[] | undefined; timeZones?: string[] | undefined };

const HALF_YEAR_MS = 182 * 86_400_000;

export function phoneTimeZone(phone: string, now: number): string | null {
  const country = parsePhoneNumberFromString(phone.trim())?.country;
  if (country === undefined) return null;
  const locale = new Intl.Locale(`und-${country}`) as WithZones;
  const zones = locale.getTimeZones?.() ?? locale.timeZones ?? [];
  const first = zones[0];
  if (first === undefined) return null;
  const oneClock = [now, now + HALF_YEAR_MS].every((at) => zones.every((zone) => offsetAt(at, zone) === offsetAt(at, first)));
  return oneClock ? first : null;
}

export function contactZone(contact: { timeZone?: unknown; phone?: unknown }, now: number): string | null {
  const own = contact.timeZone;
  if (typeof own === 'string' && isTimeZone(own)) return own;
  return typeof contact.phone === 'string' ? phoneTimeZone(contact.phone, now) : null;
}
