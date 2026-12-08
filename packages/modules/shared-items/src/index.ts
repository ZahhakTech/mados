// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { sharedItemUndoTargets } from './store.ts';
import { itemTools } from './tools/items.ts';
import { pushTools } from './tools/pushes.ts';

export interface SharedItemsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export function createSharedItems(): SharedItemsModule {
  return { tools: [...itemTools(), ...pushTools()], undoTargets: sharedItemUndoTargets };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
