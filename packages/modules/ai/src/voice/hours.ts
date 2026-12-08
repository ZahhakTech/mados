// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const COUNTRY_ZONES: Readonly<Record<string, readonly string[]>> = {
  US: ['America/New_York', 'America/Los_Angeles'],
  CA: ['America/Halifax', 'America/Vancouver'],
  AU: ['Australia/Sydney', 'Australia/Perth'],
  GB: ['Europe/London'],
  IE: ['Europe/Dublin'],
  GE: ['Asia/Tbilisi'],
  DE: ['Europe/Berlin'],
  FR: ['Europe/Paris'],
  ES: ['Europe/Madrid'],
  IT: ['Europe/Rome'],
  NL: ['Europe/Amsterdam'],
  IN: ['Asia/Kolkata'],
  NZ: ['Pacific/Auckland'],
};

const CALLING_CODES: readonly [string, string][] = [
  ['+995', 'GE'],
  ['+353', 'IE'],
  ['+44', 'GB'],
  ['+49', 'DE'],
  ['+33', 'FR'],
  ['+34', 'ES'],
  ['+39', 'IT'],
  ['+31', 'NL'],
  ['+91', 'IN'],
  ['+61', 'AU'],
  ['+64', 'NZ'],
  ['+1', 'US'],
];

export const CALL_HOURS = { from: 8, to: 21 } as const;

export function zonesOf(contact: { timeZone?: string | null; address?: { country?: string | null } | null; phone?: string | null }): readonly string[] {
  if (contact.timeZone) return [contact.timeZone];
  const country = contact.address?.country?.toUpperCase();
  if (country && COUNTRY_ZONES[country]) return COUNTRY_ZONES[country];
  const code = CALLING_CODES.find(([prefix]) => contact.phone?.startsWith(prefix) ?? false)?.[1];
  return code ? (COUNTRY_ZONES[code] ?? []) : [];
}

export function inCallingHours(zones: readonly string[], at: number): boolean {
  return zones.every((zone) => {
    const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: zone }).format(new Date(at)));
    return hour >= CALL_HOURS.from && hour < CALL_HOURS.to;
  });
}
