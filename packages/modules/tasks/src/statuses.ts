// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { derivedId, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { STATUS, insertObject, loadObjects, type ObjectRow } from './objects.ts';

export interface StatusRow {
  id: string;
  projectId: string | null;
  name: string;
  done: boolean;
  position: number;
  version: number;
  deletedAt: string | null;
}

export const DEFAULT_STATUSES = [
  { name: 'To do', done: false },
  { name: 'In progress', done: false },
  { name: 'Done', done: true },
] as const;

function toStatus(row: ObjectRow): StatusRow {
  return {
    id: row.id,
    projectId: (row['projectId'] as string | null) ?? null,
    name: row['name'] as string,
    done: row['done'] as boolean,
    position: row['position'] as number,
    version: row.version,
    deletedAt: row.deletedAt,
  };
}

function virtualDefaults(place: Place): StatusRow[] {
  return DEFAULT_STATUSES.map((s, i) => ({ id: derivedId('task-status', place.subAccountId, String(i)), projectId: null, name: s.name, done: s.done, position: i, version: 1, deletedAt: null }));
}

export async function statusList(db: ClientBase, place: Place, projectId: string | null, lock = false): Promise<StatusRow[]> {
  const all = (await loadObjects(db, place, STATUS, projectId === null ? 'project_id IS NULL' : 'project_id = $3', projectId === null ? [] : [projectId], lock)).map(toStatus);
  if (projectId === null && all.length === 0) return virtualDefaults(place);
  return all.filter((s) => s.deletedAt === null);
}

export async function materializeDefaults(db: ClientBase, place: Place): Promise<void> {
  const any = await loadObjects(db, place, STATUS, 'project_id IS NULL', [], true);
  if (any.length > 0) return;
  for (const s of virtualDefaults(place)) await insertObject(db, place, STATUS, s.id, { projectId: null, name: s.name, done: s.done, position: s.position, deletedAt: null });
}

export async function copyDefaults(db: ClientBase, place: Place, projectId: string, make: () => string): Promise<StatusRow[]> {
  const defaults = await statusList(db, place, null);
  const out: StatusRow[] = [];
  for (const [i, s] of defaults.entries()) {
    const id = make();
    const version = await insertObject(db, place, STATUS, id, { projectId, name: s.name, done: s.done, position: i, deletedAt: null });
    out.push({ id, projectId, name: s.name, done: s.done, position: i, version, deletedAt: null });
  }
  return out;
}

export async function statusesById(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, StatusRow>> {
  const out = new Map<string, StatusRow>();
  if (ids.length === 0) return out;
  for (const s of (await loadObjects(db, place, STATUS, 'id = ANY ($3::uuid[])', [[...new Set(ids)]])).map(toStatus)) out.set(s.id, s);
  for (const s of virtualDefaults(place)) if (ids.includes(s.id) && !out.has(s.id)) out.set(s.id, s);
  return out;
}

export function statusOut(s: StatusRow, i: number) {
  return { id: s.id, name: s.name, done: s.done, position: i };
}
