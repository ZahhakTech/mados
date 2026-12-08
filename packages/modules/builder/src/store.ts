// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { Document } from '@mados/pages';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export const MODULE = 'builder';
export const PROJECT_KIND = 'builder-project';

export type Kind = 'web' | 'email' | 'print';

export interface PageFile {
  path: string;
  document: Document;
}

export interface Styles {
  tokens: Record<string, string>;
}

export interface Live {
  version: number;
  buildId: string;
  publishedAt: string;
}

export interface SavedBy {
  kind: string;
  id: string;
  onBehalfOf: string | null;
  at: string;
}

export interface ProjectState {
  name: string;
  kind: Kind;
  styles: Styles;
  pages: PageFile[];
  draftVersion: number;
  starter: string | null;
  live: Live | null;
  savedBy: SavedBy;
  deletedAt: string | null;
}

export interface ProjectRow {
  id: string;
  name: string;
  kind: Kind;
  styles: Styles;
  pages: PageFile[];
  draft_version: number;
  starter: string | null;
  live: Live | null;
  site_key: string;
  row_version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  saved_by: SavedBy;
}

const SELECT = `SELECT p.id, p.name, p.kind, p.styles, p.pages, p.draft_version, p.starter, p.live, p.site_key, p.version::text AS row_version,
    p.created_at, p.updated_at, p.deleted_at,
    json_build_object('kind', v.saved_by_kind, 'id', v.saved_by_id, 'onBehalfOf', v.on_behalf_of, 'at', v.saved_at) AS saved_by
  FROM builder_projects p
  JOIN builder_versions v ON v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id AND v.version = p.draft_version`;

