// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import type { RenderSandbox } from '@mados/pages';
import type * as z from 'zod';
import type { Project } from './schemas.ts';
import type { ProjectRow } from './store.ts';

export interface Deps {
  now: () => number;
  db: Pick<TenantDatabase, 'withTenantClient'>;
  previewOrigin: string;
  previewKey: Buffer;
  sitesDomain: string;
  sitesScheme: 'https' | 'http';
  media: (url: string) => Promise<Response | null>;
  sandbox: RenderSandbox;
}

export function siteUrl(deps: Deps, siteKey: string): string {
  return `${deps.sitesScheme}://${siteKey}.${deps.sitesDomain}/`;
}

export function projectOut(deps: Deps, row: ProjectRow): z.input<typeof Project> {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    styles: { tokens: row.styles.tokens ?? {} },
    pages: row.pages,
    version: row.draft_version,
    starter: row.starter,
    live: row.live === null ? null : { version: row.live.version, url: siteUrl(deps, row.site_key), publishedAt: row.live.publishedAt },
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
