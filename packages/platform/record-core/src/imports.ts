// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { addOwnedFile, type FileOwner, type FilePut } from './attachments.ts';
import { csvRows, NotCsv, parseCsv, plainCell, toCsv } from './csv.ts';
import type { FieldDef } from './fields.ts';
import { reindex } from './fields.ts';
import type { RecordUndoTarget } from './state.ts';
import { actingUser, dbOf, invalid, one, placeOf, type Place } from './util.ts';

export function notCsvFile(fileName: string): ToolError {
  return invalid('contentBase64', `${fileName} is not a CSV file; save it as CSV (comma-separated values) and try again.`);
}

export function noRowsIn(fileName: string): ToolError {
  return invalid('contentBase64', `${fileName} has no rows under its header, so there is nothing to import.`);
}

export function nothingImported(fileName: string, results: readonly { row: number; reason: string | null }[]): ToolError {
  return invalid('contentBase64', `No row of ${fileName} could be imported: ${results.map((r) => `row ${r.row}: ${r.reason ?? ''}`).join(' ').slice(0, 2000)}`);
}

function plainRow(row: readonly string[]): string[] {
  return row.map(plainCell);
}

export function importTable(content: Buffer): { header: string[]; lines: string[][] } | null {
  const parsed = parseCsv(content);
  if (parsed === null) return null;
  const [header = [], ...lines] = parsed;
  return { header, lines: lines.map(plainRow) };
}

export function readImportFile(fileName: string, contentBase64: string): { header: string[]; lines: string[][] } {
  const table = importTable(Buffer.from(contentBase64, 'base64'));
  if (table === null) throw notCsvFile(fileName);
  if (table.lines.length === 0) throw noRowsIn(fileName);
  return table;
}

export function importBatches(fileName: string, content: Buffer, size: number): () => Promise<string[][] | null> {
  const batches = csvRows(content, size)[Symbol.asyncIterator]();
  let header = true;
  return async () => {
    try {
      const next = await batches.next();
      if (next.done) return null;
      const rows = next.value.map((row, i) => (header && i === 0 ? row : plainRow(row)));
      header = false;
      return rows;
    } catch (error) {
      if (error instanceof NotCsv) throw notCsvFile(fileName);
      throw error;
    }
  };
}

export function columnIndex(header: readonly string[], column: string): number {
  const index = header.findIndex((h) => h.trim() === column);
  if (index < 0) throw invalid(`mapping.${column}`, `The file has no column "${column}".`);
  return index;
}

export interface MappedColumn<S extends string> {
  index: number;
  field: S | null;
  key: string | null;
}

export interface ColumnTargets<S extends string> {
  standard: readonly S[];
  custom(key: string): boolean;
  hidden(target: string): boolean;
  unknown?: (target: string) => string;
}

export function mappedColumn<S extends string>(header: readonly string[], column: string, target: string, targets: ColumnTargets<S>): MappedColumn<S> {
  const index = columnIndex(header, column);
  const unknown = () => invalid(`mapping.${column}`, targets.unknown?.(target) ?? `There is no field "${target}".`);
  if (targets.hidden(target)) throw unknown();
  if ((targets.standard as readonly string[]).includes(target)) return { index, field: target as S, key: null };
  if (targets.custom(target)) return { index, field: null, key: target };
  throw unknown();
}

export function mappedColumns<S extends string>(header: readonly string[], mapping: Readonly<Record<string, string | null>>, targets: ColumnTargets<S>): MappedColumn<S>[] {
  const columns: MappedColumn<S>[] = [];
  for (const [column, target] of Object.entries(mapping)) {
    if (target === null) continue;
    columns.push(mappedColumn(header, column, target, targets));
  }
  return columns;
}

export function rowCells<S extends string>(cells: readonly string[], columns: readonly MappedColumn<S>[]): { given: Partial<Record<S, string>>; custom: Record<string, string> } {
  const given: Partial<Record<S, string>> = {};
  const custom: Record<string, string> = {};
  for (const c of columns) {
    const value = (cells[c.index] ?? '').trim();
    if (value === '') continue;
    if (c.field) given[c.field] = value;
    else if (c.key) custom[c.key] = value;
  }
  return { given, custom };
}

