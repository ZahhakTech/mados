// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, invalid, kept, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Instant } from '../schemas.ts';

const BATCH = 5_000;

const KINDS = ['message-bodies', 'message-events'] as const;

export function retentionTools(): AnyTool[] {
  const purge = recordTool({
    name: 'email.retention.purge',
    title: 'Remove email bodies or events past their retention',
    description: `For the platform's nightly retention run (retention.run) only: removes from this Sub-account's email older than the time given its bodies, or its delivery, open and click events, ${BATCH} a run. Bounces, complaints and unsubscribes stay. What is removed cannot be restored.`,
    input: z.object({ kind: z.enum(KINDS), before: Instant, keepDays: z.number().int().min(90).max(3650).optional() }),
    output: z.object({ removed: z.number().int().nonnegative() }),
    tables: ['email_messages', 'email_events'],
    actionClass: 'irreversible',
    undo: { none: 'Removed email bodies and events are gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: 'conversations', action: 'delete' },
    examples: [{ kind: 'message-bodies', before: '2026-01-01T00:00:00.000Z' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      let removed: number;
      if (input.kind === 'message-bodies') {
        const { rows } = await db.query<{ id: string }>(
          `UPDATE email_messages m SET html = NULL, text = NULL, send_html = NULL, send_text = NULL, version = m.version + 1
            WHERE (m.sub_account_id, m.account_id, m.id) IN (
              SELECT sub_account_id, account_id, id FROM email_messages
               WHERE sub_account_id = $1 AND account_id = $2 AND coalesce(sent_at, created_at) < $3::timestamptz
                 AND (html IS NOT NULL OR text IS NOT NULL OR send_html IS NOT NULL OR send_text IS NOT NULL)
               LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
            RETURNING m.id`,
          [place.subAccountId, place.accountId, input.before],
        );
        removed = rows.length;
      } else {
        if (input.keepDays === undefined) throw invalid('keepDays', 'Events are removed by the days they are kept, which the retention run gives.');
        const { rows } = await db.query<{ n: number }>('SELECT public.email_events_purge($1, $2) AS n', [input.keepDays, BATCH]);
        removed = rows[0]?.n ?? 0;
      }
      if (removed === 0) return kept(context, { removed: 0 });
      context.activity.event({ type: 'email.retention.purged', schemaVersion: 1, data: { kind: input.kind, before: input.before, count: removed } });
      return { removed };
    },
  });
  return [purge];
}
