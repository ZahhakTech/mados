// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { CodeRuntime } from '@mados/code-runtime';
import { dbOf, notFound, placeOf, type Place } from '@mados/record-core';
import type { AnyTool, Runtime, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import { callerOf, type Caller } from './access.ts';
import type { Backend, Row } from './schemas.ts';
import { countRows, loadBackend, projectOf, type BackendRow, type RowRecord } from './store.ts';

export interface AppUserPasswords {
  setPassword(at: { accountId: string; organizationId: string }, email: string, password: string): Promise<{ subject: string }>;
  checkPassword(at: { accountId: string; organizationId: string }, email: string, password: string): Promise<string | null>;
  endSessions(at: { accountId: string }, subject: string): Promise<void>;
}

export interface Deps {
  now: () => number;
  codeRuntime: CodeRuntime | null;
  runtime: () => Runtime;
  catalog: () => readonly AnyTool[];
  passwords: AppUserPasswords | null;
  guidePrice?: (item: string, units: number) => number;
}

export const isoNow = (context: ToolContext) => new Date(context.now()).toISOString();

export interface Opened {
  db: ClientBase;
  place: Place;
  now: string;
  backend: BackendRow;
  caller: Caller;
}

export async function openBackend(context: ToolContext, projectId: string, lock = false): Promise<Opened> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const now = isoNow(context);
  if (!(await projectOf(db, place, projectId, now))) throw notFound();
  const backend = await loadBackend(db, place, projectId, lock);
  if (!backend) throw notFound();
  return { db, place, now, backend, caller: await callerOf(context, db, place, backend, now) };
}

export async function backendOut(db: ClientBase, place: Place, projectId: string, row: BackendRow | null): Promise<z.input<typeof Backend>> {
  const counts = row ? await countRows(db, place, projectId) : new Map<string, number>();
  return {
    projectId,
    appId: row?.app_id ?? null,
    portalId: row?.portal_id ?? null,
    linkToContacts: row?.link_to_contacts ?? false,
    tables: (row?.tables ?? []).map((t) => ({ name: t.name, fields: t.fields, access: t.access, rows: counts.get(t.name) ?? 0 })),
    functions: Object.entries(row?.functions ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, f]) => ({
        name,
        preview: f.preview === null ? null : { version: f.preview.version, hosts: f.preview.hosts, deployedAt: f.preview.deployedAt, source: f.preview.source },
        live: f.live === null ? null : { version: f.live.version, hosts: f.live.hosts, deployedAt: f.live.deployedAt, source: f.live.source },
      })),
  };
}

export function rowOut(row: RowRecord): z.input<typeof Row> {
  return { id: row.id, table: row.table_name, values: row.data, ownerId: row.owner_id, createdAt: row.created_at.toISOString() };
}
