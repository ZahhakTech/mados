// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { own } from './own.ts';

export const SHOWN_TWICE: Readonly<Record<string, string>> = { email: 'emails', emails: 'email', phone: 'phones', phones: 'phone' };

export const TOLD_OF: Readonly<Record<string, readonly string[]>> = {
  email: ['emailStatus', 'emailCheckedAt'],
  emails: ['emailStatus', 'emailCheckedAt'],
  value: ['weightedValue'],
  expectedCloseDate: ['closeDateSlips', 'closeDateSlipDays', 'closeDateLast'],
  closedOn: ['statusChangedAt', 'daysToWin', 'daysSinceStatusChange'],
  statusChangedAt: ['daysSinceStatusChange'],
};

export const NEVER_HIDDEN: Readonly<Record<string, string>> = {
  start: "an appointment's start time, and appointment times can't be hidden",
  end: "an appointment's end time, and appointment times can't be hidden",
};

export function withOtherForms(keys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const key of keys) {
    out.add(key);
    const other = own(SHOWN_TWICE, key);
    if (other !== undefined) out.add(other);
  }
  for (const key of [...out]) for (const told of own(TOLD_OF, key) ?? []) out.add(told);
  return out;
}

export const HIDDEN_ADDRESS = 'hidden';

export interface HiddenAddresses {
  email: boolean;
  phone: boolean;
}

export function hiddenAddresses(hiddenFields: readonly string[]): HiddenAddresses {
  const hidden = withOtherForms(hiddenFields);
  return { email: hidden.has('email'), phone: hidden.has('phone') };
}

export const hidesAny = (hidden: HiddenAddresses): boolean => hidden.email || hidden.phone;

export function withoutAddresses(text: string, addresses: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const address of addresses) if (address) out = out.split(address).join(HIDDEN_ADDRESS);
  return out;
}

export type CopyRole = 'cc' | 'bcc';

const copyLine = (role: CopyRole): string => (role === 'cc' ? 'Cc' : 'Bcc');

export function copyStopped(address: string, why: string, role: CopyRole): string {
  return `Not sent: ${address} can't receive email (${why}). Remove them from ${copyLine(role)} to send it.`;
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function withoutCopyAddresses(text: string, addresses: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const address of addresses) {
    if (!address) continue;
    const sentence = new RegExp(`Not sent: ${escaped(address)} can't receive email \\((.*?)\\)\\. Remove them from (Cc|Bcc) to send it\\.`, 'g');
    out = out.replace(sentence, "Not sent: a copy can't receive email ($1). Remove it from $2 to send it.");
  }
  return withoutAddresses(out, addresses);
}
