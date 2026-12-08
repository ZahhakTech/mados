// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { invalid } from './util.ts';

export function listKey(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 16);
}

export function inputKey(list: string, input: object): string {
  return listKey([list, Object.fromEntries(Object.entries(input).filter(([name]) => name !== 'cursor' && name !== 'limit'))]);
}

export function readCursor(raw: string, key: string): number {
  try {
    const cursor = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { o?: unknown; k?: unknown };
    if (cursor.k === key && typeof cursor.o === 'number' && Number.isSafeInteger(cursor.o) && cursor.o >= 0) return cursor.o;
  } catch {
  }
  throw invalid('cursor', 'This cursor is not valid for this list: it came from another list, filter or sort. Ask for the first page again.');
}

export function writeCursor(offset: number, key: string): string {
  return Buffer.from(JSON.stringify({ o: offset, k: key })).toString('base64url');
}

export interface ListAfter {
  at: string;
  id: string;
}

export interface ListPosition {
  offset: number;
  asOf: string | null;
  after?: ListAfter;
  count?: number;
}

export function readPosition(raw: string | undefined, key: string): ListPosition {
  if (raw === undefined) return { offset: 0, asOf: null };
  const offset = readCursor(raw, key);
  let held: { t?: unknown; a?: unknown; n?: unknown } = {};
  try {
    held = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as typeof held;
  } catch {
  }
  const refused = () => invalid('cursor', 'This cursor is not valid for this list. Ask for the first page again.');
  const asOf = held.t ?? null;
  if (asOf !== null && (typeof asOf !== 'string' || Number.isNaN(Date.parse(asOf)))) throw refused();
  const position: ListPosition = { offset, asOf };
  if (held.a !== undefined) {
    const a = held.a as { at?: unknown; id?: unknown };
    if (typeof a !== 'object' || a === null || typeof a.at !== 'string' || Number.isNaN(Date.parse(a.at)) || typeof a.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(a.id)) throw refused();
    position.after = { at: a.at, id: a.id };
  }
  if (held.n !== undefined) {
    if (typeof held.n !== 'number' || !Number.isSafeInteger(held.n) || held.n < 0) throw refused();
    position.count = held.n;
  }
  return position;
}

export function writePosition(offset: number, key: string, asOf: string): string {
  return Buffer.from(JSON.stringify({ o: offset, k: key, t: asOf })).toString('base64url');
}

export function writeListPosition(position: ListPosition, key: string): string {
  return Buffer.from(
    JSON.stringify({ o: position.offset, k: key, t: position.asOf, ...(position.after ? { a: position.after } : {}), ...(position.count === undefined ? {} : { n: position.count }) }),
  ).toString('base64url');
}

export function listCounting(count: boolean | undefined): { uncounted?: true } {
  return count === false ? { uncounted: true } : {};
}
