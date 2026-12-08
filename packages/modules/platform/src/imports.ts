// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ImportJob, Source } from '@mados/roles';
import { parseCsv } from '@mados/record-core';
import type { TenantContext } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import type { SourceKind, SourceName } from './sources/port.ts';
import { invalid } from './util.ts';
import { boundingDates, withSaneYears } from '@mados/shared/local-time';

export const IMPORT_KIND = 'import';
export const IMPORT_FINISHED = 'platform.import.finished';
export const REMOVABLE_MS = 30 * 86_400_000;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ROWS = 50_000;

export const ROW_KINDS = ['message', 'call', 'booking', 'payment', 'order', 'opt-out'] as const;
export type RowKind = (typeof ROW_KINDS)[number];

export interface ImportData {
  status: 'running' | 'finished' | 'removed' | 'stopped';
  source: string | null;
  fileName: string;
  fileSha256: string;
  format: 'json' | 'csv' | 'api';
  total: number;
  written: number;
  skipped: number;
  byKind: Partial<Record<RowKind, number>>;
  startedBy: string | null;
  startedAt: string;
  finishedAt: string | null;
  removedAt: string | null;
  api?: ApiImport;
}

export interface ImportPlan {
  users: Record<string, string | null>;
  fields: Record<string, { key: string; type: string; object: 'contact' | 'company' | 'opportunity' } | null>;
  pipelines: Record<string, { pipelineId: string; stages: Record<string, string> } | null>;
  calendars: Record<string, string | null>;
}

export interface KindCount {
  made: number;
  updated: number;
  skipped: number;
}

export interface ApiImport {
  connectionId: string;
  sourceName: SourceName;
  business: { id: string; name: string };
  plan: ImportPlan;
  kinds: SourceKind[];
  phase: number;
  cursor: string | null;
  counts: Partial<Record<SourceKind, KindCount>>;
  problems: { kind: SourceKind; sourceId: string; name: string | null; reason: string }[];
  notes: string[];
  waiting: { reason: string; until: string } | null;
  failures: number;
}

const when = z.preprocess(
  (value) => {
    if (typeof value !== 'string' || value.trim() === '') return value;
    const at = Date.parse(value.trim());
    return Number.isNaN(at) ? value : new Date(at).toISOString();
  },
  withSaneYears(z.iso.datetime({ offset: true, message: 'Give a date and time, such as 2026-03-04T15:30:00Z.' }), 'a date and time'),
);
const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => z.preprocess((v) => (v === '' || v === null ? undefined : v), text(max).optional());

const ContactRef = z
  .object({
    email: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.email({ message: 'This is not an email address.' }).optional()),
    phone: optionalText(40),
    name: optionalText(200),
  })
  .refine((c) => c.email !== undefined || c.phone !== undefined, { message: 'Name the Contact by email or phone.' });
export type ContactRef = z.output<typeof ContactRef>;

const MessageRow = z.object({
  contact: ContactRef,
  channel: z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase() : 'email'), z.string().regex(/^[a-z][a-z0-9-]*$/)),
  direction: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['inbound', 'outbound']).default('inbound')),
  body: z.preprocess((v) => (v === null ? '' : v), z.string().max(20_000).default('')),
  subject: optionalText(500),
  at: when,
  id: optionalText(200),
});
const CallRow = z.object({
  contact: ContactRef,
  direction: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['inbound', 'outbound']).default('inbound')),
  at: when,
  seconds: z.preprocess((v) => (v === '' || v === null ? undefined : typeof v === 'string' ? Number(v) : v), z.number().int().nonnegative().optional()),
  outcome: optionalText(200),
  from: optionalText(200),
  to: optionalText(200),
  id: optionalText(200),
});
const BookingRow = z.object({
  contact: ContactRef,
  calendar: text(200).min(1, 'Name the calendar the booking was on.'),
  startsAt: when,
  endsAt: z.preprocess((v) => (v === '' || v === null ? undefined : v), when.optional()),
  title: optionalText(500),
  status: optionalText(100),
  id: optionalText(200),
});
const PaymentRow = z.object({
  contact: ContactRef,
  amount: z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), z.number({ message: 'Give the amount paid, such as 49.99.' }).positive().max(1e9)),
  currency: z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), z.string().regex(/^[A-Z]{3}$/, 'Give the currency as its three-letter code, such as USD.')),
  paidAt: when,
  description: optionalText(500),
  number: optionalText(100),
  id: optionalText(200),
});
const amount = (message: string) => z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), z.number({ message }).nonnegative().max(1e9));
const OrderRow = z.object({
  contact: ContactRef,
  number: optionalText(40),
  placedAt: when,
  currency: z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), z.string().regex(/^[A-Z]{3}$/, 'Give the currency as its three-letter code, such as USD.')),
  lines: z
    .array(
      z.object({
        name: text(500).min(1, 'Name what was bought.'),
        quantity: z.preprocess((v) => (v === '' || v === null || v === undefined ? 1 : typeof v === 'string' ? Number(v) : v), z.number().int().min(1).max(1_000_000)),
        amount: amount('Give the price of one, such as 49.99.'),
      }),
    )
    .min(1, 'An order has at least one line.')
    .max(200),
  id: optionalText(200),
});
const OptOutRow = z.object({
  contact: ContactRef,
  channel: z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase() : undefined), z.string().regex(/^[a-z][a-z0-9-]*$/).optional()),
  at: z.preprocess((v) => (v === '' || v === null ? undefined : v), when.optional()),
  note: optionalText(1000),
});

