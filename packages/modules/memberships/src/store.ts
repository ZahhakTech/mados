// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { sameValue, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { uuidv7 } from '@mados/tools';

export const MEMBERSHIPS = 'memberships';

export const CONFIG_COPY = { snapshots: 'copy', sharedItems: 'not-applicable', reason: "A portal's Offers, courses and communities are copied by Snapshots; a Shared item does not link them." } as const;
export const MEMBER_DATA = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Member's own access and activity, never copied." } as const;

export const KINDS = [
  'offer',
  'plan',
  'course',
  'module',
  'lesson',
  'community',
  'channel',
  'page',
  'event',
  'certificate-template',
  'badge',
  'points-rules',
  'branded-app',
  'app-build',
] as const;
export type ObjectKind = (typeof KINDS)[number];

export const lineKind = (kind: string): string => `membership-${kind}`;

export interface ObjectRow<D = Record<string, unknown>> {
  id: string;
  kind: string;
  parent_id: string | null;
  position: number;
  status: string;
  name: string;
  data: D;
  version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'o.id, o.kind, o.parent_id, o.position, o.status, o.name, o.data, o.version, o.created_at, o.updated_at, o.deleted_at';

export async function findObject<D = Record<string, unknown>>(
  db: ClientBase,
  place: Place,
  kind: string,
  id: string,
  options: { lock?: boolean; trash?: boolean } = {},
): Promise<ObjectRow<D> | null> {
  const row = await one<ObjectRow<D>>(
    db,
    `SELECT ${COLUMNS} FROM membership_objects o WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $3 AND o.kind = $4
       ${options.trash ? '' : 'AND o.deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id, kind],
  );
  return row ?? null;
}

export async function getObject<D = Record<string, unknown>>(db: ClientBase, place: Place, kind: string, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<ObjectRow<D>> {
  const row = await findObject<D>(db, place, kind, id, options);
  if (!row) throw notFound();
  return row;
}

export async function listObjects<D = Record<string, unknown>>(
  db: ClientBase,
  place: Place,
  kind: string,
  options: { parentIds?: readonly string[]; status?: string; ids?: readonly string[] } = {},
): Promise<ObjectRow<D>[]> {
  const values: unknown[] = [place.subAccountId, place.accountId, kind];
  const where: string[] = [];
  if (options.parentIds !== undefined) {
    values.push(options.parentIds);
    where.push(`o.parent_id = ANY ($${values.length}::uuid[])`);
  }
  if (options.ids !== undefined) {
    values.push(options.ids);
    where.push(`o.id = ANY ($${values.length}::uuid[])`);
  }
  if (options.status !== undefined) {
    values.push(options.status);
    where.push(`o.status = $${values.length}`);
  }
  return rows<ObjectRow<D>>(
    db,
    `SELECT ${COLUMNS} FROM membership_objects o
      WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.kind = $3 AND o.deleted_at IS NULL ${where.map((w) => `AND ${w}`).join(' ')}
      ORDER BY o.position, o.created_at, o.id`,
    values,
  );
}

export interface NewObject<D> {
  kind: ObjectKind;
  parentId?: string | null;
  position?: number;
  status?: string;
  name?: string;
  data: D;
}

export async function insertObject<D>(db: ClientBase, place: Place, at: number, init: NewObject<D>): Promise<ObjectRow<D>> {
  const row = await one<ObjectRow<D>>(
    db,
    `INSERT INTO membership_objects AS o (sub_account_id, account_id, id, kind, parent_id, position, status, name, data, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $10)
     RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, uuidv7(), init.kind, init.parentId ?? null, init.position ?? 0, init.status ?? 'draft', init.name ?? '', JSON.stringify(init.data), new Date(at)],
  );
  if (!row) throw new Error('a new membership object came back empty');
  return row;
}

export interface ObjectPatch<D> {
  parentId?: string | null;
  position?: number;
  status?: string;
  name?: string;
  data?: D;
  deletedAt?: Date | null;
}

export async function updateObject<D>(db: ClientBase, place: Place, row: ObjectRow<D>, at: number, patch: ObjectPatch<D>): Promise<ObjectRow<D>> {
  const next = {
    parentId: patch.parentId === undefined ? row.parent_id : patch.parentId,
    position: patch.position ?? row.position,
    status: patch.status ?? row.status,
    name: patch.name ?? row.name,
    data: patch.data ?? row.data,
    deletedAt: patch.deletedAt === undefined ? row.deleted_at : patch.deletedAt,
  };
  const updated = await one<ObjectRow<D>>(
    db,
    `UPDATE membership_objects o SET parent_id = $4, position = $5, status = $6, name = $7, data = $8::jsonb, deleted_at = $9, updated_at = $10, version = o.version + 1
      WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $3
      RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, row.id, next.parentId, next.position, next.status, next.name, JSON.stringify(next.data), next.deletedAt, new Date(at)],
  );
  if (!updated) throw notFound();
  return updated;
}

export function patchHolds<D>(row: ObjectRow<D>, patch: ObjectPatch<D>): boolean {
  return (
    (patch.parentId === undefined || patch.parentId === row.parent_id) &&
    (patch.position === undefined || patch.position === row.position) &&
    (patch.status === undefined || patch.status === row.status) &&
    (patch.name === undefined || patch.name === row.name) &&
    (patch.data === undefined || sameValue(patch.data, row.data)) &&
    (patch.deletedAt === undefined || (patch.deletedAt === null) === (row.deleted_at === null))
  );
}

function objectState(row: ObjectRow<unknown>) {
  return { parentId: row.parent_id, position: row.position, status: row.status, name: row.name, data: row.data, deletedAt: row.deleted_at === null ? null : row.deleted_at.toISOString() };
}

export function logObject(context: ToolContext, before: ObjectRow<unknown> | null, after: ObjectRow<unknown>): void {
  context.activity.change({
    recordKind: lineKind(after.kind),
    recordId: after.id,
    before: before === null ? null : json(objectState(before)),
    after: json(objectState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export function objectUndoTarget(kind: string): RecordUndoTarget {
  return {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = $4 FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        id,
        kind,
      ]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      if (state === null) {
        const row = await one<{ version: string }>(
          db,
          `UPDATE membership_objects SET deleted_at = coalesce(deleted_at, now()), updated_at = now(), version = version + 1
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = $4 RETURNING version`,
          [place.subAccountId, place.accountId, id, kind],
        );
        if (!row) throw notFound();
        return { version: Number(row.version) };
      }
      const s = state as { parentId?: string | null; position?: number; status?: string; name?: string; data?: unknown; deletedAt?: string | null };
      const row = await one<{ version: string }>(
        db,
        `UPDATE membership_objects SET parent_id = $5, position = $6, status = $7, name = $8, data = $9::jsonb, deleted_at = $10::timestamptz, updated_at = now(), version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = $4 RETURNING version`,
        [place.subAccountId, place.accountId, id, kind, s.parentId ?? null, s.position ?? 0, s.status ?? 'draft', s.name ?? '', JSON.stringify(s.data ?? {}), s.deletedAt ?? null],
      );
      if (!row) throw notFound();
      return { version: Number(row.version) };
    },
    async describe(db, place, id) {
      const row = await one<{ name: string; status: string; deleted_at: Date | null }>(
        db,
        'SELECT name, status, deleted_at FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = $4',
        [place.subAccountId, place.accountId, id, kind],
      );
      if (!row) return '';
      return row.deleted_at !== null ? `"${row.name}" is in the trash` : `"${row.name}" is now ${row.status}`;
    },
  };
}

export const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());
