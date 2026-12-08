// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { dbOf, json, notFound, one, rowSnapshot, tableRelation, withoutSecrets, type Place, type RecordUndoTarget } from '@mados/record-core';
import { appendAction, type BusinessEventInput, type JsonObject } from '@mados/outbox';
import { NeedsPerson, notByAPerson, sameValue, type RoleAction, type SensitiveKind, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export interface ObjectKind {
  kind: string;
  table: string;
  columns: readonly string[];
  remove: 'trash' | Readonly<Record<string, unknown>>;
  right?: { module: string; action: RoleAction };
  stamped?: true;
  jsonArrays?: readonly string[];
  saved?: (row: Row) => BusinessEventInput;
  sends?: {
    going(row: Readonly<Record<string, unknown>>): boolean;
    carries: readonly string[];
    ask(row: Readonly<Record<string, unknown>>): { kind: SensitiveKind; words: string };
  };
}

export type Row = Record<string, unknown> & { id: string; version: string | number };

export function snapshotOf(row: Row, kind: ObjectKind): JsonObject {
  const state: Record<string, unknown> = {};
  for (const column of kind.columns) {
    const value = row[column];
    state[column] = value instanceof Date ? value.toISOString() : value;
  }
  return rowSnapshot(tableRelation(kind.table), json(state));
}

export async function loadRow(db: ClientBase, place: Place, kind: ObjectKind, id: string, lock = false): Promise<Row | undefined> {
  return one<Row>(db, `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
}

export async function mustLoad(db: ClientBase, place: Place, kind: ObjectKind, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, kind, id, lock);
  if (!row) throw notFound();
  return row;
}

export function logChange(context: ToolContext, kind: ObjectKind, before: Row | null, after: Row): void {
  context.activity.change({
    recordKind: kind.kind,
    recordId: after.id,
    before: before === null ? null : snapshotOf(before, kind),
    after: snapshotOf(after, kind),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
  if (kind.saved) context.activity.event(kind.saved(after));
}

export async function insertRow(db: ClientBase, place: Place, kind: ObjectKind, values: Readonly<Record<string, unknown>>): Promise<Row> {
  const columns = Object.keys(values);
  const list = ['sub_account_id', 'account_id', ...columns].map((c) => `"${c}"`).join(', ');
  const params = [place.subAccountId, place.accountId, ...columns.map((c) => encode(values[c], kind.jsonArrays?.includes(c) === true))];
  const row = await one<Row>(db, `INSERT INTO ${kind.table} (${list}) VALUES (${params.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, params);
  if (!row) throw new Error(`a new ${kind.kind} came back empty`);
  return row;
}

export async function insertUnlessDefault<T>(db: ClientBase, place: Place, kind: ObjectKind, values: Readonly<Record<string, unknown>>, read: (row: Row | undefined) => T): Promise<Row | null> {
  await db.query('SAVEPOINT first_save');
  const made = await insertRow(db, place, kind, values);
  const same = sameValue(read(undefined), read(made));
  await db.query(same ? 'ROLLBACK TO SAVEPOINT first_save' : 'RELEASE SAVEPOINT first_save');
  return same ? null : made;
}

export async function updateRow(db: ClientBase, place: Place, kind: ObjectKind, id: string, values: Readonly<Record<string, unknown>>): Promise<Row> {
  const columns = Object.keys(values);
  const sets = columns.map((c, i) => `"${c}" = $${i + 4}`);
  const touched = kind.stamped === true && !('updated_at' in values) ? ', updated_at = now()' : '';
  const row = await one<Row>(
    db,
    `UPDATE ${kind.table} SET ${[...sets, 'version = version + 1'].join(', ')}${touched} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`,
    [place.subAccountId, place.accountId, id, ...columns.map((c) => encode(values[c], kind.jsonArrays?.includes(c) === true))],
  );
  if (!row) throw notFound();
  return row;
}

export function keepNeedsReconnect(
  context: ToolContext,
  place: Place,
  kind: ObjectKind,
  asked: Row,
  mark: { reason: string; action: string; why: (after: Row) => string; events: (after: Row) => BusinessEventInput[] },
): void {
  const token = asked['token_secret_id'];
  if (asked['status'] !== 'connected' || typeof token !== 'string') return;
  const tenant = context.tenant;
  context.keep(async (db) => {
    const before = await one<Row>(db, `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'connected' AND token_secret_id = $4 FOR UPDATE`, [
      place.subAccountId,
      place.accountId,
      asked.id,
      token,
    ]);
    if (!before) return;
    const after = await updateRow(db, place, kind, before.id, { status: 'needs-reconnect', status_reason: mark.reason });
    await appendAction(
      db,
      tenant,
      {
        action: mark.action,
        actionClass: 'irreversible',
        reason: mark.why(after),
        lines: [{ recordKind: kind.kind, recordId: after.id, before: snapshotOf(before, kind), after: snapshotOf(after, kind), versionBefore: Number(before.version), versionAfter: Number(after.version) }],
        events: mark.events(after),
      },
      { tenantEntered: true },
    );
  });
}

export async function changeRow(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  kind: ObjectKind,
  before: Row,
  values: Readonly<Record<string, unknown>>,
  options: { observed?: true } = {},
): Promise<{ row: Row; changed: boolean }> {
  const differs = Object.entries(values).some(([column, value]) => !sameStored(before[column], value));
  if (!differs) return { row: before, changed: false };
  if (options.observed !== true) askBeforeSending(context, kind, before, values);
  const after = await updateRow(db, place, kind, before.id, values);
  logChange(context, kind, before, after);
  return { row: after, changed: true };
}

export async function reconnectRow(context: ToolContext, db: ClientBase, place: Place, kind: ObjectKind, existing: Row, secretId: string, values: Readonly<Record<string, unknown>>): Promise<Row> {
  const old = existing['token_secret_id'] as string | null;
  const tokened = await one<Row>(db, `UPDATE ${kind.table} SET token_secret_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *`, [place.subAccountId, place.accountId, existing.id, secretId]);
  if (!tokened) throw notFound();
  const { row } = await changeRow(context, db, place, kind, tokened, values);
  if (old !== null && old !== secretId) await secrets.delete(db, old);
  return row;
}

export function askBeforeSending(context: ToolContext, kind: ObjectKind, before: Row, values: Readonly<Record<string, unknown>>): void {
  const ask = sendingAsk(context, kind, before, values);
  if (ask !== null) throw new NeedsPerson(ask.kind, ask.words);
}

export function sendingAsk(context: ToolContext, kind: ObjectKind, before: Row, values: Readonly<Record<string, unknown>>): { kind: SensitiveKind; words: string } | null {
  const sends = kind.sends;
  if (sends === undefined) {
    if (kind.columns.includes('scheduled_by')) throw new Error(`${kind.kind} keeps who it sends for (scheduled_by) but does not say how it sends (ObjectKind.sends)`);
    return null;
  }
  if (context.approved === true || !notByAPerson(context)) return null;
  const after = { ...before, ...values };
  if (!sends.going(after)) return null;
  const starts = !sends.going(before);
  const carries = Object.entries(values).some(([column, value]) => sends.carries.includes(column) && !sameStored(before[column], value));
  if (!starts && !carries) return null;
  return sends.ask(after);
}

export function sameStored(stored: unknown, next: unknown): boolean {
  const norm = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : v === undefined ? null : v);
  const a = norm(stored);
  const b = norm(next);
  if (typeof a === 'string' && typeof b === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(a) && /^\d{4}-\d{2}-\d{2}T/.test(b)) return Date.parse(a) === Date.parse(b);
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v instanceof Date) return v.toISOString();
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) {
        const member = (v as Record<string, unknown>)[key];
        if (member !== undefined) out[key] = sorted(member);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sorted(value)) ?? 'null';
}

