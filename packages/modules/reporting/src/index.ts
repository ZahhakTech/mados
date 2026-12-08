// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import { registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import type { Deps } from './common.ts';
import { createFactsConsumer, type FactsConsumer } from './facts.ts';
import { createRegistry, type MetricDefinition } from './registry.ts';
import { createRollups, type Rollups } from './rollups.ts';
import { undoTargets } from './runs.ts';
import { DASHBOARD, PREFS, REPORT, SCHEDULE } from './store.ts';
import { clientScheduleTools } from './tools/client-schedules.ts';
import { dashboardTools } from './tools/dashboards.ts';
import { metricTools } from './tools/metrics.ts';
import { exportFileOwners, reportTools } from './tools/reports.ts';
import { scheduleRunTools, unsubscribePage, type ScheduleLinks } from './tools/schedule-runs.ts';
import type { Runtime } from '@mados/tools';

export interface ReportingOptions {
  pools: { app: Pool; migrator: Pool };
  db: TenantDatabase;
  files: FilePut;
  metrics?: readonly MetricDefinition[];
  consume?: boolean;
  now?: () => number;
  log?: (message: string) => void;
  links?: ScheduleLinks;
  runtime?: () => Runtime;
}

export interface ReportingModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
  facts: FactsConsumer;
  rollups: Rollups;
  unsubscribe: { fetch(request: Request): Promise<Response> } | null;
}

export function createReporting(options: ReportingOptions): ReportingModule {
  for (const spec of [DASHBOARD, PREFS, REPORT, SCHEDULE]) registerKindHooks(spec.kind, { private: true });
  const registry = createRegistry(options.metrics);
  const now = options.now ?? Date.now;
  const rollups = createRollups({ migrator: options.pools.migrator, now, ...(options.log ? { log: options.log } : {}) });
  const deps: Deps = { db: options.db, registry, files: options.files, now, rollups };
  const facts = createFactsConsumer({ migrator: options.pools.migrator, registry, run: options.consume ?? true, now: deps.now, ...(options.log ? { log: options.log } : {}) });
  return {
    tools: [...metricTools(deps), ...dashboardTools(deps), ...reportTools(deps), ...clientScheduleTools(deps), ...scheduleRunTools(deps, options.links ?? null)],
    undoTargets: undoTargets(deps.now),
    fileOwners: exportFileOwners,
    facts,
    rollups,
    unsubscribe: options.links && options.runtime ? unsubscribePage({ links: options.links, runtime: options.runtime }) : null,
  };
}

export { BUILT_IN, createRegistry, type FactOf, type MetricDefinition, type Projection } from './registry.ts';
export { UNSUBSCRIBE_PATH, reportRecipientLink, type ScheduleLinks } from './tools/schedule-runs.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
