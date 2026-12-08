// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid } from '@mados/record-core';
import { normaliseEmail } from '@mados/shared';
import { isTimeZone } from '@mados/shared/local-time';
import { DEFAULT_PHONE_COUNTRY, examplePhone, normalisePhone } from '@mados/shared/phone';

export interface ContactValue {
  value: string;
  label: string | null;
  primary: boolean;
}

export type ValueKind = 'email' | 'phone';

export function normalise(kind: ValueKind, raw: string, country: string = DEFAULT_PHONE_COUNTRY): string | null {
  return kind === 'email' ? normaliseEmail(raw) : normalisePhone(raw, country);
}


export function checkedValue(kind: ValueKind, raw: string, path: string, country: string = DEFAULT_PHONE_COUNTRY): string {
  const value = normalise(kind, raw, country);
  if (value === null) {
    throw invalid(path, kind === 'email' ? `"${raw}" is not a valid email address.` : `"${raw}" is not a valid phone number; give it with its country code, such as ${examplePhone(country)}.`);
  }
  return value;
}

export function checkedList(
  kind: ValueKind,
  given: readonly { value: string; label?: string | null | undefined; primary?: boolean | undefined }[],
  before: readonly ContactValue[],
  path: string,
  country: string = DEFAULT_PHONE_COUNTRY,
): ContactValue[] {
  const out: ContactValue[] = [];
  given.forEach((item, i) => {
    const value = checkedValue(kind, item.value, `${path}.${i}.value`, country);
    const twin = out.find((v) => v.value === value);
    if (twin) {
      if (item.primary === true) twin.primary = true;
      return;
    }
    const label = item.label === undefined ? (before.find((v) => v.value === value)?.label ?? null) : item.label;
    out.push({ value, label: label === null ? null : label.trim() || null, primary: item.primary === true });
  });
  let marked = false;
  for (const v of out) {
    if (v.primary && marked) v.primary = false;
    else if (v.primary) marked = true;
  }
  if (out.length > 0 && !marked) {
    const first = out[0];
    if (first) first.primary = true;
  }
  return out;
}

export function withPrimary(list: readonly ContactValue[], value: string): ContactValue[] {
  const others = list.filter((v) => !v.primary && v.value !== value);
  const old = list.find((v) => v.primary);
  const primary: ContactValue = { value, label: old?.label ?? null, primary: true };
  const at = old ? list.indexOf(old) : 0;
  const out = [...others];
  out.splice(Math.min(at, out.length), 0, primary);
  return out;
}

export function withAdded(list: readonly ContactValue[], value: string): ContactValue[] {
  if (list.some((v) => v.value === value)) return [...list];
  return [...list, { value, label: null, primary: list.length === 0 }];
}

export function primaryOf(list: readonly ContactValue[]): string | null {
  return list.find((v) => v.primary)?.value ?? null;
}

export function checkedDate(raw: string, path: string): string {
  const value = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = match ? new Date(`${value}T00:00:00Z`) : null;
  if (!match || !date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw invalid(path, `"${raw}" is not a date; give it as YYYY-MM-DD, such as 1990-12-10.`);
  }
  return value;
}

export function checkedTimeZone(raw: string, path: string): string {
  const value = raw.trim();
  if (!isTimeZone(value)) throw invalid(path, `"${raw}" is not a time zone; give its name, such as Europe/Paris.`);
  return value;
}

export interface PostalAddress {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

export function checkedAddress(raw: PostalAddress, path: string): PostalAddress {
  const lines = raw.lines.map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 0) throw invalid(`${path}.lines`, 'An address needs at least one line.');
  const country = raw.country.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw invalid(`${path}.country`, `"${raw.country}" is not a country code; give two letters, such as FR.`);
  const text = (v: string | null) => (v === null || v.trim() === '' ? null : v.trim());
  return { lines, city: raw.city.trim(), region: text(raw.region), postalCode: text(raw.postalCode), country };
}

export function text(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}
