// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { CALL_DATA, CONVERSATIONS_EDIT } from '../common.ts';
import { Instant } from '../schemas.ts';

const BATCH = 5_000;

const KINDS = ['recordings', 'transcripts'] as const;

const REMOVE: Record<(typeof KINDS)[number], { set: string; has: string }> = {
  recordings: {
    set: `jsonb_set(data - 'recordingFailed', '{recording,state}', '"expired"')`,
    has: `(data #>> '{recording,state}' IN ('recording', 'stopped') OR (data #>> '{recording,state}' = 'off' AND data ->> 'recordingFailed' = 'true') OR (data ->> 'status' = 'voicemail' AND data ->> 'recordingFileId' IS NOT NULL AND data #>> '{recording,state}' <> 'expired'))`,
  },
  transcripts: {
    set: `data || jsonb_build_object('segments', '[]'::jsonb, 'summary', NULL,
            'transcription', jsonb_build_object('state', 'skipped', 'reason', 'Removed after its retention period.'),
            'voicemail', CASE WHEN data -> 'voicemail' = 'null'::jsonb THEN 'null'::jsonb ELSE (data -> 'voicemail') || '{"words": ""}'::jsonb END)`,
    has: `((data ? 'nativeTranscript' AND data #>> '{transcription,state}' IN ('pending','stopped')) OR data -> 'segments' <> '[]'::jsonb OR data ->> 'summary' IS NOT NULL OR coalesce(data #>> '{voicemail,words}', '') <> '')`,
  },
};

export function retentionTools(): AnyTool[] {
  const purge = recordTool({
    name: 'phone.retention.purge',
    title: 'Remove call recordings or transcripts past their retention',
    description: `For the platform's nightly retention run (retention.run) only: removes the recordings, or the transcripts, of this Sub-account's calls that ended before the time given, ${BATCH} a run. The calls stay, with who, when and how they ended. What is removed cannot be restored.`,
    input: z.object({ kind: z.enum(KINDS), before: Instant }),
    output: z.object({ removed: z.number().int().nonnegative() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'Removed recordings and transcripts are gone for good.' },
    principals: ['system'],
    purges: true,
    copy: CALL_DATA,
    permission: CONVERSATIONS_EDIT,
    examples: [{ kind: 'recordings', before: '2026-01-01T00:00:00.000Z' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const remove = REMOVE[input.kind];
      const { rows } = await dbOf(context).query<{ id: string }>(
        `UPDATE phone.objects o SET data = ${remove.set}, version = o.version + 1
          WHERE (o.account_id, o.id) IN (
            SELECT account_id, id FROM phone.objects
             WHERE account_id = $2 AND sub_account_id = $1 AND kind = 'call' AND deleted_at IS NULL
               AND coalesce(data ->> 'endedAt', data ->> 'startedAt') IS NOT NULL
               AND coalesce(data ->> 'endedAt', data ->> 'startedAt')::timestamptz < $3::timestamptz AND ${remove.has}
             LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          RETURNING o.id`,
        [place.subAccountId, place.accountId, input.before],
      );
      if (rows.length === 0) return kept(context, { removed: 0 });
      context.activity.event({ type: 'phone.retention.purged', schemaVersion: 1, data: { kind: input.kind, before: input.before, count: rows.length } });
      return { removed: rows.length };
    },
  });
  return [purge];
}