export function rowReason(error: unknown): string {
  if (error instanceof ToolError) {
    const fields = error.body.fields ?? [];
    return fields.length ? fields.map((f) => `${f.path}: ${f.message}`).join(' ') : error.message;
  }
  throw error;
}

export async function addRejectedFile(
  context: ToolContext,
  files: FilePut,
  file: { ownerKind: string; ownerId: string; fileName: string; header: readonly string[]; rows: readonly { row: number; reason: string | null; cells: readonly string[] }[]; reasonLast?: boolean },
): Promise<string | null> {
  if (file.rows.length === 0) return null;
  const table = file.reasonLast
    ? [[...file.header, 'reason'], ...file.rows.map((r) => [...r.cells, r.reason ?? ''])]
    : [['row', 'reason', ...file.header], ...file.rows.map((r) => [String(r.row), r.reason ?? '', ...r.cells])];
  const added = await addOwnedFile(dbOf(context), placeOf(context.tenant), files, {
    ownerKind: file.ownerKind,
    ownerId: file.ownerId,
    name: `${file.fileName.replace(/\.csv$/i, '')}-rejected.csv`,
    contentType: 'text/csv',
    content: Buffer.from(toCsv(table)),
    createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
  });
  return added.id;
}

export function importFileOwner(table: string): FileOwner {
  return {
    async canOpen(context, place, ownerId) {
      const job = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null }>(
        dbOf(context),
        `SELECT created_by_kind, created_by_id, created_for FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, ownerId],
      );
      if (!job) return false;
      const { kind, id } = context.tenant.principal;
      if (job.created_by_kind === kind && job.created_by_id === id) return true;
      const user = actingUser(context.tenant);
      return user !== null && job.created_for === user;
    },
  };
}

export const IMPORT_LINE_VERSION = 1;

export function importLineTarget(table: string): RecordUndoTarget {
  return {
    async lockVersion(db, place, recordId) {
      const row = await one<{ id: string }>(db, `SELECT id FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, recordId]);
      return row ? IMPORT_LINE_VERSION : null;
    },
    restore() {
      return Promise.resolve({ version: IMPORT_LINE_VERSION });
    },
  };
}

export const IMPORT_UNDONE_SQL = `EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = i.account_id AND u.undo_of = i.entry_id
                          AND NOT EXISTS (SELECT 1 FROM activity_log r WHERE r.account_id = u.account_id AND r.undo_of = u.id))`;

export async function setAddedState(db: ClientBase, place: Place, kind: string, added: readonly { id: string; fields: Readonly<Record<string, unknown>> }[], defs: readonly FieldDef[], owner: string | null): Promise<boolean> {
  const valued = added.filter((a) => Object.keys(a.fields).length > 0);
  if (valued.length) {
    await db.query(
      `UPDATE record_state s SET fields = x.fields FROM jsonb_to_recordset($3::jsonb) AS x(record_id uuid, fields jsonb)
       WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.record_id = x.record_id`,
      [place.subAccountId, place.accountId, JSON.stringify(valued.map((a) => ({ record_id: a.id, fields: a.fields })))],
    );
    await reindex(db, place, kind, valued.map((a) => ({ id: a.id, fields: a.fields })), defs);
  }
  if (owner !== null) {
    await db.query(`UPDATE record_state SET owner_id = $3 WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($4::uuid[])`, [
      place.subAccountId,
      place.accountId,
      owner,
      added.map((a) => a.id),
    ]);
  }
  return valued.length > 0;
}

export const IMPORT_COUNTS = { rows: z.number().int(), added: z.number().int(), updated: z.number().int(), rejected: z.number().int() };

export const ImportStatus = z.enum(['queued', 'running', 'finished']);

export const ImportOutcome = z.enum(['added', 'updated', 'rejected']);
