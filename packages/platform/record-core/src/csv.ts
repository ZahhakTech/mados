// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isUtf8 } from 'node:buffer';
import { Readable } from 'node:stream';
import { parse as parseStream } from 'csv-parse';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';

export function parseCsv(content: Buffer): string[][] | null {
  if (content.includes(0) || content.subarray(0, 2).toString('latin1') === 'PK') return null;
  const text = content.toString('utf8').replace(/^\uFEFF/, '');
  if (text.includes('\uFFFD')) return null;
  let rows: string[][];
  try {
    rows = parse(text, { relax_quotes: true, relax_column_count: true, record_delimiter: ['\r\n', '\n', '\r'] });
  } catch {
    return null;
  }
  return rows.filter((r) => r.some((value) => value.trim() !== ''));
}

const REPLACEMENT = Buffer.from('\uFFFD', 'utf8');

export class NotCsv extends Error {
  constructor() {
    super('not a CSV file');
    this.name = 'NotCsv';
  }
}

export async function* csvRows(content: Buffer, size = 10_000): AsyncGenerator<string[][]> {
  if (content.includes(0) || content.subarray(0, 2).toString('latin1') === 'PK' || !isUtf8(content) || content.includes(REPLACEMENT)) throw new NotCsv();
  const start = content.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  const parser = Readable.from([content.subarray(start)]).pipe(
    parseStream({ relax_quotes: true, relax_column_count: true, record_delimiter: ['\r\n', '\n', '\r'], encoding: 'utf8' }),
  );
  let batch: string[][] = [];
  try {
    for await (const row of parser as AsyncIterable<string[]>) {
      if (!row.some((value) => value.trim() !== '')) continue;
      batch.push(row);
      if (batch.length >= size) {
        yield batch;
        batch = [];
      }
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && String((error as { code: unknown }).code).startsWith('CSV_')) throw new NotCsv();
    throw error;
  }
  if (batch.length > 0) yield batch;
}

export function inertCell(value: string): string {
  if (!/^[ \u00a0"]*[=+\-@\t\r]/.test(value)) return value;
  if (/^-?\d+(\.\d+)?$/.test(value) || /^\+[1-9]\d{6,14}$/.test(value)) return value;
  return `'${value}`;
}

export function plainCell(value: string): string {
  return /^'[ \u00a0"]*[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}

export function toCsv(rows: readonly (readonly unknown[])[]): string {
  return stringify(
    rows.map((row) => row.map((value) => inertCell(csvCell(value)))),
    { record_delimiter: '\n', quoted_match: /\r/ },
  );
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(csvCell).join('; ');
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}
