// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import type { Money } from './gateway.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AgentCap {
  agentId: string;
  dailyCap: Money | null;
  spentToday: Money;
  resetsAt: string;
  capped: boolean;
  version: number;
}

export async function agentCap(db: ClientBase, place: Place, agentId: string, now: number, lock = false, adding = 0): Promise<AgentCap> {
  const start = Math.floor(now / DAY_MS) * DAY_MS;
  const cap = await one<{ daily_cap_micros: string | null; currency: string; version: string }>(
    db,
    `SELECT daily_cap_micros::text, currency, version::text FROM ai_agent_caps WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3${lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, agentId],
  );
  const spent = await one<{ micros: string; currency: string | null }>(
    db,
    `SELECT coalesce(sum(cost_micros), 0)::text AS micros, max(cost_currency) AS currency FROM ai_calls
      WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 AND NOT own_key AND at >= to_timestamp($4 / 1000.0) AND at < to_timestamp($5 / 1000.0)`,
    [place.subAccountId, place.accountId, agentId, start, start + DAY_MS],
  );
  const currency = (cap?.daily_cap_micros != null ? cap.currency : undefined) ?? spent?.currency ?? 'USD';
  const spentToday = { amountMicros: Number(spent?.micros ?? 0), currency };
  const dailyCap = cap?.daily_cap_micros === null || cap === undefined ? null : { amountMicros: Number(cap.daily_cap_micros), currency };
  return {
    agentId,
    dailyCap,
    spentToday,
    resetsAt: new Date(start + DAY_MS).toISOString(),
    capped: dailyCap !== null && (spentToday.amountMicros >= dailyCap.amountMicros || spentToday.amountMicros + adding > dailyCap.amountMicros),
    version: Number(cap?.version ?? 0),
  };
}
