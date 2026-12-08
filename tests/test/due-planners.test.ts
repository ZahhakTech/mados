// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import type { AnyTool } from '@mados/tools';
import { boot } from '../src/index.ts';

const NO_ROLE = ['provider', 'visitor', 'member', 'live-ai-agent', 'import'] as const;

const NEVER_PLANS: Readonly<Record<string, string>> = {};

function reaches(tool: AnyTool, byName: ReadonlyMap<string, AnyTool>): Set<string> {
  const seen = new Set<string>([tool.name]);
  const walk = (t: AnyTool): void => {
    for (const name of [...(t.includes ?? []), ...(t.visitor?.mayCall ?? [])]) {
      if (seen.has(name)) continue;
      seen.add(name);
      const next = byName.get(name);
      if (next) walk(next);
    }
  };
  walk(tool);
  return seen;
}

describe('due tools', () => {
  it("let every principal kind that reaches one of their planners plan them, or list why it never does", async () => {
    const h = await boot();
    try {
      const { rows } = await h.pools.migrator.query<{ tool: string; planned_by: string[]; planned_by_kinds: string[] }>(
        'SELECT tool, planned_by, planned_by_kinds FROM engine.due_tools ORDER BY tool',
      );
      const byName = new Map(h.registry.tools.map((t) => [t.name, t]));
      const missing: string[] = [];
      for (const tool of h.registry.tools) {
        const kinds = NO_ROLE.filter((kind) => tool.principals.includes(kind));
        if (kinds.length === 0) continue;
        const reached = reaches(tool, byName);
        for (const due of rows) {
          if (!due.planned_by.some((planner) => reached.has(planner))) continue;
          for (const kind of kinds) {
            const pair = `${tool.name} plans ${due.tool} as ${kind}`;
            if (!due.planned_by_kinds.includes(kind) && !(pair in NEVER_PLANS)) missing.push(pair);
          }
        }
      }
      expect(missing).toEqual([]);
    } finally {
      await h.close();
    }
  }, 240_000);
});
