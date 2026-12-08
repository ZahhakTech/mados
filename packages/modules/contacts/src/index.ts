// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import type { AnyTool } from '@mados/tools';
import { registerKindHooks, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { Pool } from 'pg';
import { SETTINGS_KIND, settingsUndoTarget } from './rules.ts';
import { SCORE_KIND, SCORE_RULES_KIND, scoreLoggedAs, scoreRulesUndoTarget } from './score.ts';
import { KIND, VALUES_HOOK, contactUndoTarget, lockUndoValues } from './store.ts';
import { coreTools } from './tools/core.ts';
import { copyContact } from './tools/copy.ts';
import { IMPORT_KIND, contactFileOwners, importUndoTarget, ioTools } from './tools/io.ts';
import { listTools } from './tools/list.ts';
import { PAIR_KIND, mergeTools, pairUndoTarget } from './tools/merge.ts';
import { createErasureWorker, privacyTools } from './tools/privacy.ts';
import { LAYOUT_KIND, layoutUndoTarget, settingsTools } from './tools/settings.ts';
import { scoreTools, scoreUndoTarget } from './tools/score.ts';
import { verifyTools } from './tools/verify.ts';

export const contactUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [KIND]: contactUndoTarget,
  [SETTINGS_KIND]: settingsUndoTarget,
  [LAYOUT_KIND]: layoutUndoTarget,
  [PAIR_KIND]: pairUndoTarget,
  [IMPORT_KIND]: importUndoTarget,
  [SCORE_RULES_KIND]: scoreRulesUndoTarget,
  [SCORE_KIND]: scoreUndoTarget,
};

export interface ContactsOptions {
  pools: { app: Pool; migrator: Pool };
  db: TenantDatabase;
  files: FilePut;
  erasurePollMs?: number;
  awaitJournal?: boolean;
  onError?: (error: unknown) => void;
}

export interface ContactsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  erasures: { stop(): void; wake(): void };
}

export function createContacts(options: ContactsOptions): ContactsModule {
  const erasures = createErasureWorker({
    migrator: options.pools.migrator,
    ...(options.erasurePollMs === undefined ? {} : { pollMs: options.erasurePollMs }),
    ...(options.awaitJournal === undefined ? {} : { awaitJournal: options.awaitJournal }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  registerKindHooks(VALUES_HOOK, { beforeUndoLock: lockUndoValues });
  registerKindHooks(LAYOUT_KIND, { private: true });
  const tools = [...coreTools(), copyContact, ...listTools(), ...settingsTools(), ...mergeTools(), ...ioTools({ files: options.files }), ...privacyTools(), ...verifyTools(), ...scoreTools()];
  registerKindHooks(SCORE_KIND, { loggedAs: scoreLoggedAs, hiddenWith: 'engagementScore' }, 'contacts');
  return { tools, undoTargets: contactUndoTargets, erasures };
}

export { contactFileOwners };
export { type EmailStatus } from './verifier.ts';
export { EMAIL_VERIFY_PRICE_MICROS } from './tools/verify.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
