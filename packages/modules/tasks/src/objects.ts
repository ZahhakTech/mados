// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { sameValue, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { databaseNow } from '@mados/db';

export interface ObjectSpec {
  kind: string;
  table: string;
  fields: Readonly<Record<string, { column: string; json?: boolean; date?: boolean; time?: boolean }>>;
}

export type ObjectState = Record<string, unknown> & { deletedAt: string | null };
export type ObjectRow = ObjectState & { id: string; version: number };

function select(spec: ObjectSpec): string {
  const cols = Object.entries(spec.fields).map(([key, f]) => (f.date ? `to_char(${f.column}, 'YYYY-MM-DD') AS "${key}"` : `${f.column} AS "${key}"`));
  return `id, version, deleted_at AS "deletedAt", ${cols.join(', ')}`;
}

function toRow(spec: ObjectSpec, row: Record<string, unknown>): ObjectRow {
  const out: Record<string, unknown> = { id: row['id'], version: Number(row['version']), deletedAt: row['deletedAt'] instanceof Date ? row['deletedAt'].toISOString() : null };
  for (const [key, f] of Object.entries(spec.fields)) {
    const v = row[key];
    out[key] = v instanceof Date ? v.toISOString() : f.time && v === undefined ? null : v;
  }
  return out as ObjectRow;
}

export async function loadObjects(db: ClientBase, place: Place, spec: ObjectSpec, where = 'true', values: unknown[] = [], lock = false): Promise<ObjectRow[]> {
  const found = await rows<Record<string, unknown>>(
    db,
    `SELECT ${select(spec)} FROM ${spec.table} WHERE sub_account_id = $1 AND account_id = $2 AND (${where}) ORDER BY ${'position' in spec.fields ? 'position, ' : ''}id ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, ...values],
  );
  return found.map((r) => toRow(spec, r));
}

export async function loadObject(db: ClientBase, place: Place, spec: ObjectSpec, id: string, lock = false): Promise<ObjectRow | null> {
  return (await loadObjects(db, place, spec, 'id = $3', [id], lock))[0] ?? null;
}

export async function liveObject(db: ClientBase, place: Place, spec: ObjectSpec, id: string, lock = false): Promise<ObjectRow> {
  const found = await loadObject(db, place, spec, id, lock);
  if (!found || found.deletedAt !== null) throw notFound();
  return found;
}

function value(f: { json?: boolean }, v: unknown): unknown {
  return f.json ? JSON.stringify(v ?? null) : (v ?? null);
}

export function stateOfObject(spec: ObjectSpec, row: ObjectState): ObjectState {
  const out: Record<string, unknown> = { deletedAt: row.deletedAt };
  for (const key of Object.keys(spec.fields)) out[key] = row[key] ?? null;
  return out as ObjectState;
}

export async function insertObject(db: ClientBase, place: Place, spec: ObjectSpec, id: string, state: ObjectState): Promise<number> {
  const entries = Object.entries(spec.fields);
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO ${spec.table} (sub_account_id, account_id, id, deleted_at, ${entries.map(([, f]) => f.column).join(', ')})
     VALUES ($1, $2, $3, $4, ${entries.map((_, i) => `$${i + 5}`).join(', ')}) RETURNING version`,
    [place.subAccountId, place.accountId, id, state.deletedAt, ...entries.map(([key, f]) => value(f, state[key]))],
  );
  return Number(row?.version ?? 1);
}

export async function writeObject(db: ClientBase, place: Place, spec: ObjectSpec, id: string, state: ObjectState): Promise<number> {
  const entries = Object.entries(spec.fields);
  const row = await one<{ version: string }>(
    db,
    `UPDATE ${spec.table} SET deleted_at = $4, ${entries.map(([, f], i) => `${f.column} = $${i + 5}`).join(', ')}, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    [place.subAccountId, place.accountId, id, state.deletedAt, ...entries.map(([key, f]) => value(f, state[key]))],
  );
  if (!row) throw new Error(`the ${spec.kind} ${id} is gone`);
  return Number(row.version);
}

export function logObject(context: ToolContext, spec: ObjectSpec, id: string, before: { state: ObjectState; version: number } | null, after: { state: ObjectState; version: number }): void {
  changed(context, spec.kind, id, before === null ? null : { value: before.state, version: before.version }, { value: after.state, version: after.version });
}

export async function saveObject(context: ToolContext, db: ClientBase, place: Place, spec: ObjectSpec, current: ObjectRow, next: ObjectState): Promise<number | null> {
  const before = stateOfObject(spec, current);
  const after = stateOfObject(spec, next);
  if (sameValue(before, after)) return null;
  const version = await writeObject(db, place, spec, current.id, after);
  logObject(context, spec, current.id, { state: before, version: current.version }, { state: after, version });
  return version;
}

export function objectUndoTarget(spec: ObjectSpec): RecordUndoTarget {
  return {
    async lockVersion(db, place, recordId) {
      return (await loadObject(db, place, spec, recordId, true))?.version ?? null;
    },
    async restore(db, place, recordId, state) {
      const current = await loadObject(db, place, spec, recordId, true);
      if (!current) throw new Error(`the ${spec.kind} ${recordId} is gone`);
      const next = state === null ? { ...stateOfObject(spec, current), deletedAt: current.deletedAt ?? (await databaseNow(db)).toISOString() } : stateOfObject(spec, state as ObjectState);
      return { version: await writeObject(db, place, spec, recordId, next) };
    },
    async describe(db, place, recordId) {
      const current = await loadObject(db, place, spec, recordId);
      return current ? `it is now ${typeof current['name'] === 'string' ? `"${current['name']}"` : typeof current['title'] === 'string' ? `"${current['title']}"` : 'changed'}` : 'it is gone';
    },
  };
}

export const STATUS: ObjectSpec = {
  kind: 'task-status',
  table: 'task_statuses',
  fields: { projectId: { column: 'project_id' }, name: { column: 'name' }, done: { column: 'done' }, position: { column: 'position' } },
};

export const FOLDER: ObjectSpec = { kind: 'project-folder', table: 'project_folders', fields: { name: { column: 'name' }, parentId: { column: 'parent_id' } } };

export const TEMPLATE: ObjectSpec = { kind: 'project-template', table: 'project_templates', fields: { name: { column: 'name' }, roles: { column: 'roles' }, tasks: { column: 'tasks', json: true } } };

export const SERIES: ObjectSpec = {
  kind: 'task-series',
  table: 'task_series',
  fields: {
    title: { column: 'title' },
    description: { column: 'description' },
    assigneeIds: { column: 'assignee_ids' },
    recordIds: { column: 'record_ids' },
    projectId: { column: 'project_id' },
    recurrence: { column: 'recurrence', json: true },
    endsOn: { column: 'ends_on', date: true },
    active: { column: 'active' },
    nextAt: { column: 'next_at', time: true },
  },
};
