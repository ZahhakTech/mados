// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';

export type TagDemand = Map<string, { accountId: string; count: number }>;

export interface Tags {
  next(): number;
}

export async function takeTags(pool: pg.Pool, demand: TagDemand, v: number): Promise<Map<string, Tags>> {
  const out = new Map<string, Tags>();
  if (demand.size === 0) return out;
  const subs = [...demand.keys()];
  const { rows } = await pool.query<{ sub_account_id: string; start: number; step: number }>(
    'SELECT sub_account_id, start, step FROM engine.advance_clocks($1::uuid[], $2::uuid[], $3::int[], $4)',
    [subs, subs.map((sub) => demand.get(sub)?.accountId), subs.map((sub) => demand.get(sub)?.count ?? 0), v],
  );
  for (const row of rows) {
    let tag = row.start;
    out.set(row.sub_account_id, {
      next() {
        const current = tag;
        tag += row.step;
        return current;
      },
    });
  }
  return out;
}

export function addDemand(demand: TagDemand, subAccountId: string, accountId: string, count = 1): void {
  const entry = demand.get(subAccountId);
  if (entry) entry.count += count;
  else demand.set(subAccountId, { accountId, count });
}
