// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { addPublicToken, putAppReach } from '@mados/db';
import { changed, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { RoleRef } from '@mados/roles';
import { ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Caller } from './access.ts';
import type { AccessRule, FieldType } from './schemas.ts';
import { MAX_WRITTEN_OUT, ROW_TOO_LARGE } from './values.ts';

export const MODULE = 'sites';
export const BACKEND_KIND = 'sites-backend';
export const ROW_KIND = 'sites-backend-row';
export const USER_KIND = 'sites-backend-user';
export const BACKEND_TOKEN = 'sites.backend';

export interface TableDef {
  name: string;
  fields: { name: string; type: FieldType }[];
  access: AccessRule;
}

export interface Deployer {
  kind: string;
  id: string;
  onBehalfOf: string | null;
}

export interface FunctionCopy {
  version: number;
  source: string;
  hosts: string[];
  deployedAt: string;
  deployedBy: Deployer;
}

export interface FunctionDef {
  preview: FunctionCopy | null;
  live: FunctionCopy | null;
}

export interface BackendState {
  tables: TableDef[];
  functions: Record<string, FunctionDef>;
  linkToContacts: boolean;
  appRole: RoleRef | null;
}

export const EMPTY: BackendState = { tables: [], functions: {}, linkToContacts: false, appRole: null };

export interface BackendRow {
  project_id: string;
  app_id: string;
  portal_id: string;
  tables: TableDef[];
  functions: Record<string, FunctionDef>;
  link_to_contacts: boolean;
  app_role: RoleRef | null;
  version: string;
}

const BACKEND = 'SELECT project_id, app_id, portal_id, tables, functions, link_to_contacts, app_role, version::text AS version FROM app_backends';

export async function loadBackend(db: ClientBase, place: Place, projectId: string, lock = false): Promise<BackendRow | null> {
  return (
    (await one<BackendRow>(db, `${BACKEND} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, projectId])) ?? null
  );
}

export async function backendOfApp(db: ClientBase, place: Place, appId: string): Promise<BackendRow | null> {
  return (await one<BackendRow>(db, `${BACKEND} WHERE sub_account_id = $1 AND account_id = $2 AND app_id = $3`, [place.subAccountId, place.accountId, appId])) ?? null;
}

export function stateOf(row: BackendRow | null): BackendState {
  if (row === null) return EMPTY;
  return { tables: row.tables, functions: row.functions, linkToContacts: row.link_to_contacts, appRole: row.app_role };
}

export async function createBackend(db: ClientBase, place: Place, projectId: string, now: string, byPerson: boolean): Promise<BackendRow> {
  const appId = uuidv7();
  await db.query(
    `INSERT INTO app_backends (sub_account_id, account_id, project_id, app_id, portal_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)`,
    [place.subAccountId, place.accountId, projectId, appId, uuidv7(), now],
  );
  await addPublicToken(db, { kind: BACKEND_TOKEN, value: projectId });
  if (byPerson) await putAppReach(db, { appId, subAccountIds: [place.subAccountId] });
  const made = await loadBackend(db, place, projectId);
  if (!made) throw new Error(`the backend of project ${projectId} vanished as it was made`);
  return made;
}

export async function saveBackend(db: ClientBase, place: Place, projectId: string, state: BackendState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE app_backends SET tables = $4, functions = $5, link_to_contacts = $6, app_role = $7,
       updated_at = greatest($8::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, projectId, JSON.stringify(state.tables), JSON.stringify(state.functions), state.linkToContacts, state.appRole === null ? null : JSON.stringify(state.appRole), now],
  );
  if (!row) throw new Error(`the backend of project ${projectId} vanished during the call`);
  return Number(row.version);
}

export async function changeBackend(context: ToolContext, db: ClientBase, place: Place, row: BackendRow, made: boolean, next: BackendState, now: string): Promise<BackendRow> {
  const version = await saveBackend(db, place, row.project_id, next, now);
  changed(context, BACKEND_KIND, row.project_id, made ? null : { value: stateOf(row), version: Number(row.version) }, { value: next, version });
  const fresh = await loadBackend(db, place, row.project_id);
  if (!fresh) throw new Error(`the backend of project ${row.project_id} vanished during the call`);
  return fresh;
}

export async function projectOf(db: ClientBase, place: Place, projectId: string, now: string): Promise<{ live: boolean } | null> {
  const row = await one<{ live: boolean }>(
    db,
    `SELECT (live IS NOT NULL) AS live FROM sites_projects
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND purged_at IS NULL AND (purge_at IS NULL OR purge_at > $4::timestamptz)`,
    [place.subAccountId, place.accountId, projectId, now],
  );
  return row ?? null;
}

export interface RowRecord {
  id: string;
  project_id: string;
  table_name: string;
  data: Record<string, unknown>;
  owner_id: string | null;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

export interface RowState {
  projectId: string;
  table: string;
  values: Record<string, unknown>;
  ownerId: string | null;
  deletedAt: string | null;
}

const ROW = 'SELECT r.id, r.project_id, r.table_name, r.data, r.owner_id, r.version::text AS version, r.created_at, r.deleted_at FROM app_backend_rows r';

export const NOT_ERASED = `NOT EXISTS (SELECT 1 FROM app_backend_users u JOIN contacts c ON c.sub_account_id = u.sub_account_id AND c.account_id = u.account_id AND c.id = u.contact_id
    WHERE u.sub_account_id = r.sub_account_id AND u.account_id = r.account_id AND u.id = r.owner_id AND c.erased_at IS NOT NULL)`;

export function rowStateOf(row: RowRecord): RowState {
  return { projectId: row.project_id, table: row.table_name, values: row.data, ownerId: row.owner_id, deletedAt: row.deleted_at?.toISOString() ?? null };
}

export async function rowsById(db: ClientBase, place: Place, projectId: string, table: string, ids: readonly string[], lock = false): Promise<Map<string, RowRecord>> {
  if (ids.length === 0) return new Map();
  const found = await rows<RowRecord>(
    db,
    `${ROW} WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.project_id = $3 AND r.table_name = $4 AND r.id = ANY ($5::uuid[]) AND r.deleted_at IS NULL AND ${NOT_ERASED}
     ORDER BY r.id ${lock ? 'FOR UPDATE OF r' : ''}`,
    [place.subAccountId, place.accountId, projectId, table, [...ids]],
  );
  return new Map(found.map((r) => [r.id, r]));
}

export interface RowQuery {
  projectId: string;
  table: string;
  ownerId: string | null;
  id: string | null;
  limit: number;
  offset: number;
}

export async function listRows(db: ClientBase, place: Place, q: RowQuery): Promise<RowRecord[]> {
  return rows<RowRecord>(
    db,
    `${ROW} WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.project_id = $3 AND r.table_name = $4 AND r.deleted_at IS NULL
       AND ($5::uuid IS NULL OR r.owner_id = $5) AND ($6::uuid IS NULL OR r.id = $6) AND ${NOT_ERASED}
     ORDER BY r.created_at DESC, r.id DESC LIMIT ${q.limit + 1} OFFSET ${q.offset}`,
    [place.subAccountId, place.accountId, q.projectId, q.table, q.ownerId, q.id],
  );
}

export async function countRows(db: ClientBase, place: Place, projectId: string): Promise<Map<string, number>> {
  const counted = await rows<{ table_name: string; n: string }>(
    db,
    `SELECT r.table_name, count(*)::text AS n FROM app_backend_rows r WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.project_id = $3 AND r.deleted_at IS NULL AND ${NOT_ERASED} GROUP BY r.table_name`,
    [place.subAccountId, place.accountId, projectId],
  );
  return new Map(counted.map((c) => [c.table_name, Number(c.n)]));
}

const EXPONENT = /\de[+-]\d/;

async function dataOf(db: ClientBase, state: RowState): Promise<string> {
  const data = JSON.stringify(state.values);
  const fits = state.deletedAt !== null || !EXPONENT.test(data) || (await one<{ fits: boolean }>(db, 'SELECT octet_length($1::jsonb::text) <= $2 AS fits', [data, MAX_WRITTEN_OUT]))?.fits === true;
  if (!fits) throw new ToolError({ code: 'invalid_input', message: ROW_TOO_LARGE });
  return data;
}

export async function insertRow(db: ClientBase, place: Place, id: string, state: RowState, now: string, client: string | null = null): Promise<RowRecord> {
  await db.query(
    `INSERT INTO app_backend_rows (sub_account_id, account_id, id, project_id, table_name, data, owner_id, created_at, updated_at, deleted_at, client_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10)`,
    [place.subAccountId, place.accountId, id, state.projectId, state.table, await dataOf(db, state), state.ownerId, now, state.deletedAt, client],
  );
  const made = await one<RowRecord>(db, `${ROW} WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = $3`, [place.subAccountId, place.accountId, id]);
  if (!made) throw new Error(`row ${id} vanished as it was made`);
  return made;
}

export async function saveRow(db: ClientBase, place: Place, id: string, state: RowState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE app_backend_rows SET table_name = $4, data = $5, owner_id = $6,
       deleted_at = $7::timestamptz,
       updated_at = greatest($8::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.table, await dataOf(db, state), state.ownerId, state.deletedAt, now],
  );
  if (!row) throw new Error(`row ${id} vanished during the call`);
  return Number(row.version);
}

export type UserStatus = 'pending' | 'active' | 'removed' | 'deleted';

export interface UserRecord {
  id: string;
  project_id: string;
  email: string;
  subject: string | null;
  contact_id: string | null;
  status: UserStatus;
  confirmed_at: Date | null;
  permission_version: string;
  version: string;
  created_at: Date;
}

export interface UserState {
  projectId: string;
  email: string;
  contactId: string | null;
  status: UserStatus;
  confirmedAt: string | null;
}

const USER = `SELECT id, project_id, email, subject, contact_id, status, confirmed_at, permission_version::text AS permission_version, version::text AS version, created_at FROM app_backend_users`;

export function userStateOf(row: UserRecord): UserState {
  return { projectId: row.project_id, email: row.email, contactId: row.contact_id, status: row.status, confirmedAt: row.confirmed_at?.toISOString() ?? null };
}

export async function loadUser(db: ClientBase, place: Place, id: string, lock = false): Promise<UserRecord | null> {
  return (await one<UserRecord>(db, `${USER} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

export async function userByEmail(db: ClientBase, place: Place, projectId: string, email: string, lock = false): Promise<UserRecord | null> {
  return (
    (await one<UserRecord>(
      db,
      `${USER} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND lower(email) = lower($4) AND status IN ('pending', 'active') ${lock ? 'FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, projectId, email],
    )) ?? null
  );
}

export async function listUsers(db: ClientBase, place: Place, projectId: string, limit: number, offset: number): Promise<UserRecord[]> {
  return rows<UserRecord>(
    db,
    `${USER} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND status IN ('pending', 'active') ORDER BY created_at DESC, id DESC LIMIT ${limit + 1} OFFSET ${offset}`,
    [place.subAccountId, place.accountId, projectId],
  );
}

export async function insertUser(db: ClientBase, place: Place, id: string, state: UserState, subject: string | null, now: string, client: string | null = null): Promise<UserRecord> {
  await db.query(
    `INSERT INTO app_backend_users (sub_account_id, account_id, id, project_id, email, subject, contact_id, status, confirmed_at, created_at, updated_at, client_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)`,
    [place.subAccountId, place.accountId, id, state.projectId, state.email, subject, state.contactId, state.status, state.confirmedAt, now, client],
  );
  const made = await loadUser(db, place, id);
  if (!made) throw new Error(`app user ${id} vanished as they were made`);
  return made;
}

export async function saveUser(db: ClientBase, place: Place, id: string, state: UserState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE app_backend_users SET email = $4, contact_id = $5, status = $6, confirmed_at = $7,
       permission_version = permission_version + (CASE WHEN status = 'active' AND $6 <> 'active' THEN 1 ELSE 0 END),
       updated_at = greatest($8::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.email, state.contactId, state.status, state.confirmedAt, now],
  );
  if (!row) throw new Error(`app user ${id} vanished during the call`);
  if (state.status !== 'active') {
    await db.query('UPDATE app_backend_sessions SET ended_at = coalesce(ended_at, $4::timestamptz) WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [place.subAccountId, place.accountId, id, now]);
  }
  return Number(row.version);
}

export async function changeUser(context: ToolContext, db: ClientBase, place: Place, row: UserRecord, next: UserState, now: string): Promise<UserRecord> {
  const version = await saveUser(db, place, row.id, next, now);
  changed(context, USER_KIND, row.id, { value: userStateOf(row), version: Number(row.version) }, { value: next, version });
  const fresh = await loadUser(db, place, row.id);
  if (!fresh) throw new Error(`app user ${row.id} vanished during the call`);
  return fresh;
}

export function undoTargets(now: () => number): Readonly<Record<string, RecordUndoTarget>> {
  const at = () => new Date(now()).toISOString();
  const versionOf = async (db: ClientBase, table: string, key: string, place: Place, id: string): Promise<number | null> => {
    const row = await one<{ version: string }>(db, `SELECT version::text AS version FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND ${key} = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  };
  return {
    [BACKEND_KIND]: {
      lockVersion: (db, place, id) => versionOf(db, 'app_backends', 'project_id', place, id),
      async restore(db, place, id, state) {
        return { version: await saveBackend(db, place, id, state === null ? EMPTY : (state as BackendState), at()) };
      },
    },
    [ROW_KIND]: {
      lockVersion: (db, place, id) => versionOf(db, 'app_backend_rows', 'id', place, id),
      async restore(db, place, id, state) {
        const current = await one<RowRecord>(db, `${ROW} WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = $3`, [place.subAccountId, place.accountId, id]);
        if (!current) throw new Error(`row ${id} is gone`);
        const next: RowState = state === null ? { ...rowStateOf(current), deletedAt: current.deleted_at?.toISOString() ?? at() } : (state as RowState);
        return { version: await saveRow(db, place, id, next, at()) };
      },
    },
    [USER_KIND]: {
      lockVersion: (db, place, id) => versionOf(db, 'app_backend_users', 'id', place, id),
      async restore(db, place, id, state) {
        const current = await loadUser(db, place, id, true);
        if (!current) throw new Error(`app user ${id} is gone`);
        const next: UserState = state === null ? { ...userStateOf(current), status: 'removed' } : (state as UserState);
        return { version: await saveUser(db, place, id, next, at()) };
      },
    },
  };
}

export function clientOf(context: ToolContext): string | null {
  return context.clientAddress ? createHash('sha256').update(context.clientAddress).digest('hex') : null;
}

export function limitKeyOf(context: ToolContext, caller: Caller): string | null {
  if (caller.kind === 'app-user') return createHash('sha256').update(`app-user ${caller.userId}`).digest('hex');
  return caller.kind === 'visitor' ? clientOf(context) : null;
}

export async function withinLimit(db: ClientBase, place: Place, table: 'app_backend_rows' | 'app_backend_users' | 'app_backend_runs', projectId: string, client: string | null, adding: number, limit: number, seconds: number, now: string, what: string): Promise<void> {
  if (client === null || adding === 0) return;
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('app-backends.limit:' || $1 || ':' || $2 || ':' || $3, 0))`, [table, projectId, client]);
  const row = await one<{ n: string }>(
    db,
    `SELECT count(*)::text AS n FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND client_sha256 = $4 AND created_at > $5::timestamptz - make_interval(secs => $6)`,
    [place.subAccountId, place.accountId, projectId, client, now, seconds],
  );
  if (Number(row?.n ?? 0) + adding > limit) throw new ToolError({ code: 'quota_exceeded', message: `Too many ${what} from here: at most ${limit} every ${seconds >= 3600 ? `${seconds / 3600} hour` : `${seconds} seconds`}. Try again later.`, retryAfterSeconds: seconds });
}
