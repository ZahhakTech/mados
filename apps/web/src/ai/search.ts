// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const AGENT_TYPES = ['conversation', 'voice', 'knowledge', 'routine'] as const;

export type AgentType = (typeof AGENT_TYPES)[number];

export interface AgentsSearch {
  type?: AgentType;
  q?: string;
  trash?: boolean;
}

export function validateAgentsSearch(search: Record<string, unknown>): AgentsSearch {
  const type = search['type'];
  return {
    ...(typeof type === 'string' && (AGENT_TYPES as readonly string[]).includes(type) ? { type: type as AgentType } : {}),
    ...(typeof search['q'] === 'string' && search['q'] ? { q: search['q'] } : {}),
    ...(search['trash'] === true || search['trash'] === 'true' ? { trash: true } : {}),
  };
}
