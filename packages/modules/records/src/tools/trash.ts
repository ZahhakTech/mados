// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { purgeTrash } from '@mados/db';
import { DueEvent } from '@mados/engine';
import { EXAMPLE_ID, TRASH_DAYS, TRASH_PURGE_EVENT, TRASH_PURGE_TOOL, dbOf, kept, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';

const NO_LATER_THAN_THE_DATABASE = new Date(Date.UTC(9999, 0, 1));

const BATCH = 1_000;

export function trashTools(): AnyTool[] {
  const purge = recordTool({
    name: TRASH_PURGE_TOOL,
    title: 'Purge the trash',
    description: `For the platform's timers only: purges, for good, the Records of any kind that went to this Sub-account's trash ${TRASH_DAYS} days ago or more, with their notes, files, links and everything else that belongs to them, ${BATCH} a run. Opt-outs and financial records stay. Nothing purged can be restored.`,
    input: DueEvent,
    output: z.object({ purged: z.number().int().nonnegative() }),
    tables: ['records'],
    actionClass: 'irreversible',
    undo: { none: 'Purged Records are gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: 'contacts', action: 'delete' },
    examples: [{ eventId: EXAMPLE_ID, type: TRASH_PURGE_EVENT, recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    handler: async (_input, context) => {
      const ids = await purgeTrash(dbOf(context), NO_LATER_THAN_THE_DATABASE, BATCH);
      if (ids.length === 0) return kept(context, { purged: 0 });
      context.activity.event({ type: 'records.trash.purged', schemaVersion: 1, data: { recordIds: ids } });
      return { purged: ids.length };
    },
  });
  return [purge];
}
