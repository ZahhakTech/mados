// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from '@mados/tools';
import { contractsFor, recordedContracts } from '../contracts.ts';
import type { EnrollmentRow } from '../enrollments.ts';
import { Definition, type Step } from '../schemas.ts';
import { addVersion, dbOf, saveWorkflow, type VersionRow, type WorkflowRow } from '../store.ts';
import type { WorkflowsDeps } from './common.ts';

type AbTest = Extract<Step, { kind: 'ab-test' }>;

export const GOAL_MET = 'goal met';

const SURE = 0.95;

const FEWEST = 10;

function beats(a: { count: number; met: number }, b: { count: number; met: number }): number {
  if (a.count < FEWEST || b.count < FEWEST) return 0;
  const pooled = (a.met + b.met) / (a.count + b.count);
  const spread = Math.sqrt(pooled * (1 - pooled) * (1 / a.count + 1 / b.count));
  const diff = a.met / a.count - b.met / b.count;
  if (spread === 0) return diff > 0 ? 1 : 0;
  const z = diff / spread;
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail = (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return Math.min(1, Math.max(0, z >= 0 ? 1 - tail : tail));
}

export function testResults(rows: readonly EnrollmentRow[], step: AbTest): { paths: { branch: string; count: number; goalRate: number; confidence: number }[]; winner: string | null } {
  const paths = step.branches.map((b) => {
    const reached = rows.filter((e) => e.log.some((l) => l.stepId === step.id && l.branch === b.id));
    const met = reached.filter((e) => e.log.some((l) => l.stepId === step.id && l.reason === GOAL_MET)).length;
    return { branch: b.id, count: reached.length, goalRate: reached.length ? met / reached.length : 0, met };
  });
  const sure = paths.map((p) => {
    const best = paths.filter((o) => o !== p).sort((x, y) => y.goalRate - x.goalRate)[0];
    return best ? beats(p, best) : 0;
  });
  const lead = sure.findIndex((c) => c >= SURE);
  return { paths: paths.map((p, n) => ({ branch: p.branch, count: p.count, goalRate: p.goalRate, confidence: sure[n] ?? 0 })), winner: lead >= 0 ? (paths[lead]?.branch ?? null) : null };
}

export function ended(step: AbTest): boolean {
  return step.branches.some((b) => b.percent === 100);
}

export async function endTest(
  context: ToolContext,
  deps: WorkflowsDeps,
  row: WorkflowRow,
  live: VersionRow,
  step: AbTest,
  winner: string,
  keeps = false,
): Promise<{ saved: WorkflowRow; version: VersionRow }> {
  const definition = Definition.parse(live.definition);
  const steps = definition.steps.map((s) => (s.id === step.id && s.kind === 'ab-test' ? { ...s, branches: s.branches.map((b) => ({ ...b, percent: b.id === winner ? 100 : 0 })) } : s));
  const next = Definition.parse({ ...definition, steps });
  const contracts = { ...contractsFor(next, deps.stepContracts), ...recordedContracts(live.contracts, definition) };
  const version = await addVersion(dbOf(context), row, next, 'ab-test-end', live.number, [], contracts, keeps ? live : undefined);
  const saved = await saveWorkflow(context, row, { liveVersion: version.number, status: row.status === 'paused' ? 'paused' : 'published' });
  return { saved, version };
}
