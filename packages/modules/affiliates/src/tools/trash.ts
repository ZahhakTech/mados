// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, kept, placeOf, recordTool, rows } from '@mados/record-core';
import { EventJobInput, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { MODULE } from '../store.ts';
import { commissionSaved, loadCommissions } from './commissions.ts';

const PURGED = 'records.trash.purged';

export function trashTools(): AnyTool[] {
  const apply = recordTool({
    name: 'affiliates.trash.apply',
    title: 'Void what purged affiliates were owed',
    description:
      "The platform's own job on each purge of the trash: commissions of affiliates whose Record is purged, earned and in no payout, are void (kept, owed to no one), each logged. It reads which affiliates are purged from the database, never from the event.",
    input: EventJobInput,
    output: z.object({ voided: z.number().int() }),
    tables: ['affiliate_commissions'],
    actionClass: 'irreversible',
    undo: { none: 'A purged affiliate never comes back, so what they were owed cannot be paid.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'edit' },
    onEvents: [PURGED],
    examples: [{ eventId: '00000000-0000-7000-8000-000000000000', type: PURGED, recordKind: null, recordId: null }],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const due = await rows<{ id: string }>(
        db,
        `SELECT c.id FROM affiliate_commissions c
          WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.status = 'earned' AND c.payout_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.affiliate_id)
          ORDER BY c.id FOR UPDATE OF c`,
        [place.subAccountId, place.accountId],
      );
      if (due.length === 0) return kept(context, { voided: 0 });
      const ids = due.map((r) => r.id);
      const before = new Map((await loadCommissions(db, place, ids)).map((c) => [c.id, c]));
      await db.query("UPDATE affiliate_commissions SET status = 'void' WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])", [place.subAccountId, place.accountId, ids]);
      for (const c of await loadCommissions(db, place, ids)) commissionSaved(context, c, before.get(c.id) ?? null);
      return { voided: ids.length };
    },
  });
  return [apply];
}
