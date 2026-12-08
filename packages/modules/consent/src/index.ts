// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { FilePut, RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { BUSINESS_KIND, USE_KIND, businessUndoTarget, useUndoTarget } from './businesses.ts';
import { createErasureFollower } from './erasures.ts';
import { rehashMarked } from './ledger.ts';
import { SETTINGS_KIND, settingsUndoTarget } from './settings.ts';
import { businessTools } from './tools/businesses.ts';
import { checkTools } from './tools/check.ts';
import { confirmPage, confirmationTools, type ConfirmationLinks } from './tools/confirmations.ts';
import { optOutStatsTools } from './tools/opt-out-stats.ts';
import { ledgerTools } from './tools/ledger.ts';
import { settingsTools } from './tools/settings.ts';

export { CONFIRM_PATH, type ConfirmationLinks } from './tools/confirmations.ts';

export const consentUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [BUSINESS_KIND]: businessUndoTarget,
  [USE_KIND]: useUndoTarget,
  [SETTINGS_KIND]: settingsUndoTarget,
};

export interface ConsentOptions {
  pools: { migrator: Pool };
  files: FilePut;
  hashKey: string;
  now?: () => number;
  erasurePollMs?: number;
  onError?: (error: unknown) => void;
  links?: ConfirmationLinks;
  runtime?: () => Runtime;
}

export interface ConsentModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  erasures: { stop(): void; wake(): void };
  confirm: { fetch(request: Request): Promise<Response> } | null;
}

export function createConsent(options: ConsentOptions): ConsentModule {
  if (options.hashKey.length < 16) throw new Error('Consent needs a destination hash key of at least 16 characters.');
  const now = options.now ?? Date.now;
  const erasures = createErasureFollower({
    migrator: options.pools.migrator,
    ...(options.erasurePollMs === undefined ? {} : { pollMs: options.erasurePollMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  let rehashed: Promise<void> | null = null;
  const ready = () =>
    (rehashed ??= rehashMarked(options.pools.migrator, options.hashKey).catch((error: unknown) => {
      rehashed = null;
      throw error;
    }));
  const tools: AnyTool[] = [
    ...businessTools(),
    ...ledgerTools({ hashKey: options.hashKey, files: options.files, now }),
    ...checkTools({ hashKey: options.hashKey, now }),
    ...settingsTools(),
    ...confirmationTools({ links: options.links ?? null, now }),
    ...optOutStatsTools(),
  ].map((tool) => ({
    ...tool,
    handler: async (input, context) => {
      await ready();
      return tool.handler(input, context);
    },
  }));
  const confirm = options.links && options.runtime ? confirmPage({ links: options.links, runtime: options.runtime }) : null;
  return { tools, undoTargets: consentUndoTargets, erasures, confirm };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
