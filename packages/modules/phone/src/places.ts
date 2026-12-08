// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AREA_CODES, TOLL_FREE_CODES } from './area-codes.ts';
import type { NumberType } from './schemas.ts';

const BY_AREA_CODE: ReadonlySet<string> = new Set(['US', 'CA']);

export type SearchBy = 'areaCode' | 'locality' | null;

export interface Place {
  value: string;
  name: string;
}

export function searchBy(country: string, type: NumberType | undefined): SearchBy {
  if (BY_AREA_CODE.has(country)) return type === 'mobile' ? null : 'areaCode';
  return type === 'mobile' || type === 'toll-free' ? null : 'locality';
}

export function tollFreePlaces(): Place[] {
  return TOLL_FREE_CODES.map((code) => ({ value: code, name: 'Toll-free' }));
}

export function areaCodePlaces(country: string): Place[] {
  return AREA_CODES.filter(([, c]) => c === country).map(([code, , region, cities]) => ({ value: code, name: [...cities, region].join(', ') }));
}

export function localityPlaces(offers: readonly { country: string; region: string | null; locality?: string | null }[]): Place[] {
  const named = new Map<string, string>();
  for (const o of offers) {
    const town = o.locality?.trim();
    if (!town || named.has(town)) continue;
    const region = o.region?.trim();
    named.set(town, region && region !== o.country && region !== town ? `${town}, ${region}` : town);
  }
  return [...named].map(([value, name]) => ({ value, name })).sort((a, b) => a.name.localeCompare(b.name));
}

export function containsPattern(raw: string): string | null {
  const pattern = raw.replace(/[\s\-.()]/g, '');
  if (pattern.length < 2 || pattern.length > 16) return null;
  const parts = /^([+*%])?([0-9A-Za-z]+)([$*%])?$/.exec(pattern);
  if (parts === null) return null;
  const wildcard = /[*%]/.test(pattern);
  return wildcard && (parts[2]?.length ?? 0) < 2 ? null : pattern;
}

export function inTown<T extends { locality?: string | null }>(offers: readonly T[], town: string): T[] | null {
  if (offers.length > 0 && offers.every((o) => o.locality === undefined || o.locality === null)) return null;
  const want = town.trim().toLowerCase();
  return offers.filter((o) => o.locality?.trim().toLowerCase() === want);
}

export interface KeptTown {
  place: Place;
  seen: number;
}

export function keptTowns(before: readonly KeptTown[], found: readonly Place[], now: number, keepMs: number, most: number): KeptTown[] {
  const kept = new Map<string, KeptTown>();
  for (const place of found) kept.set(place.value, { place, seen: now });
  for (const town of before) if (!kept.has(town.place.value) && now - town.seen < keepMs) kept.set(town.place.value, town);
  return [...kept.values()].sort((a, b) => b.seen - a.seen).slice(0, most);
}

const TOWN = /^[\p{L}\p{M}][\p{L}\p{M}\s'’.,&()/-]{0,79}$/u;

const TYPE_WORDS: Readonly<Record<NumberType, string>> = { local: 'Local', mobile: 'Mobile', 'toll-free': 'Toll-free' };

export function searchProblem(query: { country: string; type?: NumberType | undefined; areaCode?: string | undefined; locality?: string | undefined; contains?: string | undefined }): { field: string; message: string } | null {
  const by = searchBy(query.country, query.type);
  const places = 'phone-numbers.places lists the places to pick from.';
  const code = query.areaCode?.trim();
  if (code !== undefined && query.type === 'toll-free' && BY_AREA_CODE.has(query.country)) {
    if (!TOLL_FREE_CODES.includes(code)) return { field: 'areaCode', message: `"${code}" is not a toll-free code. Toll-free numbers are searched by ${TOLL_FREE_CODES.join(', ')}, or without one.` };
  } else if (code !== undefined) {
    if (by === null) return { field: 'areaCode', message: `${TYPE_WORDS[query.type ?? 'local']} numbers are not searched by area code. Search without one.` };
    if (by !== 'areaCode') return { field: 'areaCode', message: `Only US and Canadian numbers are searched by area code; numbers elsewhere by town or city (locality). ${places}` };
    if (!/^\d{3}$/.test(code)) return { field: 'areaCode', message: `"${code}" is not an area code: an area code is three digits, such as 212. ${places}` };
    if (TOLL_FREE_CODES.includes(code)) return { field: 'areaCode', message: `${code} is a toll-free code: search toll-free numbers (type toll-free) with it.` };
    if (!AREA_CODES.some(([c, country]) => c === code && country === query.country)) return { field: 'areaCode', message: `${code} is not an area code in service in ${query.country === 'US' ? 'the US' : 'Canada'}. ${places}` };
  }
  if (query.locality !== undefined) {
    const town = query.locality.trim();
    if (query.type === 'mobile' || query.type === 'toll-free') return { field: 'locality', message: `${TYPE_WORDS[query.type]} numbers are not searched by town or city. Search without one.` };
    if (by === null) return { field: 'locality', message: `${TYPE_WORDS[query.type ?? 'local']} numbers are not searched by town or city. Search without one.` };
    if (by !== 'locality') return { field: 'locality', message: `US and Canadian numbers are searched by area code, not by town or city. ${places}` };
    if (!TOWN.test(town)) return { field: 'locality', message: `"${town}" is not a town or city. ${places}` };
  }
  if (query.contains !== undefined && containsPattern(query.contains) === null) {
    return {
      field: 'contains',
      message: `"${query.contains.trim()}" is not a pattern the carrier searches by. Give 2 to 16 digits or letters the number has in it (such as 555 or FLOWERS); + first matches its start and $ last its end; * (one character) or % (any run) only at either end, with at least two digits or letters, and never two of + $ * % side by side.`,
    };
  }
  return null;
}

export function refusedField(reason: string): string {
  if (/AreaCode/i.test(reason)) return 'areaCode';
  if (/InLocality|Locality/i.test(reason)) return 'locality';
  if (/Contains/i.test(reason)) return 'contains';
  return 'country';
}
