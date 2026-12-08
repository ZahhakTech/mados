// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, placeOf, recordTool, rows } from '@mados/record-core';
import { Instant } from '../schemas.ts';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { filterSql } from '../filter.ts';
import { MODULE } from '../store.ts';
import { REPLY_SQL, slaChannel } from '../waiting.ts';

const MAX_WAITS = 20_000;

const Figures = z.object({
  waits: z.number().int().nonnegative(),
  answered: z.number().int().nonnegative(),
  breached: z.number().int().nonnegative(),
  medianSeconds: z.number().nonnegative().nullable(),
});

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function responseTools(deps: Deps): AnyTool[] {
  const report = recordTool({
    name: 'conversations.response-report',
    title: 'Response times',
    description:
      'Use this to see how fast the team answers: each time a Contact wrote and waited in the period (from and to, the last 7 days by default), whether and how fast it was answered, against the SLA first-response target, with the median and average first response, by who answered, by Channel and by day (UTC).',
    input: z.object({ from: Instant.optional(), to: Instant.optional() }),
    output: z.object({
      from: Instant,
      to: Instant,
      targetMinutes: z.number().int().positive().nullable(),
      waits: z.number().int().nonnegative(),
      answered: z.number().int().nonnegative(),
      stillWaiting: z.number().int().nonnegative(),
      withinTarget: z.number().int().nonnegative(),
      breached: z.number().int().nonnegative(),
      medianSeconds: z.number().nonnegative().nullable(),
      averageSeconds: z.number().nonnegative().nullable(),
      byResponder: z.array(z.object({ authorKind: z.string(), authorId: z.string(), answered: z.number().int().nonnegative(), medianSeconds: z.number().nonnegative().nullable() })),
      byChannel: z.array(Figures.extend({ channel: z.string() })),
      byDay: z.array(Figures.extend({ day: z.string() })),
      capped: z.boolean(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      const to = input.to ?? new Date(now).toISOString();
      const from = input.from ?? new Date(Date.parse(to) - 7 * 86_400_000).toISOString();
      const params: unknown[] = [place.subAccountId, place.accountId];
      const where = await filterSql({}, context, place, params);
      params.push(from, to);
      const [fromP, toP] = [`$${params.length - 1}`, `$${params.length}`];
      const found = await rows<{ asked_at: Date; channel: string; answered_at: Date | null; author_kind: string | null; author_id: string | null; target: number | null }>(
        db,
        `WITH e AS (
           SELECT o.conversation_id, o.at, o.id, o.direction, o.author_kind, o.author_id, o.channel,
                  lag(o.direction) OVER (PARTITION BY o.conversation_id ORDER BY o.at, o.id) AS prev
             FROM messages o JOIN conversations c ON c.sub_account_id = o.sub_account_id AND c.account_id = o.account_id AND c.id = o.conversation_id
            -- Kept simple: entries from 90 days before the period decide whether its first messages start a wait; a longer lookback if quiet threads span more.
            WHERE ${where} AND o.at < ${toP}::timestamptz AND o.at >= ${fromP}::timestamptz - interval '90 days'
              AND ((o.direction = 'inbound' AND o.kind IN ('message', 'voicemail') AND o.deleted_at IS NULL AND NOT (o.mailbox_id IS NOT NULL AND o.author_kind IS NULL)) OR (${REPLY_SQL}))
         ), starts AS (
           SELECT * FROM e WHERE direction = 'inbound' AND (prev IS NULL OR prev = 'outbound') AND at >= ${fromP}::timestamptz ORDER BY at LIMIT ${MAX_WAITS + 1}
         )
         SELECT s.at AS asked_at, s.channel, r.at AS answered_at, r.author_kind, r.author_id,
                (SELECT coalesce((pol.conversation_channel_minutes ->> ${slaChannel('s.channel')})::int, pol.conversation_response_minutes)
                   FROM sla_policies pol WHERE pol.sub_account_id = $1 AND pol.account_id = $2 AND pol.deleted_at IS NULL) AS target
           FROM starts s
           LEFT JOIN LATERAL (SELECT e2.at, e2.author_kind, e2.author_id FROM e e2 WHERE e2.conversation_id = s.conversation_id AND e2.direction = 'outbound' AND e2.at > s.at ORDER BY e2.at, e2.id LIMIT 1) r ON true`,
        params,
      );
      const capped = found.length > MAX_WAITS;
      const waits = found.slice(0, MAX_WAITS).map((w) => {
        const seconds = w.answered_at ? (w.answered_at.getTime() - w.asked_at.getTime()) / 1000 : null;
        const limit = w.target === null ? null : w.target * 60;
        const late = limit !== null && (seconds !== null ? seconds > limit : (now - w.asked_at.getTime()) / 1000 > limit);
        return { ...w, seconds, late, within: limit !== null && seconds !== null && seconds <= limit };
      });
      const figures = (list: typeof waits) => {
        const times = list.flatMap((w) => (w.seconds === null ? [] : [w.seconds]));
        return { waits: list.length, answered: times.length, breached: list.filter((w) => w.late).length, medianSeconds: median(times) };
      };
      const group = <K extends string>(key: (w: (typeof waits)[number]) => K) => {
        const out = new Map<K, typeof waits>();
        for (const w of waits) out.set(key(w), [...(out.get(key(w)) ?? []), w]);
        return [...out.entries()];
      };
      const times = waits.flatMap((w) => (w.seconds === null ? [] : [w.seconds]));
      const policy = await rows<{ minutes: number | null }>(db, 'SELECT conversation_response_minutes AS minutes FROM sla_policies WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
      ]);
      return {
        from,
        to,
        targetMinutes: policy[0]?.minutes ?? null,
        waits: waits.length,
        answered: times.length,
        stillWaiting: waits.length - times.length,
        withinTarget: waits.filter((w) => w.within).length,
        breached: waits.filter((w) => w.late).length,
        medianSeconds: median(times),
        averageSeconds: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null,
        byResponder: group((w) => (w.author_kind === null ? '' : `${w.author_kind}:${w.author_id ?? ''}`))
          .filter(([k]) => k !== '')
          .map(([k, list]) => {
            const [authorKind = '', authorId = ''] = k.split(':');
            const answeredTimes = list.flatMap((w) => (w.seconds === null ? [] : [w.seconds]));
            return { authorKind, authorId, answered: answeredTimes.length, medianSeconds: median(answeredTimes) };
          })
          .sort((a, b) => b.answered - a.answered),
        byChannel: group((w) => w.channel).map(([channel, list]) => ({ channel, ...figures(list) })),
        byDay: group((w) => w.asked_at.toISOString().slice(0, 10))
          .map(([day, list]) => ({ day, ...figures(list) }))
          .sort((a, b) => a.day.localeCompare(b.day)),
        capped,
      };
    },
  });
  return [report];
}
