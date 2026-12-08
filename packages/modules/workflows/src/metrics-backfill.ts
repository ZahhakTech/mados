// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Runtime, AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { enrollmentEvents, findEnrollments } from './enrollments.ts';
import { dbOf, savedEvent, scopeOf, type WorkflowRow } from './store.ts';
import { workflowTool } from './tools/common.ts';

export const METRICS_BACKFILL = 'workflows.metrics.backfill';

export const BACKFILL_BEFORE = '2026-11-23T00:00:00Z';

const ENROLLMENT_DAYS = 90;

export function metricsBackfillTools(): AnyTool[] {
  const backfill = workflowTool({
    name: METRICS_BACKFILL,
    title: 'Count existing workflows in Reporting',
    description: `For the platform's start-up job only: raises, once per Sub-account, the events Reporting counts workflows from for what was there before Workflows raised them: a workflow saved for each workflow here, and an Enrollment started (with its step errors) for each Enrollment started in the last ${ENROLLMENT_DAYS} days. Test runs are left out. A second run does nothing.`,
    input: z.object({}),
    output: z.object({ workflows: z.number().int(), enrollments: z.number().int() }),
    tables: ['workflows', 'workflow_enrollments'],
    actionClass: 'irreversible',
    undo: { none: 'It only tells Reporting what is there; nothing changes.' },
    principals: ['system'],
    permission: { module: 'workflows', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const done = await db.query('SELECT 1 FROM activity_log WHERE account_id = $1 AND sub_account_id = $2 AND action = $3 LIMIT 1', [scope.accountId, scope.subAccountId, METRICS_BACKFILL]);
      if (done.rows.length > 0) {
        context.activity.keep();
        return { workflows: 0, enrollments: 0 };
      }
      const { rows: workflows } = await db.query<Pick<WorkflowRow, 'id' | 'sub_account_id' | 'status' | 'created_at' | 'deleted_at'>>(
        'SELECT id, sub_account_id, status, created_at, deleted_at FROM workflows WHERE account_id = $1 AND sub_account_id = $2 ORDER BY created_at, id',
        [scope.accountId, scope.subAccountId],
      );
      for (const row of workflows) savedEvent(context, row);
      const enrollments = await findEnrollments(
        db,
        `e.account_id = $1 AND e.sub_account_id = $2 AND NOT e.test AND e.started_at >= now() - make_interval(days => $3) ORDER BY e.started_at, e.id`,
        [scope.accountId, scope.subAccountId, ENROLLMENT_DAYS],
        { live: false },
      );
      for (const row of enrollments) enrollmentEvents(context, null, row);
      if (workflows.length === 0 && enrollments.length === 0) context.activity.keep();
      return { workflows: workflows.length, enrollments: enrollments.length };
    },
  });
  return [backfill];
}

export interface MetricsBackfillOptions {
  migrator: Pool;
  runtime: () => Runtime;
  onError?: (error: unknown) => void;
}

export interface MetricsBackfill {
  stop(): Promise<void>;
  settle(): Promise<void>;
}

export function startMetricsBackfill(options: MetricsBackfillOptions): MetricsBackfill {
  let stopped = false;
  const pass = (async () => {
    const { rows } = await options.migrator.query<{ account_id: string; sub_account_id: string }>(
      `SELECT DISTINCT w.account_id, w.sub_account_id FROM workflows w
        WHERE w.sub_account_id IS NOT NULL AND w.created_at < $1::timestamptz
          -- Only a live Sub-account of an open Account: one in the trash answers as missing (not_found),
          -- so it waits until it is restored, when the next start backfills it.
          AND tenancy.sub_account_live(w.account_id, w.sub_account_id)
          -- Nor a paused one: the platform may not act there until it is resumed, so it waits too.
          AND EXISTS (SELECT 1 FROM sub_accounts s WHERE s.account_id = w.account_id AND s.id = w.sub_account_id AND s.paused_at IS NULL)
          AND EXISTS (SELECT 1 FROM accounts c WHERE c.id = w.account_id AND c.closed_at IS NULL AND c.purged_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM activity_log a WHERE a.account_id = w.account_id AND a.sub_account_id = w.sub_account_id AND a.action = $2)`,
      [BACKFILL_BEFORE, METRICS_BACKFILL],
    );
    for (const place of rows) {
      if (stopped) return;
      const result = await options.runtime().run(
        METRICS_BACKFILL,
        {},
        {
          tenant: { accountId: place.account_id, subAccountId: place.sub_account_id, principal: { kind: 'system', id: 'workflows.metrics-backfill' }, permissionVersion: 1 },
          surface: 'workflow',
          operationId: `workflows-metrics-backfill-${place.sub_account_id}`,
        },
      );
      if (!result.ok) options.onError?.(new Error(`${METRICS_BACKFILL} in ${place.sub_account_id}: ${result.error.code}: ${result.error.message}`));
    }
  })().catch((error: unknown) => {
    if (!stopped) options.onError?.(error);
  });
  return {
    async stop() {
      stopped = true;
      await pass;
    },
    settle: () => pass,
  };
}
