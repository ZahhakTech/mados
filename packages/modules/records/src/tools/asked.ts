// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { findRecords, recordNames, seenLiveIds, type Place } from '@mados/record-core';
import { INTERNAL_AGENTS, defineTool, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';

export const ASKED_LIST = 'records.asked.list';

export const ASKED_SHOWN = 100;

const Asked = z.object({
  approvalId: z.uuid(),
  action: z.string().nullable(),
  count: z.number().int(),
  records: z.array(z.object({ id: z.uuid(), kind: z.string(), name: z.string() })),
});

export function askedTools(): AnyTool[] {
  const list = defineTool({
    name: ASKED_LIST,
    title: "The Records an agent's requests name",
    description:
      "Part of the Approvals list's reads: for each request an agent's call filed with the Records it matched, the action in words, how many it matched when it asked, and those of them you see, by name.",
    input: z.object({ approvalIds: z.array(z.uuid()).min(1).max(100) }),
    output: z.object({ asked: z.array(Asked) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'approvals', action: 'view' },
    principals: ['user', ...INTERNAL_AGENTS],
    nestedIn: ['approvals.list', 'approvals.get'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Approvals are requests for one call, not configuration.' },
    examples: [{ approvalIds: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'] }],
    handler: async (input, context) => {
      const db = context.db as ClientBase;
      const { rows } = await db.query<{ approval_id: string; sub_account_id: string; account_id: string; ids: string[]; action: string | null }>(
        `SELECT DISTINCT ON (approval_id) approval_id, sub_account_id, account_id, ids, action FROM asked_selections
          WHERE account_id = $1 AND approval_id = ANY ($2::uuid[]) ORDER BY approval_id, id`,
        [context.tenant.accountId, input.approvalIds],
      );
      const asked: z.infer<typeof Asked>[] = [];
      for (const row of rows) {
        const place: Place = { subAccountId: row.sub_account_id, accountId: row.account_id };
        const reader: ToolContext = row.sub_account_id === context.tenant.subAccountId ? context : { ...context, visibility: await context.visibilityIn(row.sub_account_id) };
        const seen = (await seenLiveIds(reader, place, row.ids)).slice(0, ASKED_SHOWN);
        const found = await findRecords(db, place, seen);
        const names = await recordNames(db, row.sub_account_id, seen, reader.visibility);
        asked.push({
          approvalId: row.approval_id,
          action: row.action,
          count: row.ids.length,
          records: seen.map((id) => ({ id, kind: found.get(id)?.kind ?? 'record', name: names.get(id) ?? '' })),
        });
      }
      return { asked };
    },
  });
  return [list];
}
