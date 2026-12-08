// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Instant } from '../schemas.ts';
import { MODULE } from './common.ts';

const BATCH = 5_000;

export function retentionTools(): AnyTool[] {
  const purge = recordTool({
    name: 'workflows.history.purge',
    title: 'Remove workflow history past its retention',
    description: `For the platform's nightly retention run (retention.run) only: clears the step history of this Sub-account's Enrollments that ended before the time given, and the engine's record of steps finished more than the days kept (30 at least), ${BATCH} a run. The Enrollments stay, with how they ended. What is removed cannot be restored.`,
    input: z.object({ kind: z.literal('workflow-history'), before: Instant, keepDays: z.number().int().min(30).max(3650) }),
    output: z.object({ removed: z.number().int().nonnegative() }),
    tables: ['workflow_enrollments'],
    actionClass: 'irreversible',
    undo: { none: 'Removed workflow history is gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: MODULE, action: 'delete' },
    examples: [{ kind: 'workflow-history', before: '2026-01-01T00:00:00.000Z', keepDays: 90 }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      const { rows } = await db.query<{ id: string }>(
        `UPDATE workflow_enrollments e SET log = '[]'::jsonb
          WHERE (e.sub_account_id, e.account_id, e.id) IN (
            SELECT sub_account_id, account_id, id FROM workflow_enrollments
             WHERE sub_account_id = $1 AND account_id = $2 AND ended_at IS NOT NULL AND ended_at < $3::timestamptz AND log <> '[]'::jsonb
             LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          RETURNING e.id`,
        [place.subAccountId, place.accountId, input.before],
      );
      const steps = (await db.query<{ n: number }>('SELECT engine.history_purge($1, $2) AS n', [input.keepDays, BATCH])).rows[0]?.n ?? 0;
      const removed = rows.length + steps;
      if (removed === 0) return kept(context, { removed: 0 });
      context.activity.event({ type: 'workflows.history.purged', schemaVersion: 1, data: { before: input.before, enrollments: rows.length, steps } });
      return { removed };
    },
  });
  return [purge];
}
