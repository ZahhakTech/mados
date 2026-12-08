// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { ARTICLE_LINE, CENTRE_LINE, articleUndoTarget, centreUndoTarget } from './store.ts';
import { articleTools } from './tools/articles.ts';
import { centreTools } from './tools/centre.ts';

export interface HelpdeskModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export function createHelpdesk(): HelpdeskModule {
  return {
    tools: [...articleTools(), ...centreTools()],
    undoTargets: { [ARTICLE_LINE]: articleUndoTarget, [CENTRE_LINE]: centreUndoTarget },
  };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
