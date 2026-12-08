// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../boot.ts';

export async function tablesWithoutMoveRule(h: Pick<Harness, 'pools'>): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ t: string }>('SELECT t FROM tenancy.tables_without_move_rule() t');
  return rows.map((row) => row.t);
}
