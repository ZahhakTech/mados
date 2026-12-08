// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import type { Definition } from './schemas.ts';
import type { StepContracts } from './tools/common.ts';

export type Contracts = Record<string, number>;

export function contractsFor(definition: Definition, shipped: StepContracts): Contracts {
  const out: Contracts = {};
  for (const step of definition.steps) out[step.kind] ??= shipped.newest(step.kind);
  return out;
}

export function recordedContracts(recorded: unknown, definition: Definition): Contracts {
  if (recorded !== null && typeof recorded === 'object' && !Array.isArray(recorded)) return recorded as Contracts;
  const out: Contracts = {};
  for (const step of definition.steps) out[step.kind] = 1;
  return out;
}

export type Shipped = Record<string, { handlers: number[]; newest: number }>;

export async function deployCheck(migrator: Pool, shipped: Shipped): Promise<void> {
  const { rows } = await migrator.query<{ kind: string; contract: number; versions: string }>(
    `SELECT c.key AS kind, c.value::int AS contract, count(*)::text AS versions
       FROM workflow_versions v
       CROSS JOIN LATERAL jsonb_each_text(coalesce(v.contracts,
         (SELECT jsonb_object_agg(s->>'kind', 1) FROM jsonb_array_elements(coalesce(v.definition->'steps', '[]')) s))) c
      WHERE EXISTS (SELECT 1 FROM workflows w WHERE w.account_id = v.account_id AND w.id = v.workflow_id AND w.deleted_at IS NULL
                      AND w.live_version = v.number AND w.status IN ('published', 'paused'))
         OR EXISTS (SELECT 1 FROM workflow_enrollments e WHERE e.account_id = v.account_id AND e.workflow_id = v.workflow_id
                      AND e.version = v.number AND e.status = 'active')
      GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  const missing = rows.filter((r) => !(shipped[r.kind]?.handlers ?? [1]).includes(r.contract));
  if (missing.length === 0) return;
  throw new Error(
    `This deploy cannot start: its code no longer handles ${missing.map((m) => `${m.kind} step contract ${m.contract} (recorded by ${m.versions} live version${m.versions === '1' ? '' : 's'} or versions with active Enrollments)`).join(', ')}. Ship a handler for it, or wait until nothing runs on it.`,
  );
}
