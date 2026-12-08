// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { CodeRuntime, Network } from '@mados/code-runtime';
import type { TenantDatabase } from '@mados/db';
import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import { deployCheck, type Shipped } from './contracts.ts';
import { ENROLLMENT_KIND, ENROLLMENT_RECORD_KIND, enrollmentLoggedAs, enrollmentRecordUndoTarget, enrollmentUndoTarget, followEnrollmentMerge } from './enrollments.ts';
import { WORKFLOW_KIND, workflowUndoTarget } from './store.ts';
import { enrollmentTools } from './tools/enrollments.ts';
import { fileTools } from './tools/files.ts';
import { APPROVAL_KIND, APP_KIND, CREDENTIAL_KIND, SEND_WINDOW_KIND, appStepsUndoTarget, approvalUndoTarget, credentialUndoTarget, miscTools, sendWindowUndoTarget } from './tools/misc.ts';
import { FOLDER_KIND, folderUndoTarget, organiseTools } from './tools/organise.ts';
import { TEST_KIND, testTools, testUndoTarget } from './tools/testing.ts';
import { ERROR_NOTIFICATIONS_KIND, FAILURE_WATCH_KIND, errorNotificationsUndoTarget, failureTools, failureWatchUndoTarget } from './tools/failures.ts';
import { runningTools } from './tools/running.ts';
import { timedTools } from './tools/timed.ts';
import { trashTools } from './tools/trash.ts';
import { enrollmentsFollowingRecords, planTrashFollowForUndo } from './trash.ts';
import { setTimedClock } from './timed.ts';
import { versionTools } from './tools/versions.ts';
import { workflowTools } from './tools/workflows.ts';
import { FIRST_CONTRACTS, type StepContracts } from './tools/common.ts';
import { inboundTools } from './tools/inbound.ts';
import { retentionTools } from './tools/retention.ts';
import { PAUSE_KIND, pauseTools, scheduledPauseUndoTarget } from './tools/pauses.ts';
import { metricsBackfillTools } from './metrics-backfill.ts';

export const workflowUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [WORKFLOW_KIND]: workflowUndoTarget,
  [ENROLLMENT_KIND]: enrollmentUndoTarget,
  [ENROLLMENT_RECORD_KIND]: enrollmentRecordUndoTarget,
  [FOLDER_KIND]: folderUndoTarget,
  [CREDENTIAL_KIND]: credentialUndoTarget,
  [SEND_WINDOW_KIND]: sendWindowUndoTarget,
  [APPROVAL_KIND]: approvalUndoTarget,
  [APP_KIND]: appStepsUndoTarget,
  [TEST_KIND]: testUndoTarget,
  [FAILURE_WATCH_KIND]: failureWatchUndoTarget,
  [PAUSE_KIND]: scheduledPauseUndoTarget,
  [ERROR_NOTIFICATIONS_KIND]: errorNotificationsUndoTarget,
};

export interface WorkflowsOptions {
  db: TenantDatabase;
  catalogue?: () => readonly AnyTool[];
  hookBase?: string;
  codeRuntime?: CodeRuntime;
  guidePrice?: (item: string, units: number) => number;
  stepContracts?: StepContracts;
  migrator?: Pool;
  network?: Network;
  now?: () => number;
}

export interface WorkflowsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  deployCheck(shipped: Shipped): Promise<void>;
}

export function createWorkflows(options: WorkflowsOptions): WorkflowsModule {
  setTimedClock(options.now ?? Date.now);
  registerKindHooks(ENROLLMENT_KIND, { loggedAs: enrollmentLoggedAs, merged: followEnrollmentMerge, followers: enrollmentsFollowingRecords, beforeUndoLock: planTrashFollowForUndo });
  registerKindHooks(FAILURE_WATCH_KIND, { private: true });
  let own: AnyTool[] = [];
  const deps = {
    db: options.db,
    catalogue: () => {
      const seen = new Set<string>();
      return [...own, ...(options.catalogue?.() ?? [])].filter((tool) => {
        if (seen.has(tool.name)) return false;
        seen.add(tool.name);
        return true;
      });
    },
    hookBase: options.hookBase ?? '',
    codeRuntime: options.codeRuntime,
    ...(options.guidePrice ? { guidePrice: options.guidePrice } : {}),
    stepContracts: options.stepContracts ?? FIRST_CONTRACTS,
    network: options.network,
  };
  own = [...workflowTools(deps), ...versionTools(deps), ...organiseTools(deps), ...fileTools(deps), ...enrollmentTools(deps), ...testTools(deps), ...miscTools(deps), ...failureTools(), ...runningTools(deps), ...timedTools(), ...trashTools(), ...pauseTools(), ...retentionTools(), ...metricsBackfillTools(), ...inboundTools({ ...(options.migrator ? { migrator: options.migrator } : {}) })];
  const migrator = options.migrator;
  return {
    tools: own,
    undoTargets: workflowUndoTargets,
    deployCheck: (shipped) => (migrator ? deployCheck(migrator, shipped) : Promise.reject(new Error('the Workflows deploy check needs the migration role (createWorkflows({ migrator }))'))),
  };
}

export { FORMAT, FORMATS_READ } from './schemas.ts';
export { startMetricsBackfill, type MetricsBackfill, type MetricsBackfillOptions } from './metrics-backfill.ts';
export { engineSteps } from './definition.ts';
export { CODE_USAGE_ITEM } from './code.ts';
export type { Shipped } from './contracts.ts';
export type { StepContracts } from './tools/common.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
