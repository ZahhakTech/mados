// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useToolQuery } from '../../api/api-context.tsx';
import { catalogs, type MessageKey, type Translate } from '../../i18n/translator.ts';

export interface AgentOptions {
  tools: string[];
  standardFields: string[];
  models: string[];
}

export function useAgentOptions(): AgentOptions | undefined {
  return useToolQuery('live-ai-agents.options', {}).data;
}

export const TOOL_GROUPS = ['reply', 'book', 'contact', 'verify'] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export function toolGroup(tool: string): ToolGroup {
  if (isCalendarTool(tool)) return 'book';
  if (tool.startsWith('live-ai-agents.')) return 'verify';
  if (tool.startsWith('conversations.') || tool.startsWith('knowledge-bases.')) return 'reply';
  return 'contact';
}

export function isCalendarTool(tool: string): boolean {
  return tool.startsWith('calendars.');
}

export function standardFieldWords(key: string, t: Translate): string {
  for (const candidate of [`records.contact.field.${key}`, `ai.field.${key}`]) {
    if (Object.hasOwn(catalogs.en, candidate)) return t(candidate as MessageKey);
  }
  return key;
}
