// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { CodeRuntime } from '@mados/code-runtime';
import type { RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import type { AppUserPasswords, Deps } from './deps.ts';
import { appBackendPrincipals, type AppBackendPrincipals } from './principals.ts';
import { undoTargets } from './store.ts';
import { erasureTools } from './tools/erasure.ts';
import { functionTools } from './tools/functions.ts';
import { rowTools } from './tools/rows.ts';
import { tableTools } from './tools/tables.ts';
import { userTools } from './tools/users.ts';

export type { AppUserPasswords } from './deps.ts';
export type { AppBackendPrincipals, AppUserSession, AppUserSessions } from './principals.ts';
export { SESSION_TOOLS } from './tools/users.ts';

export interface AppBackendsOptions {
  pools: { migrator: Pool };
  codeRuntime: CodeRuntime | null;
  runtime: () => Runtime;
  catalog: () => readonly AnyTool[];
  passwords?: AppUserPasswords | null;
  guidePrice?: (item: string, units: number) => number;
  now?: () => number;
}

export interface AppBackendsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  principals: AppBackendPrincipals;
}

export function createAppBackends(options: AppBackendsOptions): AppBackendsModule {
  const now = options.now ?? Date.now;
  const deps: Deps = { now, codeRuntime: options.codeRuntime, runtime: options.runtime, catalog: options.catalog, passwords: options.passwords ?? null, ...(options.guidePrice ? { guidePrice: options.guidePrice } : {}) };
  return {
    tools: [...tableTools(), ...rowTools(), ...functionTools(deps), ...userTools(deps), ...erasureTools()],
    undoTargets: undoTargets(now),
    principals: appBackendPrincipals(options.pools.migrator, now),
  };
}