export async function loadProject(db: ClientBase, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<ProjectRow | null> {
  if (options.lock) {
    await db.query('SELECT 1 FROM builder_projects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
  }
  const row = await one<ProjectRow>(
    db,
    `${SELECT} WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3 ${options.trash ? '' : 'AND p.deleted_at IS NULL'}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ?? null;
}

export async function requireProject(db: ClientBase, place: Place, id: string, lock = false): Promise<ProjectRow> {
  const row = await loadProject(db, place, id, { lock });
  if (!row) throw notFound();
  return row;
}

export async function listProjects(db: ClientBase, place: Place, kind: Kind | undefined, limit: number, offset: number): Promise<ProjectRow[]> {
  return rows<ProjectRow>(
    db,
    `${SELECT} WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL AND ($3::text IS NULL OR p.kind = $3)
     ORDER BY p.updated_at DESC, p.id DESC LIMIT ${limit + 1} OFFSET ${offset}`,
    [place.subAccountId, place.accountId, kind ?? null],
  );
}

export function stateOf(row: ProjectRow): ProjectState {
  return {
    name: row.name,
    kind: row.kind,
    styles: row.styles,
    pages: row.pages,
    draftVersion: row.draft_version,
    starter: row.starter,
    live: row.live,
    savedBy: { ...row.saved_by, at: new Date(row.saved_by.at).toISOString() },
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

export interface VersionRow {
  version: number;
  name: string;
  styles: Styles;
  pages: PageFile[];
  saved_by_kind: string;
  saved_by_id: string;
  on_behalf_of: string | null;
  saved_at: Date;
}

export async function versionsOf(db: ClientBase, place: Place, row: ProjectRow): Promise<VersionRow[]> {
  return rows<VersionRow>(
    db,
    `SELECT version, name, styles, pages, saved_by_kind, saved_by_id, on_behalf_of, saved_at FROM builder_versions
     WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version <= $4 ORDER BY version DESC`,
    [place.subAccountId, place.accountId, row.id, row.draft_version],
  );
}

export async function versionOf(db: ClientBase, place: Place, row: ProjectRow, version: number): Promise<VersionRow | null> {
  if (version > row.draft_version) return null;
  const found = await one<VersionRow>(
    db,
    `SELECT version, name, styles, pages, saved_by_kind, saved_by_id, on_behalf_of, saved_at FROM builder_versions
     WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version = $4`,
    [place.subAccountId, place.accountId, row.id, version],
  );
  return found ?? null;
}

async function writeVersion(db: ClientBase, place: Place, id: string, state: ProjectState): Promise<void> {
  await db.query(
    `INSERT INTO builder_versions (sub_account_id, account_id, project_id, version, name, styles, pages, saved_by_kind, saved_by_id, on_behalf_of, saved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (sub_account_id, account_id, project_id, version) DO UPDATE
       SET name = EXCLUDED.name, styles = EXCLUDED.styles, pages = EXCLUDED.pages, saved_by_kind = EXCLUDED.saved_by_kind,
           saved_by_id = EXCLUDED.saved_by_id, on_behalf_of = EXCLUDED.on_behalf_of, saved_at = EXCLUDED.saved_at
       WHERE (builder_versions.name, builder_versions.styles, builder_versions.pages) IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.styles, EXCLUDED.pages)`,
    [
      place.subAccountId,
      place.accountId,
      id,
      state.draftVersion,
      state.name,
      JSON.stringify(state.styles),
      JSON.stringify(state.pages),
      state.savedBy.kind,
      state.savedBy.id,
      state.savedBy.onBehalfOf,
      state.savedBy.at,
    ],
  );
}

export async function insertProject(db: ClientBase, place: Place, id: string, siteKey: string, state: ProjectState, now: string): Promise<void> {
  await db.query(
    `INSERT INTO builder_projects (sub_account_id, account_id, id, name, kind, styles, pages, draft_version, starter, live, site_key, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
    [place.subAccountId, place.accountId, id, state.name, state.kind, JSON.stringify(state.styles), JSON.stringify(state.pages), state.draftVersion, state.starter, state.live === null ? null : JSON.stringify(state.live), siteKey, now],
  );
  await writeVersion(db, place, id, state);
}

export async function saveProject(db: ClientBase, place: Place, id: string, state: ProjectState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE builder_projects SET name = $4, styles = $5, pages = $6, draft_version = $7, starter = $8, live = $9, deleted_at = $10,
       updated_at = greatest($11::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [
      place.subAccountId,
      place.accountId,
      id,
      state.name,
      JSON.stringify(state.styles),
      JSON.stringify(state.pages),
      state.draftVersion,
      state.starter,
      state.live === null ? null : JSON.stringify(state.live),
      state.deletedAt,
      now,
    ],
  );
  if (!row) throw new Error(`builder project ${id} vanished during the call`);
  await writeVersion(db, place, id, state);
  return Number(row.version);
}

export async function changeProject(context: ToolContext, db: ClientBase, place: Place, row: ProjectRow, next: ProjectState, now: string): Promise<ProjectRow> {
  const version = await saveProject(db, place, row.id, next, now);
  changed(context, PROJECT_KIND, row.id, { value: stateOf(row), version: Number(row.row_version) }, { value: next, version });
  const fresh = await loadProject(db, place, row.id, { trash: true });
  if (!fresh) throw new Error(`builder project ${row.id} vanished during the call`);
  return fresh;
}

export function undoTargets(now: () => number): Readonly<Record<string, RecordUndoTarget>> {
  return {
    [PROJECT_KIND]: {
      async lockVersion(db, place, id) {
        const row = await loadProject(db, place, id, { lock: true, trash: true });
        return row ? Number(row.row_version) : null;
      },
      async restore(db, place, id, state) {
        const row = await loadProject(db, place, id, { lock: true, trash: true });
        if (!row) throw new Error(`builder project ${id} is gone`);
        const at = new Date(now()).toISOString();
        const next: ProjectState = state === null ? { ...stateOf(row), live: null, deletedAt: row.deleted_at?.toISOString() ?? at } : (state as ProjectState);
        return { version: await saveProject(db, place, id, next, at) };
      },
    },
  };
}
