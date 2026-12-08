// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, json, one, type RecordUndoTarget } from '@mados/record-core';
import { sameValue, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { databaseNow } from '@mados/db';

interface Column {
  col: string;
  json?: boolean;
}

export interface ObjectSpec {
  kind: string;
  table: string;
  subAccount: 'required' | 'optional' | 'none';
  columns: Readonly<Record<string, Column>>;
  trash: boolean;
  put?: string;
}

export type State = Record<string, unknown>;

export interface Stored {
  id: string;
  subAccountId: string | null;
  accountId: string;
  version: number;
  createdAt: string | null;
  state: State;
}

function keys(spec: ObjectSpec): string[] {
  return [...Object.keys(spec.columns), ...(spec.trash ? ['deletedAt'] : [])];
}

function columnOf(spec: ObjectSpec, key: string): Column {
  if (key === 'deletedAt') return { col: 'deleted_at' };
  const column = spec.columns[key];
  if (!column) throw new Error(`${spec.table} has no column for ${key}`);
  return column;
}

function toRow(spec: ObjectSpec, state: State): unknown[] {
  return keys(spec).map((key) => {
    const value = state[key] ?? null;
    return columnOf(spec, key).json && value !== null ? JSON.stringify(value) : value;
  });
}

function fromRow(spec: ObjectSpec, row: Record<string, unknown>): State {
  const state: State = {};
  for (const key of keys(spec)) {
    const value = row[columnOf(spec, key).col];
    state[key] = value instanceof Date ? value.toISOString() : (value ?? null);
  }
  return state;
}

export async function load(db: ClientBase, spec: ObjectSpec, accountId: string, id: string, options: { lock?: boolean } = {}): Promise<Stored | null> {
  const sub = spec.subAccount === 'none' ? 'NULL::uuid AS sub_account_id' : 'sub_account_id';
  const row = await one<Record<string, unknown>>(
    db,
    `SELECT *, ${sub}, version::text AS version_text FROM ${spec.table} WHERE account_id = $1 AND id = $2 ${options.lock ? 'FOR UPDATE' : ''}`,
    [accountId, id],
  );
  if (!row) return null;
  const created = row['created_at'];
  return {
    id,
    subAccountId: (row['sub_account_id'] as string | null) ?? null,
    accountId,
    version: Number(row['version_text']),
    createdAt: created instanceof Date ? created.toISOString() : null,
    state: fromRow(spec, row),
  };
}

export async function loadWhere(db: ClientBase, spec: ObjectSpec, accountId: string, where: string, params: readonly unknown[], order = 'created_at DESC, id DESC'): Promise<Stored[]> {
  const sub = spec.subAccount === 'none' ? 'NULL::uuid AS sub_account_id' : 'sub_account_id';
  const { rows } = await db.query<Record<string, unknown>>(`SELECT *, ${sub}, version::text AS version_text FROM ${spec.table} WHERE account_id = $1 AND (${where}) ORDER BY ${order}`, [accountId, ...params]);
  return rows.map((row) => {
    const created = row['created_at'];
    return {
      id: String(row['id']),
      subAccountId: (row['sub_account_id'] as string | null) ?? null,
      accountId,
      version: Number(row['version_text']),
      createdAt: created instanceof Date ? created.toISOString() : null,
      state: fromRow(spec, row),
    };
  });
}

async function putThrough(db: ClientBase, put: string, id: string, state: State): Promise<{ version: number; createdAt: string | null }> {
  const row = await one<{ version: string; created_at: Date }>(db, `SELECT version::text AS version, created_at FROM public.${put}($1, $2::jsonb)`, [id, JSON.stringify(state)]);
  if (!row) throw new Error(`${put} answered no row for ${id}`);
  return { version: Number(row.version), createdAt: row.created_at.toISOString() };
}

export async function insert(db: ClientBase, spec: ObjectSpec, place: { accountId: string; subAccountId: string | null }, id: string, state: State): Promise<Stored> {
  if (spec.put) {
    const made = await putThrough(db, spec.put, id, state);
    return { id, subAccountId: place.subAccountId, accountId: place.accountId, version: made.version, createdAt: made.createdAt, state: { ...emptyTrash(spec), ...state } };
  }
  const ks = keys(spec);
  const cols = ks.map((k) => columnOf(spec, k).col);
  const lead = spec.subAccount === 'none' ? ['account_id', 'id'] : ['account_id', 'sub_account_id', 'id'];
  const leadValues = spec.subAccount === 'none' ? [place.accountId, id] : [place.accountId, place.subAccountId, id];
  const all = [...lead, ...cols];
  const row = await one<{ created_at: Date }>(
    db,
    `INSERT INTO ${spec.table} (${all.join(', ')}) VALUES (${all.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING created_at`,
    [...leadValues, ...toRow(spec, state)],
  );
  return { id, subAccountId: place.subAccountId, accountId: place.accountId, version: 1, createdAt: row?.created_at.toISOString() ?? null, state: { ...emptyTrash(spec), ...state } };
}

function emptyTrash(spec: ObjectSpec): State {
  return spec.trash ? { deletedAt: null } : {};
}

export async function save(db: ClientBase, spec: ObjectSpec, accountId: string, id: string, state: State): Promise<number> {
  if (spec.put) return (await putThrough(db, spec.put, id, state)).version;
  const ks = keys(spec);
  const sets = ks.map((k, i) => `${columnOf(spec, k).col} = $${i + 3}`);
  const row = await one<{ version: string }>(
    db,
    `UPDATE ${spec.table} SET ${sets.join(', ')}, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version::text AS version`,
    [accountId, id, ...toRow(spec, state)],
  );
  if (!row) throw new Error(`${spec.table} ${id} vanished during the call`);
  return Number(row.version);
}

export function logLine(context: ToolContext, spec: ObjectSpec, id: string, before: { state: State; version: number } | null, after: { state: State; version: number }, subAccountId?: string | null): void {
  if (subAccountId === undefined) {
    changed(context, spec.kind, id, before ? { value: before.state, version: before.version } : null, { value: after.state, version: after.version });
    return;
  }
  context.activity.change({
    recordKind: spec.kind,
    recordId: id,
    ...(subAccountId === null ? {} : { subAccountId }),
    before: before ? json(before.state) : null,
    after: json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export { sameValue };

export async function update(context: ToolContext, db: ClientBase, spec: ObjectSpec, stored: Stored, next: State): Promise<number | null> {
  const merged = { ...stored.state, ...next };
  if (sameValue(merged, stored.state)) return null;
  const version = await save(db, spec, stored.accountId, stored.id, merged);
  logLine(context, spec, stored.id, { state: stored.state, version: stored.version }, { state: merged, version }, stored.subAccountId);
  return version;
}

export function undoTargetOf(spec: ObjectSpec, empty?: State, account?: RecordUndoTarget['account']): RecordUndoTarget {
  return {
    ...(account ? { account } : {}),
    async lockVersion(db, place: { accountId: string }, id) {
      const row = await one<{ version: string }>(db, `SELECT version::text AS version FROM ${spec.table} WHERE account_id = $1 AND id = $2 FOR UPDATE`, [place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place: { accountId: string }, id, state) {
      const current = await load(db, spec, place.accountId, id, { lock: true });
      if (!current) throw new Error(`${spec.table} ${id} is gone`);
      const next: State =
        state === null
          ? spec.trash
            ? { ...current.state, deletedAt: current.state['deletedAt'] ?? (await databaseNow(db)).toISOString() }
            : { ...current.state, ...(empty ?? {}) }
          : { ...current.state, ...(state as State) };
      return { version: await save(db, spec, place.accountId, id, next) };
    },
  };
}

export const METRIC: ObjectSpec = {
  kind: 'custom-metric',
  table: 'report_metrics',
  subAccount: 'required',
  trash: true,
  columns: {
    name: { col: 'name' },
    kind: { col: 'kind' },
    over: { col: 'over' },
    field: { col: 'field' },
    filter: { col: 'filter', json: true },
    dateBy: { col: 'date_by' },
    formula: { col: 'formula', json: true },
  },
};

export const DASHBOARD: ObjectSpec = {
  kind: 'dashboard',
  table: 'report_dashboards',
  subAccount: 'required',
  trash: true,
  columns: {
    name: { col: 'name' },
    ownerId: { col: 'owner_id' },
    widgets: { col: 'widgets', json: true },
    shares: { col: 'shares', json: true },
    wholeSubAccount: { col: 'whole_sub_account' },
    theme: { col: 'theme', json: true },
    embeds: { col: 'embeds', json: true },
    templateId: { col: 'template_id' },
  },
};

export const PREFS: ObjectSpec = {
  kind: 'dashboard-preferences',
  table: 'report_dashboard_prefs',
  subAccount: 'required',
  trash: false,
  columns: { userId: { col: 'user_id' }, dashboardId: { col: 'dashboard_id' }, pinned: { col: 'pinned', json: true } },
};

export const TEMPLATE: ObjectSpec = {
  kind: 'dashboard-template',
  table: 'report_templates',
  subAccount: 'none',
  trash: true,
  columns: { name: { col: 'name' }, widgets: { col: 'widgets', json: true }, customMetrics: { col: 'custom_metrics', json: true }, createdBy: { col: 'created_by' } },
  put: 'reporting_template_put',
};

export const REPORT: ObjectSpec = {
  kind: 'report',
  table: 'reports',
  subAccount: 'optional',
  trash: true,
  columns: {
    name: { col: 'name' },
    ownerId: { col: 'owner_id' },
    sections: { col: 'sections', json: true },
    period: { col: 'period', json: true },
    compare: { col: 'compare' },
    shares: { col: 'shares', json: true },
  },
};

export const SCHEDULE: ObjectSpec = {
  kind: 'report-schedule',
  table: 'report_schedules',
  subAccount: 'optional',
  trash: true,
  columns: {
    reportId: { col: 'report_id' },
    rule: { col: 'rule', json: true },
    recipients: { col: 'recipients', json: true },
    clients: { col: 'clients', json: true },
    clientIds: { col: 'client_ids', json: true },
    status: { col: 'status' },
    requesterId: { col: 'requester_id' },
    unsubscribed: { col: 'unsubscribed', json: true },
    nextRunAt: { col: 'next_run_at' },
    byAccount: { col: 'by_account' },
    parentId: { col: 'parent_id' },
    auto: { col: 'auto' },
  },
};

export const SETTINGS: ObjectSpec = {
  kind: 'report-settings',
  table: 'report_settings',
  subAccount: 'none',
  trash: false,
  columns: { autoCreate: { col: 'auto_create' }, requesterId: { col: 'requester_id' } },
};

export const UNDO_TARGETS: Readonly<Record<string, RecordUndoTarget>> = {
  [METRIC.kind]: undoTargetOf(METRIC),
  [DASHBOARD.kind]: undoTargetOf(DASHBOARD),
  [PREFS.kind]: undoTargetOf(PREFS, { dashboardId: null, pinned: [] }),
  [TEMPLATE.kind]: undoTargetOf(TEMPLATE),
  [REPORT.kind]: undoTargetOf(REPORT, undefined, { module: 'reporting', action: 'edit' }),
  [SCHEDULE.kind]: undoTargetOf(SCHEDULE, undefined, { module: 'reporting', action: 'edit' }),
  [SETTINGS.kind]: undoTargetOf(SETTINGS, { autoCreate: false, requesterId: null }, { module: 'reporting', action: 'manage-settings' }),
};
