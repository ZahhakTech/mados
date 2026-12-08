// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { EXAMPLE_ID, Id, Instant, dbOf, invalid, rows, platformTool } from '../util.ts';

const Item = z.object({
  id: Id,
  subAccountId: Id,
  kind: z.enum(['send', 'step', 'due']),
  what: z.string(),
  charges: z.boolean(),
  restoredAt: Instant,
});

const Choose = z.object({ ids: z.array(Id).min(1).max(1000).optional(), all: z.boolean().optional() });

function chosen(input: z.output<typeof Choose>): string[] | null {
  if (input.all === true && input.ids !== undefined) throw invalid('ids', 'Name the items, or choose all, not both.');
  if (input.all !== true && input.ids === undefined) throw invalid('ids', 'Name the items to act on, or choose all.');
  return input.all === true ? null : input.ids ?? null;
}

export function restoredWorkTools(): AnyTool[] {
  const list = platformTool({
    name: 'restored-work.list',
    title: 'List work a restore brought back',
    description:
      'Lists the sends, workflow steps and reminders a restore of this Sub-account brought back from a backup, held so nothing runs on its own: each says what it would do and whether it charges the Wallet. Resume or drop each.',
    input: z.object({}),
    output: z.object({ items: z.array(Item) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{}],
    handler: async (_input, context) => {
      const found = await rows<{ id: string; sub_account_id: string; kind: 'send' | 'step' | 'due'; what: string; charges: boolean; restored_at: Date }>(
        dbOf(context),
        `SELECT id, sub_account_id, kind, what, charges, restored_at FROM engine.restored_work
          WHERE account_id = tenancy.account_id() AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])
          ORDER BY restored_at, kind, id LIMIT 1000`,
      );
      return { items: found.map((r) => ({ id: r.id, subAccountId: r.sub_account_id, kind: r.kind, what: r.what, charges: r.charges, restoredAt: r.restored_at.toISOString() })) };
    },
  });

  const resume = platformTool({
    name: 'restored-work.resume',
    title: 'Resume work a restore brought back',
    description:
      'Puts held sends, workflow steps or reminders a restore brought back into their queues, due now: a send checks consent and charges as it leaves, as any send does. Name them, or choose all of them here.',
    input: Choose,
    output: z.object({ resumed: z.number().int() }),
    tables: ['engine.restored_work', 'engine.dispatch', 'engine.pending', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const ids = chosen(input);
      const [row] = await rows<{ n: number }>(dbOf(context), 'SELECT engine.restored_work_resume($1::uuid[]) AS n', [ids]);
      const resumed = row?.n ?? 0;
      if (resumed === 0) context.activity.keep();
      else context.activity.event({ type: 'restored-work.resumed', schemaVersion: 1, data: { count: resumed, all: ids === null } });
      return { resumed };
    },
  });

  const drop = platformTool({
    name: 'restored-work.drop',
    title: 'Drop work a restore brought back',
    description: 'Drops held sends, workflow steps or reminders a restore brought back: they never run. Name them, or choose all of them here.',
    input: Choose,
    output: z.object({ dropped: z.number().int() }),
    tables: ['engine.restored_work'],
    actionClass: 'irreversible',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const ids = chosen(input);
      const [row] = await rows<{ n: number }>(dbOf(context), 'SELECT engine.restored_work_drop($1::uuid[]) AS n', [ids]);
      const dropped = row?.n ?? 0;
      if (dropped === 0) context.activity.keep();
      else context.activity.event({ type: 'restored-work.dropped', schemaVersion: 1, data: { count: dropped, all: ids === null } });
      return { dropped };
    },
  });

  return [list, resume, drop];
}
