// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const ADDRESS = /^[^@\s\p{Cc}<>"(),;:[\]\\]+@[^@\s\p{Cc}<>"(),;:[\]\\.]+(\.[^@\s\p{Cc}<>"(),;:[\]\\.]+)+$/u;

const INVISIBLE = /\p{Cf}/gu;

const MAX_LENGTH = 320;

export function normaliseEmail(raw: string): string | null {
  const value = raw.replace(INVISIBLE, '').normalize('NFC').trim().toLowerCase();
  return value.length <= MAX_LENGTH && ADDRESS.test(value) ? value : null;
}

export function isEmail(raw: string): boolean {
  return normaliseEmail(raw) !== null;
}

export const EMAIL_VERDICTS = ['pass', 'fail', 'gray', 'processing-failed'] as const;
export type EmailVerdict = (typeof EMAIL_VERDICTS)[number];

export interface SenderAuthentication {
  spf: EmailVerdict | null;
  dkim: EmailVerdict | null;
  dmarc: EmailVerdict | null;
}

export function senderProven(found: SenderAuthentication | null | undefined): boolean {
  if (!found) return false;
  return found.dmarc === 'pass' || (found.dmarc !== 'fail' && found.spf === 'pass' && found.dkim === 'pass');
}

export function sentByMachine(headers: readonly { name: string; value: string }[]): boolean {
  return headers.some(({ name, value }) => {
    const key = name.trim().toLowerCase();
    const said = value.trim().toLowerCase();
    if (key === 'auto-submitted') return said !== '' && said.split(';')[0]?.trim() !== 'no';
    if (key === 'x-autoreply' || key === 'x-autorespond') return said !== '' && said !== 'no';
    return key === 'precedence' && ['auto_reply', 'bulk', 'junk'].includes(said);
  });
}

export const AUTO_GENERATED: Readonly<Record<string, string>> = { 'Auto-Submitted': 'auto-generated' };
