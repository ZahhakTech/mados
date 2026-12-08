// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, placeOf, recordTool } from '@mados/record-core';
import { deleteDocuments, type SearchIndexOptions } from '@mados/search';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Instant } from '../schemas.ts';
import { MODULE } from '../store.ts';

const BATCH = 5_000;

const KINDS = ['message-bodies', 'message-events', 'recordings', 'transcripts'] as const;

const REMOVE: Record<(typeof KINDS)[number], { set: string; has: string }> = {
  'message-bodies': { set: "body = '', html = NULL, send_body = NULL, send_html = NULL", has: "(body <> '' OR html IS NOT NULL OR send_body IS NOT NULL OR send_html IS NOT NULL)" },
  'message-events': { set: "status_history = '[]'::jsonb", has: "status_history <> '[]'::jsonb" },
  transcripts: { set: "call = call || '{\"transcript\": null}'::jsonb, body = CASE WHEN kind IN ('call', 'voicemail') THEN '' ELSE body END", has: "call ->> 'transcript' IS NOT NULL" },
  recordings: {
    set: `call = (call - 'recordingUnavailable') || '{"recording": false, "recordingState": "expired"}'::jsonb`,
    has: `((call ->> 'recording')::boolean IS TRUE OR call ->> 'recordingState' = 'failed' OR call ->> 'recordingUnavailable' = 'true')`,
  },
};

export function retentionTools(search: SearchIndexOptions | null): AnyTool[] {
  const purge = recordTool({
    name: 'conversations.retention.purge',
    title: 'Remove message data past its retention',
    description: `For the platform's nightly retention run (retention.run) only: removes from this Sub-account's messages older than the time given one kind of data (their bodies, their delivery events, or the transcripts and recordings of calls and voicemails), ${BATCH} a run, keeping who, when, the Channel and the status. Removed bodies and transcripts leave the search index at once. What is removed cannot be restored.`,
    input: z.object({ kind: z.enum(KINDS), before: Instant }),
    output: z.object({ removed: z.number().int().nonnegative() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'Removed message data is gone for good.' },
    principals: ['system'],
    purges: true,
    permission: { module: MODULE, action: 'delete' },
    examples: [{ kind: 'message-bodies', before: '2026-01-01T00:00:00.000Z' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const remove = REMOVE[input.kind];
      const { rows } = await dbOf(context).query<{ id: string }>(
        `UPDATE messages m SET ${remove.set}, version = m.version + 1
          WHERE (m.sub_account_id, m.account_id, m.id) IN (
            SELECT sub_account_id, account_id, id FROM messages
             WHERE sub_account_id = $1 AND account_id = $2 AND at < $3::timestamptz AND ${remove.has}
             LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          RETURNING m.id`,
        [place.subAccountId, place.accountId, input.before],
      );
      if (rows.length === 0) return kept(context, { removed: 0 });
      if ((input.kind === 'message-bodies' || input.kind === 'transcripts') && search !== null) await deleteDocuments(search, 'messages', rows.map((r) => r.id));
      context.activity.event({ type: 'conversations.retention.purged', schemaVersion: 1, data: { kind: input.kind, before: input.before, count: rows.length } });
      return { removed: rows.length };
    },
  });
  return [purge];
}
