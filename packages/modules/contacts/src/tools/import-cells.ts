// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FieldDef } from '@mados/record-core';
import { writtenDate, type DateOrder } from '@mados/shared/local-time';

const folded = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

const TYPE_WORDS: Readonly<Record<string, { type: 'lead' | 'customer'; word: string }>> = {
  lead: { type: 'lead', word: 'Lead' },
  subscriber: { type: 'lead', word: 'Subscriber' },
  mql: { type: 'lead', word: 'MQL' },
  sql: { type: 'lead', word: 'SQL' },
  marketingqualifiedlead: { type: 'lead', word: 'Marketing qualified lead' },
  salesqualifiedlead: { type: 'lead', word: 'Sales qualified lead' },
  prospect: { type: 'lead', word: 'Prospect' },
  opportunity: { type: 'lead', word: 'Opportunity' },
  customer: { type: 'customer', word: 'Customer' },
  client: { type: 'customer', word: 'Client' },
};

export function contactType(cell: string): 'lead' | 'customer' | null {
  return TYPE_WORDS[folded(cell)]?.type ?? null;
}

export function typeReading(cell: string): string | null {
  const known = TYPE_WORDS[folded(cell)];
  if (known === undefined || folded(known.word) === known.type) return null;
  return `${known.word} is read as ${known.type === 'lead' ? 'Lead' : 'Customer'}`;
}

export function cellTags(cell: string): string[] {
  return cell
    .split(/[;,]/)
    .map((name) => name.trim())
    .filter((name) => name !== '');
}

const YES = new Set(['true', 'yes', 'y', '1', 'x', 'ja', 'oui', 'si']);
const NO = new Set(['false', 'no', 'n', '0', 'nein', 'non']);

function optionOf(options: readonly string[], cell: string): string {
  const text = cell.trim();
  const only = (found: readonly string[]) => (found.length === 1 ? found[0] : undefined);
  return (
    options.find((o) => o === text) ??
    only(options.filter((o) => o.toLowerCase() === text.toLowerCase())) ??
    (folded(text) === '' ? undefined : only(options.filter((o) => folded(o) === folded(text)))) ??
    text
  );
}

export function cellValue(def: FieldDef | undefined, cell: string, order: DateOrder | null = null): unknown {
  if (!def) return cell;
  const option = (text: string) => optionOf(def.options, text);
  switch (def.type) {
    case 'date': {
      const date = writtenDate(cell, order);
      return date === null || date === 'ambiguous' ? cell : date;
    }
    case 'single-choice':
      return option(cell);
    case 'multiple-choice':
      return cell
        .split(';')
        .map((item) => item.trim())
        .filter((item) => item !== '')
        .map(option);
    case 'checkbox': {
      const word = cell.trim().toLowerCase();
      return YES.has(word) ? true : NO.has(word) ? false : cell;
    }
    default:
      return cell;
  }
}
