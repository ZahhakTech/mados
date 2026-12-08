// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Api } from '../api/api-context.tsx';
import { ToolCallError } from '../api/tools.ts';
import type { ActivityEntry } from './types.ts';

export interface UndoResult {
  entryId: string;
  undoOf: string;
  conflicts: { recordId: string; reason: string }[];
}

export async function latestEntry(api: Api, recordId: string | null, actions: readonly string[]): Promise<ActivityEntry | null> {
  const { entries } = await api.call('activity-log.list', { ...(recordId === null ? {} : { recordId }), limit: 20 });
  const undone = new Set(entries.map((entry) => entry.undoOf).filter((id): id is string => id !== null));
  return (
    entries.find(
      (entry) =>
        entry.principal.id === api.session.userId &&
        entry.actionClass === 'reversible' &&
        entry.undoOf === null &&
        !undone.has(entry.id) &&
        (actions.length === 0 || actions.includes(entry.action)),
    ) ?? null
  );
}

function undoToolOf(tool: string | undefined): 'activity-log.undo' | 'opportunities.undo' {
  return tool?.startsWith('opportunities.') ? 'opportunities.undo' : 'activity-log.undo';
}

export async function undoEntry(api: Api, entryId: string, tool?: string): Promise<UndoResult> {
  if (undoToolOf(tool) === 'opportunities.undo') {
    try {
      return await api.call('opportunities.undo', { entryId });
    } catch (error) {
      if (!(error instanceof ToolCallError && error.body.code === 'not_found')) throw error;
    }
  }
  return api.call('activity-log.undo', { entryId });
}

export async function undoLatest(api: Api, recordId: string | null, actions: readonly string[]): Promise<UndoResult | null> {
  const entry = await latestEntry(api, recordId, actions);
  if (!entry) return null;
  return undoEntry(api, entry.id, entry.action);
}
