// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type ToolDefinition } from '@mados/tools';
import type * as z from 'zod';
import { PRINCIPALS, RECORD_DATA } from './util.ts';

export const UNDO_TOOL = 'activity-log.undo';

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy';

export function recordTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible'
      ? { tool: UNDO_TOOL }
      : definition.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : { none: 'Undo the changes it made through their own Activity log entries.' });
  return defineTool({
    scope: 'sub-account',
    caps: {},
    spends: false,
    principals: PRINCIPALS,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: RECORD_DATA,
    ...definition,
    undo,
  });
}
