// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase } from 'pg';

export async function runningRangeOf(db: ClientBase, place: { accountId: string; subAccountId: string }, workflowId: string, now: number): Promise<{ id: string; endsAt: Date } | null> {
  const { rows } = await db.query<{ id: string; ends_at: Date }>(
    `SELECT id, ends_at FROM workflow_scheduled_pauses
      WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND starts_at <= $4 AND ends_at > $4 AND $3::uuid = ANY (workflow_ids)
      ORDER BY ends_at DESC LIMIT 1`,
    [place.subAccountId, place.accountId, workflowId, new Date(now)],
  );
  return rows[0] ? { id: rows[0].id, endsAt: rows[0].ends_at } : null;
}

export async function heldByRange(db: ClientBase, place: { accountId: string; subAccountId: string }, rangeId: string, workflowId: string): Promise<void> {
  await db.query(
    `UPDATE workflow_scheduled_pauses SET paused_ids = array_append(paused_ids, $4::uuid)
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND NOT ($4::uuid = ANY (paused_ids))`,
    [place.subAccountId, place.accountId, rangeId, workflowId],
  );
}
