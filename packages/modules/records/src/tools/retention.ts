// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';

const BATCH = 5_000;

export function retentionTools(): AnyTool[] {
  const purge = recordTool({
    name: 'activity-log.purge',
    title: 'Remove Activity log entries past their retention',
    description: `For the platform's nightly retention run (retention.run) only: removes this Sub-account's Activity log entries older than the days it keeps them (90 at least), ${BATCH} a run, by the database's clock. Entries about consent and payments stay. What is removed cannot be restored.`,
    input: z.object({ kind: z.literal('activity-log'), keepDays: z.number().int().min(90).max(3650) }),
    output: z.object({ removed: z.number().int().nonnegative() }),
    tables: ['activity_log', 'activity_log_lines'],
    actionClass: 'irreversible',
    undo: { none: 'Removed Activity log entries are gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ kind: 'activity-log', keepDays: 365 }],
    handler: async (input, context) => {
      const { rows } = await dbOf(context).query<{ n: number }>('SELECT public.activity_log_purge($1, $2) AS n', [input.keepDays, BATCH]);
      const removed = rows[0]?.n ?? 0;
      if (removed === 0) return kept(context, { removed: 0 });
      context.activity.event({ type: 'activity-log.retention.purged', schemaVersion: 1, data: { keepDays: input.keepDays, count: removed } });
      return { removed };
    },
  });
  return [purge];
}
