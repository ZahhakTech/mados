// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';

export interface Selection {
  tools?: ReadonlySet<string>;
  features?: ReadonlySet<string>;
  share?: AcceptanceShare;
  deadline?: number;
}

export interface AcceptanceShare {
  run: string;
  shard: number;
  of: number;
  features: ReadonlySet<string>;
}

export function selection(env: NodeJS.ProcessEnv = process.env): Selection {
  const file = env['CHECK_TEST_PLAN'];
  if (!file) return {};
  const plan = JSON.parse(readFileSync(file, 'utf8')) as { impacted?: boolean; tools?: unknown; features?: unknown; acceptance?: { run?: unknown; shard?: unknown; of?: unknown; features?: unknown } };
  const names = (value: unknown) => new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
  const a = plan.acceptance;
  const share = a && typeof a.run === 'string' && /^[A-Za-z0-9_-]+$/.test(a.run) && typeof a.shard === 'number' && typeof a.of === 'number' ? { run: a.run, shard: a.shard, of: a.of, features: names(a.features) } : undefined;
  const deadline = Number(env['MADOS_ACCEPTANCE_DEADLINE']);
  return {
    ...(plan.impacted === true ? { tools: names(plan.tools), features: names(plan.features) } : {}),
    ...(share ? { share } : {}),
    ...(plan.impacted === true && Number.isFinite(deadline) && deadline > 0 ? { deadline } : {}),
  };
}
