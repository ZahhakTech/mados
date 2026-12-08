// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type PrincipalKind, type ToolDefinition } from '@mados/tools';
import type * as z from 'zod';

export const MODULE = 'snapshots';
export const UNDO_TOOL = 'activity-log.undo';
export const EXAMPLE_ID = '00000000-0000-4000-8000-000000000000';

export const PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'];

export const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A Snapshot is the copy itself.' } as const;

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'copy' | 'undo';

export function snapshotTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible' ? { tool: UNDO_TOOL } : definition.actionClass === 'read' ? { none: 'Reads change nothing.' } : { none: 'Corrected by a new action, such as a refund.' });
  return defineTool({
    scope: 'account',
    caps: {},
    spends: false,
    principals: PRINCIPALS,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: NOT_COPIED,
    ...definition,
    undo,
  });
}
