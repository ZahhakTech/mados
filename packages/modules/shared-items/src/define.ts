// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type PrincipalKind, type ToolDefinition } from '@mados/tools';
import type * as z from 'zod';

export const MODULE = 'shared-items';
export const UNDO_TOOL = 'activity-log.undo';

export const PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'];

export const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A Shared item is the link itself; its copies are made through it.' } as const;

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'copy' | 'undo';

export function sharedTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible' ? { tool: UNDO_TOOL } : definition.actionClass === 'read' ? { none: 'Reads change nothing.' } : { none: 'Corrected by a new action.' });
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
