// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, lockRecords, placeOf, recordTool, rows } from '@mados/record-core';
import { uuidv7, type AnyTool, type Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { bookingSaved, keepOccurrenceFacts, loadBookings } from './booking.ts';
import { CALENDARS } from './tools/calendars.ts';

export const METRICS_BACKFILL = 'calendars.bookings.metrics.backfill';

const BATCH = 25;

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It only tells Reporting what is there; a copy counts its own bookings as it makes them.' } as const;

export function metricsBackfillTools(): AnyTool[] {
  const backfill = recordTool({
    name: METRICS_BACKFILL,
    title: 'Count existing series by their occurrences in Reporting',
    description: `For the platform's start-up job only: for up to ${BATCH} series here whose booking Metrics still hold one fact for the whole series, raises the events that write a fact for each occurrence and withdraw the old one, as the series' next save would. \`more\` says whether further series wait.`,
    input: z.object({}),
    output: z.object({ series: z.number().int(), more: z.boolean() }),
    tables: ['bookings', 'records'],
    actionClass: 'irreversible',
    undo: { none: 'It only tells Reporting what is there; no booking changes.' },
    principals: ['system'],
    permission: { module: CALENDARS, action: 'view' },
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const waiting = await rows<{ id: string }>(db, 'SELECT id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND recurrence IS NOT NULL AND NOT occurrence_facts ORDER BY id LIMIT $3', [
        place.subAccountId,
        place.accountId,
        BATCH + 1,
      ]);
      const ids = waiting.slice(0, BATCH).map((r) => r.id);
      if (ids.length === 0) return kept(context, { series: 0, more: false });
      await lockRecords(db, place, ids);
      let series = 0;
      for (const row of await loadBookings(db, place, ids)) {
        if (!row.recurrence || row.occurrence_facts) continue;
        bookingSaved(context, row, await keepOccurrenceFacts(db, place, row));
        series++;
      }
      return { series, more: waiting.length > BATCH };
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
    const { rows: places } = await options.migrator.query<{ account_id: string; sub_account_id: string }>(
      'SELECT DISTINCT account_id, sub_account_id FROM bookings WHERE recurrence IS NOT NULL AND NOT occurrence_facts',
    );
    for (const place of places) {
      for (let call = 0; call < 1000; call++) {
        if (stopped) return;
        const result = await options.runtime().run(
          METRICS_BACKFILL,
          {},
          {
            tenant: { accountId: place.account_id, subAccountId: place.sub_account_id, principal: { kind: 'system', id: 'calendars.metrics-backfill' }, permissionVersion: 1 },
            surface: 'workflow',
            operationId: `calendars-metrics-backfill-${uuidv7()}`,
          },
        );
        if (!result.ok) {
          options.onError?.(new Error(`${METRICS_BACKFILL} in ${place.sub_account_id}: ${result.error.code}: ${result.error.message}`));
          break;
        }
        if ((result.data as { more?: boolean }).more !== true) break;
      }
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
