// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Place } from '@mados/record-core';
import { safeUrl } from '@mados/shared';
import { accentProblem } from '@mados/ui/brand-colours';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { settingsOf } from './common.ts';

export const BUTTON_TEXT_MAX = 40;
export const LOGO_URL_MAX = 2000;
export const AMOUNT_PLACEHOLDER = '{amount}';

const HEX = /^#[0-9a-f]{6}$/i;

export const ThemeColour = z
  .string()
  .trim()
  .regex(HEX, 'A colour is six-digit hex, such as #1a73e8.')
  .transform((value) => value.toLowerCase());

export const LogoUrl = z
  .string()
  .trim()
  .max(LOGO_URL_MAX)
  .refine((value) => {
    if (safeUrl(value, ['https']) !== value) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.username === '' && url.password === '' && url.hostname !== '';
    } catch {
      return false;
    }
  }, 'A logo is the full https address of a picture, starting https:// and its host, such as one from the media library.');

export const ButtonText = z
  .string()
  .trim()
  .min(1)
  .max(BUTTON_TEXT_MAX)
  .refine((value) => (value.match(/\{[^}]*\}/g) ?? []).every((p) => p === AMOUNT_PLACEHOLDER), `The only placeholder the pay button's words take is ${AMOUNT_PLACEHOLDER}.`)
  .refine((value) => value.split(AMOUNT_PLACEHOLDER).length <= 2, `${AMOUNT_PLACEHOLDER} can be used once.`);

export const CheckoutTheme = z.object({
  accent: z.string().nullable(),
  background: z.string().nullable(),
  logoUrl: z.string().nullable(),
  buttonText: z.string().nullable(),
});
export type CheckoutTheme = z.output<typeof CheckoutTheme>;

export const NO_THEME: CheckoutTheme = { accent: null, background: null, logoUrl: null, buttonText: null };

const AGAINST: Record<string, string> = { surface: "the page's card", bg: "the page's background", 'accent-soft': 'a selected row' };

export function unreadableAccent(accent: string): string | null {
  const problem = accentProblem(accent);
  if (problem === null) return null;
  if (problem.foreground === 'accent-text' || problem.background === 'accent-text') {
    return `No words can be read on ${accent}: the pay button's words, light or dark, reach ${problem.ratio}:1 on it at best, and need ${problem.min}:1. Choose a darker accent.`;
  }
  const against = AGAINST[problem.background] ?? `the ${problem.background} colour`;
  return `${accent} is too light against ${against}: ${problem.ratio}:1, where ${problem.note.toLowerCase()} need ${problem.min}:1. Choose a darker accent.`;
}

export function themeIn(stored: unknown): CheckoutTheme {
  const kept = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const part = <T>(schema: z.ZodType<T>, value: unknown): T | null => {
    const read = schema.safeParse(value);
    return read.success ? read.data : null;
  };
  return {
    accent: part(ThemeColour, kept['accent']),
    background: part(ThemeColour, kept['background']),
    logoUrl: part(LogoUrl, kept['logoUrl']),
    buttonText: part(ButtonText, kept['buttonText']),
  };
}

export function themeStored(theme: CheckoutTheme): Record<string, string> {
  return Object.fromEntries(Object.entries(theme).filter((entry): entry is [string, string] => entry[1] !== null));
}

export async function checkoutTheme(db: ClientBase, place: Place): Promise<CheckoutTheme> {
  const settings: { checkout_theme?: unknown } = await settingsOf(db, place);
  return themeIn(settings.checkout_theme);
}
