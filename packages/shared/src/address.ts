// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface PostalAddress {
  lines: readonly string[];
  city: string;
  region?: string | null | undefined;
  postalCode?: string | null | undefined;
  country: string;
}

const POSTCODE_FIRST = new Set(['AD', 'AT', 'BE', 'CH', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FO', 'FR', 'GL', 'GR', 'HR', 'HU', 'IS', 'LI', 'LT', 'LU', 'LV', 'MC', 'NL', 'NO', 'PL', 'PT', 'SE', 'SI', 'SK', 'SM', 'VA']);
const POSTCODE_FIRST_REGION_AFTER = new Set(['IT']);
const POSTCODE_BELOW = new Set(['GB', 'GG', 'IM', 'JE', 'IE']);

export function addressLines(address: PostalAddress, countryName: (code: string) => string = (code) => code): string[] {
  const city = address.city.trim();
  const postal = address.postalCode?.trim() ?? '';
  const given = address.region?.trim() ?? '';
  const region = given.toLocaleLowerCase() === city.toLocaleLowerCase() ? '' : given;
  const words = (...parts: string[]) => parts.filter((p) => p !== '').join(' ');
  const country = address.country.toUpperCase();
  let town: string[];
  if (POSTCODE_FIRST.has(country)) town = [words(postal, city)];
  else if (POSTCODE_FIRST_REGION_AFTER.has(country)) town = [words(postal, city, region)];
  else if (POSTCODE_BELOW.has(country)) town = [city, region, postal];
  else town = [[city, words(region, postal)].filter((p) => p !== '').join(', ')];
  return [...address.lines.map((l) => l.trim()), ...town, address.country ? countryName(address.country) : ''].filter((l) => l !== '');
}
