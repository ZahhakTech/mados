// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NumberType } from './schemas.ts';

const SIMULATED: Readonly<Record<NumberType, number>> = { local: 1_150_000, mobile: 1_150_000, 'toll-free': 2_150_000 };

const OFFERED: Readonly<Record<string, readonly NumberType[]>> = {
  AR: ['toll-free'],
  AT: ['local', 'mobile', 'toll-free'],
  AU: ['local', 'mobile', 'toll-free'],
  BE: ['local', 'mobile', 'toll-free'],
  BR: ['local'],
  CA: ['local', 'toll-free'],
  CH: ['local'],
  CL: ['local'],
  CN: ['local', 'toll-free'],
  CO: ['local', 'toll-free'],
  CZ: ['toll-free'],
  DE: ['local', 'mobile'],
  DK: ['mobile'],
  ES: ['local', 'toll-free'],
  FI: ['local', 'mobile', 'toll-free'],
  FR: ['local'],
  GB: ['local', 'mobile', 'toll-free'],
  ID: ['local', 'toll-free'],
  IE: ['local'],
  IL: ['local', 'mobile', 'toll-free'],
  IT: ['toll-free'],
  JP: ['local', 'toll-free'],
  MX: ['local', 'mobile', 'toll-free'],
  MY: ['local', 'toll-free'],
  NL: ['mobile'],
  NO: ['local', 'toll-free'],
  NZ: ['local', 'toll-free'],
  PE: ['toll-free'],
  PH: ['local', 'toll-free'],
  PL: ['local'],
  PT: ['mobile'],
  RO: ['local', 'toll-free'],
  TH: ['local', 'mobile', 'toll-free'],
  US: ['local', 'toll-free'],
  ZA: ['local', 'mobile'],
};

export function offered(country: string, type?: NumberType): boolean {
  const types = OFFERED[country];
  return types !== undefined && (type === undefined || types.includes(type));
}

export function offeredCountries(): string[] {
  return Object.keys(OFFERED).sort();
}

export function monthItem(type: NumberType, country?: string | null, priced?: (item: string) => boolean): string {
  const base = `number.${type}.month`;
  if (country === undefined || country === null || country === 'US') return base;
  const own = `${base}.${country.toLowerCase()}`;
  return priced === undefined || priced(own) ? own : base;
}

export function monthLine(item: string, priced: (item: string) => boolean): string {
  const own = /^(number\.(?:local|mobile|national|toll-free)\.month)\.[a-z]{2}$/.exec(item);
  return own?.[1] === undefined || priced(item) ? item : own[1];
}

export function monthPrice(type: NumberType): number {
  return SIMULATED[type];
}
