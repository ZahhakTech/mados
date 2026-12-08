// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { waitingRequestOf } from '@mados/approvals';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { seenIds } from './hooks.ts';
import { findRecords } from './state.ts';
import type { Place } from './util.ts';

export async function seenLiveIds(context: ToolContext, place: Place, ids: readonly string[]): Promise<string[]> {
  const found = await findRecords(context.db as ClientBase, place, ids);
  const seen = await seenIds(context, place, [...found.values()].filter((record) => record.deletedAt === null));
  return ids.filter((id) => seen.has(id));
}

export async function unseenIds(context: ToolContext, place: Place, ids: Iterable<string>): Promise<Set<string>> {
  const asked = [...new Set(ids)];
  if (asked.length === 0) return new Set();
  const found = await findRecords(context.db as ClientBase, place, asked);
  const seen = await seenIds(context, place, found.values());
  return new Set([...found.keys()].filter((id) => !seen.has(id)));
}

export async function askedSelection(db: ClientBase, place: Place, context: ToolContext, call: { tool: string; ask: string }): Promise<string[] | null> {
  const approvalId = context.approvalId;
  if (approvalId === undefined) return null;
  const { kind, id } = context.tenant.principal;
  const where = 'sub_account_id = $1 AND account_id = $2 AND approval_id = $3 AND principal_kind = $4 AND principal_id = $5 AND tool = $6 AND ask_hash = $7 AND used_at IS NULL';
  const { rows } = await db.query<{ ids: string[] }>(
    context.approved === true ? `UPDATE asked_selections SET used_at = now() WHERE ${where} RETURNING ids` : `SELECT ids FROM asked_selections WHERE ${where}`,
    [place.subAccountId, place.accountId, approvalId, kind, id, call.tool, call.ask],
  );
  const kept = rows[0]?.ids;
  return kept === undefined ? null : seenLiveIds(context, place, kept);
}

export function keepAskedSelection(context: ToolContext, place: Place, call: { tool: string; input: unknown; ask: string; ids: readonly string[]; action?: string }): void {
  const tenant = context.tenant;
  context.keep(async (kept) => {
    const approvalId = await waitingRequestOf(kept, { tenant, tool: call.tool, input: call.input });
    if (approvalId === null) return;
    await kept.query(
      `INSERT INTO asked_selections (sub_account_id, account_id, id, tool, principal_kind, principal_id, ask_hash, ids, approval_id, action)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, $10) ON CONFLICT DO NOTHING`,
      [place.subAccountId, place.accountId, uuidv7(), call.tool, tenant.principal.kind, tenant.principal.id, call.ask, [...call.ids], approvalId, call.action ?? null],
    );
  });
}
