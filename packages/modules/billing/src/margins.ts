// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import type { PlanConfig } from './plans.ts';

export type PlanMargins = NonNullable<PlanConfig['margins']>;

export function planMargins(plans: readonly PlanConfig[] | null): (accountId: string, db: Pick<Pool, 'query'>) => Promise<PlanMargins | null> {
  const byId = new Map((plans ?? []).flatMap((p) => (p.margins === null ? [] : [[p.id, p.margins] as const])));
  return async (accountId, db) => {
    if (byId.size === 0) return null;
    const { rows } = await db.query<{ plan_id: string | null }>("SELECT plan_id FROM billing.accounts WHERE account_id = $1 AND status IN ('trialing', 'active', 'past_due')", [accountId]);
    const id = rows[0]?.plan_id ?? null;
    return id === null ? null : (byId.get(id) ?? null);
  };
}