function encode(value: unknown, jsonArray = false): unknown {
  if (jsonArray && Array.isArray(value)) return JSON.stringify(value);
  if (value !== null && typeof value === 'object' && !(value instanceof Date) && !Array.isArray(value)) return JSON.stringify(value);
  return value;
}

export async function restoreRow(db: ClientBase, place: Place, kind: ObjectKind, id: string, state: unknown): Promise<number> {
  if (state === null || typeof state !== 'object') {
    if (kind.remove === 'trash') {
      const row = await one<{ version: string }>(
        db,
        `UPDATE ${kind.table} SET deleted_at = coalesce(deleted_at, now()), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
        [place.subAccountId, place.accountId, id],
      );
      if (!row) throw notFound();
      return Number(row.version);
    }
    return restoreRow(db, place, kind, id, kind.remove);
  }
  const kept = withoutSecrets(state as Record<string, unknown>);
  const columns = kind.columns.filter((column) => column in kept);
  if (columns.length === 0) throw new Error(`a ${kind.kind} snapshot holds none of its columns`);
  const list = columns.map((column) => `"${column}"`).join(', ');
  const row = await one<{ version: string }>(
    db,
    `UPDATE ${kind.table} t SET (${list}) = (SELECT ${columns.map((column) => `r."${column}"`).join(', ')} FROM jsonb_populate_record(NULL::${kind.table}, $4::jsonb) r),
       version = t.version + 1
     WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = $3 RETURNING t.version`,
    [place.subAccountId, place.accountId, id, JSON.stringify(kept)],
  );
  if (!row) throw notFound();
  return Number(row.version);
}

export function undoTarget(
  kind: ObjectKind,
  hooks: {
    check?: (db: ClientBase, place: Place, id: string, state: unknown) => Promise<void>;
    after?: (db: ClientBase, place: Place, was: Row | undefined, now: Row | undefined, state: unknown) => Promise<void>;
    mayUndo?: RecordUndoTarget['mayUndo'];
    provider?: RecordUndoTarget['provider'];
  } = {},
): RecordUndoTarget {
  const saved = kind.saved;
  return {
    ...(kind.right === undefined ? {} : { right: kind.right }),
    ...(hooks.mayUndo === undefined ? {} : { mayUndo: hooks.mayUndo }),
    ...(hooks.provider === undefined ? {} : { provider: hooks.provider }),
    async lockVersion(db, place, id) {
      const row = await loadRow(db, place, kind, id, true);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      if (hooks.check) await hooks.check(db, place, id, state);
      const was = hooks.after ? await loadRow(db, place, kind, id) : undefined;
      const version = await restoreRow(db, place, kind, id, state);
      if (hooks.after) await hooks.after(db, place, was, await loadRow(db, place, kind, id), state);
      return { version };
    },
    async describe(db, place, id) {
      const row = await loadRow(db, place, kind, id);
      const name = row?.['name'] ?? row?.['title'] ?? row?.['author'];
      return typeof name === 'string' && name !== '' ? `it is now "${name}"` : '';
    },
    ...(saved === undefined
      ? {}
      : {
          async afterUndo(context: ToolContext, place: Place, items: readonly { recordId: string }[]) {
            const db = dbOf(context);
            for (const item of items) {
              const row = await loadRow(db, place, kind, item.recordId);
              if (row) context.activity.event(saved(row));
            }
          },
        }),
  };
}

export function principalOf(context: ToolContext): string {
  return `${context.tenant.principal.kind}:${context.tenant.principal.id}`;
}

export function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' || typeof value === 'number' ? new Date(value).toISOString() : null;
}

export function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}
