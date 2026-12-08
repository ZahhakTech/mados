// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import type { TenantDatabase } from '@mados/db';
import { sharedSandbox, type RenderSandbox } from '@mados/pages';
import type { RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import type { Deps } from './deps.ts';
import { builderHosts, type BuilderHosts } from './serve.ts';
import { undoTargets } from './store.ts';
import { formatTools } from './tools/format.ts';
import { projectTools } from './tools/projects.ts';
import { publishTools } from './tools/publish.ts';
import { renderTools } from './tools/render.ts';

export interface BuilderOptions {
  db: Pick<TenantDatabase, 'withTenantClient'>;
  pools: { migrator: Pool };
  now?: () => number;
  previewOrigin?: string;
  sitesDomain?: string;
  media?: (url: string) => Promise<Response | null>;
  sandbox?: RenderSandbox;
  previewKey?: Buffer;
}

export interface BuilderModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  hosts: BuilderHosts;
}

export function createBuilder(options: BuilderOptions): BuilderModule {
  const now = options.now ?? Date.now;
  const previewOrigin = options.previewOrigin ?? 'https://preview.mados.localhost';
  const sitesDomain = options.sitesDomain ?? 'sites.mados.localhost';
  const deps: Deps = {
    now,
    db: options.db,
    previewOrigin,
    previewKey: options.previewKey ?? randomBytes(32),
    sitesDomain,
    sitesScheme: 'https',
    media: options.media ?? (() => Promise.resolve(null)),
    sandbox: options.sandbox ?? sharedSandbox(),
  };
  return {
    tools: [...formatTools(), ...projectTools(deps), ...renderTools(deps), ...publishTools(deps)],
    undoTargets: undoTargets(now),
    hosts: builderHosts({ reader: options.pools.migrator, previewOrigin, sitesDomain, now }),
  };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
