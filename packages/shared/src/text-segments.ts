// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { parsePhoneNumberFromString } from 'libphonenumber-js';

const GSM_BASIC = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const GSM_EXTENSION = new Set('^{}\\[~]|€\f');

export type TextEncoding = 'gsm-7' | 'ucs-2';

const CAPACITY: Readonly<Record<TextEncoding, { single: number; part: number }>> = {
  'gsm-7': { single: 160, part: 153 },
  'ucs-2': { single: 70, part: 67 },
};
const TOLL_FREE_PART: Readonly<Record<TextEncoding, number>> = { 'gsm-7': 152, 'ucs-2': 66 };
const TOLL_FREE = /^\+18(00|33|44|55|66|77|88)\d{7}$/;

export function textSegments(body: string, from?: string | null): { segments: number; encoding: TextEncoding } {
  const chars = [...body];
  if (chars.length === 0) return { segments: 0, encoding: 'gsm-7' };
  const gsm = chars.every((c) => GSM_BASIC.has(c) || GSM_EXTENSION.has(c));
  const encoding: TextEncoding = gsm ? 'gsm-7' : 'ucs-2';
  const units = chars.map((c) => (gsm ? (GSM_EXTENSION.has(c) ? 2 : 1) : c.length));
  const total = units.reduce((t, u) => t + u, 0);
  const single = CAPACITY[encoding].single;
  const part = typeof from === 'string' && TOLL_FREE.test(from) ? TOLL_FREE_PART[encoding] : CAPACITY[encoding].part;
  if (total <= single) return { segments: 1, encoding };
  let segments = 1;
  let used = 0;
  for (const u of units) {
    if (used + u > part) {
      segments++;
      used = 0;
    }
    used += u;
  }
  return { segments, encoding };
}

export const TEXT_ITEM = 'sms.out';

const TEXTED_AS: Readonly<Record<string, string>> = { GG: 'GB', JE: 'GB', IM: 'GB', AX: 'FI' };

export function textCountryOf(phone: string): string | null {
  const parsed = parsePhoneNumberFromString(phone.trim());
  const country = parsed?.country ?? parsed?.getPossibleCountries()[0] ?? null;
  return country === null ? null : (TEXTED_AS[country] ?? country);
}

export function textItem(to?: string | null, base: 'sms.out' | 'mms.out' = TEXT_ITEM): string {
  if (to === undefined || to === null) return base;
  const country = textCountryOf(to);
  return country === 'US' ? base : `${base}.${(country ?? 'ZZ').toLowerCase()}`;
}

export function textCharge(body: string, to?: string | null, from?: string | null): { item: string; units: number } {
  return { item: textItem(to), units: Math.max(1, textSegments(body, from).segments) };
}

export function withFooter(body: string, footer: string | null): string {
  if (footer === null || footer === '') return body;
  return body.trim() === '' ? footer : `${body}\n\n${footer}`;
}
