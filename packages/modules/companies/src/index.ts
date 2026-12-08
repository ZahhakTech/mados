// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import type { FileOwner, FilePut, RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { refuseDomainClashesAfterUndo } from './company.ts';
import { KIND, companyUndoTarget } from './store.ts';
import { autoLinkTools } from './tools/auto-link.ts';
import { coreTools } from './tools/core.ts';
import { companyFileOwners, ioTools } from './tools/io.ts';
import { listTools } from './tools/list.ts';
import { PAIR_KIND, mergeTools, pairUndoTarget } from './tools/merge.ts';
import { SETTINGS_KIND, settingsTools, settingsUndoTarget } from './tools/settings.ts';

export const companyUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [KIND]: { ...companyUndoTarget, afterUndo: refuseDomainClashesAfterUndo },
  [PAIR_KIND]: pairUndoTarget,
  [SETTINGS_KIND]: settingsUndoTarget,
};

export interface CompaniesOptions {
  db: TenantDatabase;
  files: FilePut;
}

export interface CompaniesModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

export function createCompanies(options: CompaniesOptions): CompaniesModule {
  const tools = [...coreTools(), ...listTools(), ...mergeTools(), ...settingsTools(), ...autoLinkTools(), ...ioTools({ files: options.files })];
  return { tools, undoTargets: companyUndoTargets, fileOwners: companyFileOwners };
}

export { companyFileOwners };

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