const ROW_SHAPES: Readonly<Record<RowKind, z.ZodType>> = { message: MessageRow, call: CallRow, booking: BookingRow, payment: PaymentRow, order: OrderRow, 'opt-out': OptOutRow };
export type MessageRow = z.output<typeof MessageRow>;
export type CallRow = z.output<typeof CallRow>;
export type BookingRow = z.output<typeof BookingRow>;
export type PaymentRow = z.output<typeof PaymentRow>;
export type OrderRow = z.output<typeof OrderRow>;
export type OptOutRow = z.output<typeof OptOutRow>;

type RowOf = { kind: RowKind; data: Record<string, unknown>; problem: null } | { kind: RowKind; data: null; problem: string };
export type ReadRow = RowOf & { line: number };

export interface ReadFile {
  format: 'json' | 'csv';
  source: string | null;
  rows: ReadRow[];
}
type Read = Omit<ReadFile, 'rows'> & { rows: RowOf[] };

function readRow(kind: RowKind, raw: unknown): RowOf {
  const parsed = boundingDates(() => ROW_SHAPES[kind].safeParse(raw));
  if (parsed.success) return { kind, data: parsed.data as Record<string, unknown>, problem: null };
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return { kind, data: null, problem: `${where}${issue?.message ?? 'This row is not one we can read.'}` };
}

const JSON_LISTS: Readonly<Record<string, RowKind>> = { messages: 'message', calls: 'call', bookings: 'booking', payments: 'payment', orders: 'order', optOuts: 'opt-out' };

