// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, invalid, jsonParam, rows } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { readsAiCost } from '../gateway.ts';
import * as z from 'zod';
import { MODULE, Money, UsageFeature, aiTool } from './shapes.ts';
import { BoundedLocalDate } from '@mados/shared/local-time';

const UsageLine = z.object({
  day: BoundedLocalDate,
  subAccountId: z.uuid(),
  feature: UsageFeature,
  agent: z.object({ kind: z.enum(['live-ai-agent', 'routine']), id: z.uuid(), name: z.string(), url: z.string() }).nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  minutes: z.number().nonnegative(),
  searches: z.number().int().nonnegative(),
  cost: Money.nullable(),
  ownKey: z.boolean(),
});

const AGENT_PATHS = { 'live-ai-agent': '/ai/live-agents/', routine: '/ai/routines/' } as const;

interface LineRow {
  day: string;
  sub_account_id: string;
  feature: z.output<typeof UsageFeature>;
  agent_kind: 'live-ai-agent' | 'routine' | null;
  agent_id: string | null;
  agent_name: string | null;
  own_key: boolean;
  input_tokens: string;
  output_tokens: string;
  seconds: string;
  searches: string;
  cost: string | null;
  currency: string | null;
}

export function usageTools(): AnyTool[] {
  const list = aiTool({
    name: 'ai.usage.list',
    title: 'List AI usage',
    description:
      "AI usage per day, Sub-account, feature (the assistant, AI agents, workflow AI steps, Routines, drafting, images and more) and agent, with tokens, minutes and cost, newest day first. In a Sub-account, that Sub-account at the price it pays; from the Account, every Sub-account in reach at the Account's price. Usage on the Sub-account's own model key shows tokens with no cost from us.",
    input: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      from: BoundedLocalDate.optional(),
      to: BoundedLocalDate.optional(),
      wholeAccount: jsonParam(z.boolean()).optional(),
      feature: UsageFeature.optional(),
    }),
    output: z.object({ lines: z.array(UsageLine), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'either',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { from: '2026-11-01', to: '2026-11-30', feature: 'drafting' }],
    handler: async (input, context) => {
      if (input.from !== undefined && input.to !== undefined && input.to < input.from) {
        throw invalid('to', `The range ends (${input.to}) before it starts (${input.from}).`);
      }
      const db = dbOf(context);
      const here = context.tenant.subAccountId;
      const limit = input.limit ?? 50;
      const offset = input.cursor !== undefined && /^\d{1,9}$/.test(input.cursor) ? Number(input.cursor) : 0;
      const cost = here === null ? `sum(c.account_cost_micros) FILTER (WHERE NOT c.waived)::text` : `sum(c.cost_micros) FILTER (WHERE NOT c.waived)::text`;
      const currency = here === null ? `CASE WHEN bool_or(c.account_cost_micros IS NOT NULL) THEN 'USD' END` : `max(c.cost_currency)`;
      const found = await rows<LineRow>(
        db,
        `SELECT to_char((c.at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, c.sub_account_id::text, c.feature, c.agent_kind, c.agent_id::text,
                max(c.agent_name) AS agent_name, c.own_key,
                sum(c.input_tokens)::text AS input_tokens, sum(c.output_tokens)::text AS output_tokens, sum(c.seconds)::text AS seconds,
                count(*) FILTER (WHERE c.kind = 'search')::text AS searches,
                ${cost} AS cost, ${currency} AS currency
           FROM ai_calls c
          WHERE c.account_id = tenancy.account_id()
            AND ($1::uuid IS NULL OR c.sub_account_id = $1)
            AND ($2::date IS NULL OR (c.at AT TIME ZONE 'UTC')::date >= $2)
            AND ($3::date IS NULL OR (c.at AT TIME ZONE 'UTC')::date <= $3)
            AND ($4::text IS NULL OR c.feature = $4)
          GROUP BY 1, 2, 3, 4, 5, 7, ${here === null ? '' : 'c.cost_currency, '}c.own_key
          ORDER BY 1 DESC, 2, 3, 5 NULLS FIRST, 7
          LIMIT $5 OFFSET $6`,
        [here, input.from ?? null, input.to ?? null, input.feature ?? null, limit + 1, offset],
      );
      const reads = await readsAiCost(context);
      const lines = found.slice(0, limit).map((r) => ({
        day: r.day,
        subAccountId: r.sub_account_id,
        feature: r.feature,
        agent: r.agent_kind !== null && r.agent_id !== null ? { kind: r.agent_kind, id: r.agent_id, name: r.agent_name ?? '', url: `${AGENT_PATHS[r.agent_kind]}${r.agent_id}` } : null,
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        minutes: Math.round((Number(r.seconds) / 60) * 100) / 100,
        searches: Number(r.searches),
        cost: r.own_key || !reads || r.cost === null || r.currency === null ? null : { amountMicros: Number(r.cost), currency: r.currency },
        ownKey: r.own_key,
      }));
      return { lines, cursor: found.length > limit ? String(offset + limit) : null };
    },
  });
  return [list];
}
