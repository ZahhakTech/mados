// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { LinkHost } from '@mados/shared';
import type { AnyTool } from '@mados/tools';
import { VERSION_KIND, snapshotUndoTargets, versionLoggedAs } from './store.ts';
import { applyTools } from './tools/apply.ts';
import { sharingTools } from './tools/sharing.ts';
import { snapshotTools } from './tools/snapshots.ts';

export interface SnapshotsOptions {
  linkOrigin?: string;
  linkHost?: LinkHost;
}

export interface SnapshotsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export function createSnapshots(options: SnapshotsOptions = {}): SnapshotsModule {
  const linkOrigin = options.linkOrigin ?? 'https://app.example.com';
  registerKindHooks(VERSION_KIND, { accountLoggedAs: versionLoggedAs });
  return { tools: [...snapshotTools(), ...applyTools(), ...sharingTools({ linkOrigin, linkHost: options.linkHost ?? null })], undoTargets: snapshotUndoTargets };
}

export { startPurchaseImports, type PurchaseImports, type PurchaseImportsOptions } from './purchases.ts';
export { STARTERS } from './starters.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
