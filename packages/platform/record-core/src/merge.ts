// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const MERGE_FIELD = /\{\{\s*([^{}|]+?)\s*(?:\|([^{}]*))?\}\}/g;

export function mergeFieldsIn(text: string): string[] {
  return [...new Set([...text.matchAll(MERGE_FIELD)].map((match) => (match[1] ?? '').trim()))];
}

export interface MergeSpot {
  readonly inLink?: boolean;
  readonly asData?: boolean;
  readonly inQuery?: boolean;
}

export type MergeValue = (field: string, spot?: MergeSpot) => string | null | undefined;

export function inLink(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - 2048), offset);
  const start = [' ', '\n', '\t', '"', "'", '(', '<', '>'].reduce((at, c) => Math.max(at, before.lastIndexOf(c)), -1);
  const run = before.slice(start + 1);
  return /^(?:tel|sms):/i.test(run) || run.includes('://');
}

export function mergeSpotAt(text: string, offset: number): MergeSpot {
  if (!inLink(text, offset)) return {};
  const before = text.slice(Math.max(0, offset - 2048), offset);
  const start = [' ', '\n', '\t', '"', "'", '(', '<', '>'].reduce((at, c) => Math.max(at, before.lastIndexOf(c)), -1);
  const run = before.slice(start + 1);
  const web = run.indexOf('://');
  const query = web < 0 ? -1 : run.indexOf('?', web);
  return query >= 0 && !run.slice(query).includes('#') ? { inLink: true, inQuery: true } : { inLink: true };
}

const present = (value: string | null | undefined): value is string => value !== null && value !== undefined && value.trim() !== '';

export function fillMergeFields(text: string, value: MergeValue, spot: MergeSpot = {}): string {
  return text.replace(MERGE_FIELD, (_whole, field: string, fallback: string | undefined, offset: number) => {
    const found = value(field.trim(), { ...spot, ...mergeSpotAt(text, offset) });
    return present(found) ? found : (fallback ?? '').trim();
  });
}

export const CUSTOM_VALUE_FIELD = 'custom_values.';

export const BUSINESS_HOURS_FIELDS: readonly string[] = ['business.hours', 'hours'];
