// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { changed, one, requireAccountPlanRoom, type Place } from '@mados/record-core';
import { resolveTokens, type BrandTheme } from '@mados/pages';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { SITE_TYPES, isSite, type Files } from './format.ts';
import { publisher } from './save.ts';
import { brandTokens } from './starters.ts';
import { PROJECT_KIND, insertProject, insertVersion, type ProjectState } from './store.ts';

export async function brandStyles(context: ToolContext): Promise<Record<string, string>> {
  const theme = await context.tools.call('brands.theme.get', {});
  return brandTokens(resolveTokens(theme.ok ? (theme.data as BrandTheme) : null, {}));
}

export { isSite };

export function requireSiteRoom(context: ToolContext, db: ClientBase, place: Place, path: string): Promise<void> {
  return requireAccountPlanRoom(context, 'sites', path, async () => {
    const found = await one<{ n: number }>(db, 'SELECT count(*)::int AS n FROM sites_projects WHERE sub_account_id = $1 AND account_id = $2 AND type = ANY ($3::text[]) AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      [...SITE_TYPES],
    ]);
    return found?.n ?? 0;
  });
}

export async function insertNewProject(context: ToolContext, db: ClientBase, place: Place, id: string, state: Omit<ProjectState, 'draftVersion' | 'lastVersion' | 'live' | 'deletedAt' | 'purgeAt'>, files: Files, at: string): Promise<ProjectState> {
  if (isSite(state.type)) await requireSiteRoom(context, db, place, 'type');
  const project: ProjectState = { ...state, draftVersion: 1, lastVersion: 1, live: null, deletedAt: null, purgeAt: null };
  await insertProject(db, place, id, id.replace(/-/g, ''), project, at);
  await insertVersion(db, place, id, { version: 1, name: state.name, files, note: 'Created', changed: Object.keys(files).sort(), by: publisher(context), at });
  changed(context, PROJECT_KIND, id, null, { value: project, version: 1 });
  return project;
}