function readJson(content: string): Read {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw invalid('file', 'This JSON file cannot be read: it is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw invalid('file', 'A history file in JSON is one object: { "format": "history", "version": 1, "messages": [...], ... }.');
  const file = parsed as Record<string, unknown>;
  if (file['format'] !== 'history') throw invalid('file', `We read history files whose "format" is "history"; this one says ${JSON.stringify(file['format'] ?? null)}.`);
  if (file['version'] !== 1) throw invalid('file', `We read version 1 of the history format; this file is version ${JSON.stringify(file['version'] ?? null)}.`);
  const rows: RowOf[] = [];
  for (const [list, kind] of Object.entries(JSON_LISTS)) {
    const items = file[list];
    if (items === undefined) continue;
    if (!Array.isArray(items)) throw invalid('file', `"${list}" in a history file is a list.`);
    for (const item of items) rows.push(readRow(kind, item));
  }
  const source = typeof file['source'] === 'string' && file['source'].trim() !== '' ? file['source'].trim().slice(0, 200) : null;
  return { format: 'json', source, rows };
}

const header = (name: string): string => name.trim().toLowerCase().replace(/[\s_-]+/g, '');
const CSV_TYPES: Readonly<Record<string, RowKind>> = { message: 'message', call: 'call', booking: 'booking', appointment: 'booking', payment: 'payment', order: 'order', optout: 'opt-out' };

function readCsv(content: Buffer): Read {
  const table = parseCsv(content);
  if (table === null || table.length === 0) throw invalid('file', 'This CSV file cannot be read: it has no header row.');
  const [head = [], ...body] = table;
  const columns = head.map(header);
  if (!columns.includes('type')) throw invalid('file', 'A history file in CSV has a "type" column naming each row: message, call, booking, payment, order or opt-out.');
  const rows: RowOf[] = [];
  for (const cells of body) {
    if (cells.every((cell) => cell.trim() === '')) continue;
    const at = (name: string): string | undefined => {
      const i = columns.indexOf(name);
      const value = i < 0 ? undefined : cells[i]?.trim();
      return value === '' ? undefined : value;
    };
    const type = CSV_TYPES[header(at('type') ?? '')];
    if (type === undefined) {
      rows.push({ kind: 'message', data: null, problem: `type: "${at('type') ?? ''}" is not one we read; use message, call, booking, payment, order or opt-out.` });
      continue;
    }
    const contact = { email: at('email'), phone: at('phone'), name: at('name') };
    const raw: Record<RowKind, Record<string, unknown>> = {
      message: { contact, channel: at('channel'), direction: at('direction'), body: at('body'), subject: at('subject'), at: at('at') ?? at('date'), id: at('id') },
      call: { contact, direction: at('direction'), at: at('at') ?? at('date'), seconds: at('seconds') ?? at('duration'), outcome: at('outcome'), from: at('from'), to: at('to'), id: at('id') },
      booking: { contact, calendar: at('calendar'), startsAt: at('startsat') ?? at('at') ?? at('date'), endsAt: at('endsat'), title: at('title'), status: at('status'), id: at('id') },
      payment: { contact, amount: at('amount'), currency: at('currency'), paidAt: at('paidat') ?? at('at') ?? at('date'), description: at('description'), number: at('number'), id: at('id') },
      order: { contact, number: at('number'), placedAt: at('placedat') ?? at('at') ?? at('date'), currency: at('currency'), lines: [{ name: at('item') ?? at('description'), quantity: at('quantity'), amount: at('amount') }], id: at('id') },
      'opt-out': { contact, channel: at('channel'), at: at('at') ?? at('date'), note: at('note') },
    };
    rows.push(readRow(type, raw[type]));
  }
  return { format: 'csv', source: null, rows };
}

function formatOf(name: string, content: Buffer): string {
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1];
  if (ext) return ext.toUpperCase();
  return content.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004' ? 'a ZIP archive' : 'this kind of file';
}

export function readHistoryFile(name: string, content: Buffer): ReadFile {
  if (content.length === 0) throw invalid('file', 'The file is empty.');
  if (content.length > MAX_FILE_BYTES) throw invalid('file', `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB; split it into smaller files.`);
  const lower = name.toLowerCase();
  const start = content.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  let file: Read;
  if (lower.endsWith('.json') || (!/\.[a-z0-9]+$/.test(lower) && start.startsWith('{'))) file = readJson(content.toString('utf8').replace(/^\uFEFF/, ''));
  else if (lower.endsWith('.csv') || (!/\.[a-z0-9]+$/.test(lower) && /(^|,)\s*"?type"?\s*(,|$)/i.test(start.split(/\r?\n/)[0] ?? ''))) file = readCsv(content);
  else throw invalid('file', `We do not read ${formatOf(name, content)} files. Export the history as JSON (format "history", version 1) or as CSV with a "type" column.`);
  if (file.rows.length === 0) throw invalid('file', 'The file holds no messages, calls, bookings, payments, orders or opt-outs.');
  if (file.rows.length > MAX_ROWS) throw invalid('file', `The file holds ${file.rows.length} rows; one import takes at most ${MAX_ROWS}. Split it into smaller files.`);
  const rows = file.rows.map((row, i): ReadRow => ({ ...row, line: i + 1 }));
  return { ...file, rows: [...rows.filter((r) => r.kind !== 'opt-out'), ...rows.filter((r) => r.kind === 'opt-out')] };
}

export function createImportSource(options: { migrator: Pool }): Source<ImportJob> {
  return {
    async find(tenant: TenantContext) {
      if (tenant.principal.kind !== 'import' || !/^[0-9a-f-]{36}$/i.test(tenant.principal.id)) return null;
      const { rows } = await options.migrator.query<{ sub_account_id: string | null; status: unknown }>(
        `SELECT sub_account_id, data->'status' AS status FROM platform_objects WHERE account_id = $1 AND id = $2::uuid AND kind = $3 AND deleted_at IS NULL`,
        [tenant.accountId, tenant.principal.id, IMPORT_KIND],
      );
      const row = rows[0];
      if (!row?.sub_account_id) return null;
      return { subAccountId: row.sub_account_id, running: row.status === 'running', permissionVersion: 1 };
    },
  };
}
