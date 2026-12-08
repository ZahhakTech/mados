// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, json, kept, placeOf, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { agentCap, type AgentCap } from '../caps.ts';
import { readsAiCost } from '../gateway.ts';
import { MODULE, Money, SETTINGS_PRINCIPALS, aiTool } from './shapes.ts';

export const CAP_KIND = 'ai-agent-cap';
const AGENT_READ = 'live-ai-agents.get';

const AgentLimit = z.object({ agentId: z.uuid(), dailyCap: Money.nullable(), spentToday: Money.nullable(), resetsAt: z.string(), capped: z.boolean() });

const limitOut = async (context: ToolContext, cap: AgentCap) => ({ agentId: cap.agentId, dailyCap: cap.dailyCap, spentToday: (await readsAiCost(context)) ? cap.spentToday : null, resetsAt: cap.resetsAt, capped: cap.capped });

async function requireAgent(context: ToolContext, agentId: string): Promise<void> {
  const found = await context.tools.call(AGENT_READ, { id: agentId });
  if (found.ok) return;
  if (found.error.code === 'unknown_tool') throw new ToolError({ code: 'not_found', message: 'Not found.' });
  throw new ToolError(found.error);
}

export function limitTools(): { tools: AnyTool[]; undoTargets: Record<string, RecordUndoTarget> } {
  const get = aiTool({
    name: 'live-ai-agents.limits.get',
    title: "Read an AI agent's daily cap",
    description: "An AI agent's daily spending cap, what it spent today at the price the Sub-account pays, and when the day resets (midnight in the Account's zone).",
    input: z.object({ agentId: z.uuid() }),
    output: AgentLimit,
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    examples: [{ agentId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    handler: async (input, context) => {
      await requireAgent(context, input.agentId);
      return limitOut(context, await agentCap(dbOf(context), placeOf(context.tenant), input.agentId, context.now()));
    },
  });

  const set = aiTool({
    name: 'live-ai-agents.limits.set',
    title: "Set an AI agent's daily cap",
    description:
      "Caps what an AI agent may spend in a day, on top of the Sub-account's Wallet caps; null removes the cap. Past it, the agent's calls are refused before the model runs until midnight in the Account's zone. A cap below today's spend takes effect at once.",
    input: z.object({ agentId: z.uuid(), dailyCap: Money.extend({ currency: z.string().regex(/^[A-Z]{3}$/) }).nullable() }),
    output: AgentLimit,
    tables: ['ai_agent_caps'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ agentId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', dailyCap: { amountMicros: 20_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      if (input.dailyCap !== null && input.dailyCap.amountMicros < 0) {
        throw new ToolError({ code: 'invalid_input', message: 'A cap must be zero or more.', fields: [{ path: 'dailyCap', message: 'A cap must be zero or more.' }] });
      }
      await requireAgent(context, input.agentId);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await agentCap(db, place, input.agentId, context.now(), true);
      const same = (before.dailyCap === null && input.dailyCap === null) || (before.dailyCap !== null && input.dailyCap !== null && before.dailyCap.amountMicros === input.dailyCap.amountMicros && before.dailyCap.currency === input.dailyCap.currency);
      if (same) return kept(context, await limitOut(context, before));
      const version = before.version + 1;
      await db.query(
        `INSERT INTO ai_agent_caps (sub_account_id, account_id, agent_id, daily_cap_micros, currency, version) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (sub_account_id, account_id, agent_id) DO UPDATE SET daily_cap_micros = EXCLUDED.daily_cap_micros, currency = EXCLUDED.currency, version = EXCLUDED.version`,
        [place.subAccountId, place.accountId, input.agentId, input.dailyCap?.amountMicros ?? null, input.dailyCap?.currency ?? before.spentToday.currency, version],
      );
      context.activity.change({
        recordKind: CAP_KIND,
        recordId: input.agentId,
        before: before.version === 0 ? null : json({ dailyCap: before.dailyCap }),
        after: json({ dailyCap: input.dailyCap }),
        versionBefore: before.version === 0 ? null : before.version,
        versionAfter: version,
      });
      return limitOut(context, await agentCap(db, place, input.agentId, context.now()));
    },
  });

  const undoTargets: Record<string, RecordUndoTarget> = {
    [CAP_KIND]: {
      async lockVersion(db, place, agentId) {
        const row = await db.query<{ version: string }>('SELECT version::text FROM ai_agent_caps WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 FOR UPDATE', [
          place.subAccountId,
          place.accountId,
          agentId,
        ]);
        return row.rows[0] ? Number(row.rows[0].version) : null;
      },
      async restore(db, place, agentId, state) {
        const cap = (state as { dailyCap?: { amountMicros: number; currency: string } | null } | null)?.dailyCap ?? null;
        const row = await db.query<{ version: string }>(
          `UPDATE ai_agent_caps SET daily_cap_micros = $4, currency = coalesce($5, currency), version = version + 1
            WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 RETURNING version::text`,
          [place.subAccountId, place.accountId, agentId, cap?.amountMicros ?? null, cap?.currency ?? null],
        );
        return { version: Number(row.rows[0]?.version ?? 1) };
      },
    },
  };

  return { tools: [get, set], undoTargets };
}
