// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface TextingCountry {
  twoWay: boolean;
  ownNumbers: boolean;
  fromAbroad: 'kept' | 'replaced' | 'none';
  senderName: 'free' | 'registered' | 'replaced' | 'none';
  registrationWeeks?: number | null;
  marketingHours?: string;
  rules: string[];
}

const ALWAYS = 'Text only people who agreed to hear from the business, during their daytime unless it is urgent, and offer a way to stop in their language.';

export const TEXTING_COUNTRIES: Readonly<Record<string, TextingCountry>> = {
  AT: { twoWay: true, ownNumbers: true, fromAbroad: 'none', senderName: 'registered', registrationWeeks: 4, rules: ['Sender names must be registered with the regulator RTR; unregistered ones are blocked since 1 October 2026.'] },
  BE: { twoWay: true, ownNumbers: true, fromAbroad: 'replaced', senderName: 'none', rules: ['Gambling and betting only for licensed companies.'] },
  BG: { twoWay: false, ownNumbers: false, fromAbroad: 'replaced', senderName: 'free', rules: ['Marketing texts must say how to opt out by text: a number or an unsubscribe link.'] },
  CY: { twoWay: false, ownNumbers: false, fromAbroad: 'replaced', senderName: 'free', rules: ['Texts do not reach Northern Cyprus.'] },
  CZ: {
    twoWay: true,
    ownNumbers: false,
    fromAbroad: 'none',
    senderName: 'registered',
    registrationWeeks: 3,
    rules: ['T-Mobile and O2 block every unregistered sender since 14 July 2025: text with a registered sender name.'],
  },
  DE: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: ['German mobile numbers are sold to businesses only.'] },
  DK: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: ['Gambling and betting only for licensed companies.'] },
  EE: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: [] },
  ES: { twoWay: true, ownNumbers: false, fromAbroad: 'kept', senderName: 'registered', registrationWeeks: 4, rules: ['Sender names must be in the CNMC alias registry; unregistered ones are blocked since 15 September 2026.'] },
  FI: {
    twoWay: true,
    ownNumbers: false,
    fromAbroad: 'replaced',
    senderName: 'registered',
    registrationWeeks: 3,
    rules: ['Every sender must be registered: since 2 November 2026 unregistered sender names are blocked or shown as spam, and unregistered Finnish numbers are blocked.', 'No gambling or lottery texts.'],
  },
  FR: {
    twoWay: true,
    ownNumbers: false,
    fromAbroad: 'replaced',
    senderName: 'registered',
    registrationWeeks: null,
    marketingHours: '08:00 to 21:30, Monday to Saturday; never on Sundays or public holidays',
    rules: [
      'Business texts must come from a sender name, with a letter of authorisation (AF2M).',
      'The way to opt out may be a web link, never a mobile number.',
      'No texts offering energy-saving or housing adaptation work.',
    ],
  },
  GB: {
    twoWay: true,
    ownNumbers: true,
    fromAbroad: 'none',
    senderName: 'free',
    rules: ['Marketing texts need the person’s prior consent and a simple, free way to opt out in every text (PECR).', 'Generic sender names such as INFO or SMS are blocked.'],
  },
  GE: { twoWay: false, ownNumbers: false, fromAbroad: 'none', senderName: 'free', rules: ['Only a sender name reaches Georgian phones: no number, ours or another country’s, texts there, and nobody can reply.'] },
  GR: { twoWay: false, ownNumbers: false, fromAbroad: 'none', senderName: 'free', rules: ['Generic sender names are blocked.'] },
  HR: { twoWay: false, ownNumbers: false, fromAbroad: 'kept', senderName: 'free', rules: ['A1 may show a generic sender name in place of yours.'] },
  HU: { twoWay: true, ownNumbers: true, fromAbroad: 'replaced', senderName: 'replaced', rules: [] },
  IE: {
    twoWay: true,
    ownNumbers: false,
    fromAbroad: 'replaced',
    senderName: 'registered',
    registrationWeeks: 2,
    rules: ['Sender names must be registered with ComReg; unregistered ones are shown as “Likely Scam”.'],
  },
  IT: {
    twoWay: true,
    ownNumbers: true,
    fromAbroad: 'none',
    senderName: 'free',
    marketingHours: '08:00 to 22:00, Monday to Saturday; never on Sundays',
    rules: [],
  },
  LT: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: [] },
  LU: { twoWay: false, ownNumbers: false, fromAbroad: 'kept', senderName: 'free', rules: [] },
  LV: { twoWay: false, ownNumbers: false, fromAbroad: 'kept', senderName: 'free', rules: [] },
  MT: { twoWay: false, ownNumbers: false, fromAbroad: 'kept', senderName: 'free', rules: [] },
  NL: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: [] },
  PL: { twoWay: true, ownNumbers: false, fromAbroad: 'replaced', senderName: 'free', rules: ['Link shorteners such as bit.ly are not allowed.', 'Generic sender names are filtered.'] },
  PT: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: [] },
  RO: {
    twoWay: false,
    ownNumbers: false,
    fromAbroad: 'replaced',
    senderName: 'registered',
    registrationWeeks: 4,
    rules: ['Telekom Romania takes only registered sender names; the carrier may charge a registration fee.', 'Texts with links are filtered unless the link is registered with the sender name.'],
  },
  SE: { twoWay: true, ownNumbers: true, fromAbroad: 'kept', senderName: 'free', rules: ['No gambling, lottery or adult texts.'] },
  SI: { twoWay: false, ownNumbers: false, fromAbroad: 'kept', senderName: 'free', rules: [] },
  SK: { twoWay: false, ownNumbers: false, fromAbroad: 'replaced', senderName: 'free', rules: [] },
};

export const TEXTING_RULE = ALWAYS;

export function textingCountry(country: string | null): TextingCountry | null {
  return country === null ? null : (TEXTING_COUNTRIES[country] ?? null);
}
