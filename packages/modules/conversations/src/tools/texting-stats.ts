// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, recordTool, rows } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { MODULE } from '../store.ts';

export const TEXTING_STATS = 'conversations.texting-stats.list';

const READERS = ['phone.overview.get', 'phone.clients.list', 'phone.clients.export', 'phone.warnings.check'];

export function textingStatsTools(): AnyTool[] {
  const stats = recordTool({
    name: TEXTING_STATS,
    title: "Count the Sub-accounts' texts",
    description:
      "Part of the Account's phone overview only: for each Sub-account named (in reach), the texts (SMS and MMS) it sent in the last `days` days that reached the carrier, and how many of those the carrier delivered and how many failed or were undelivered. Texts still scheduled, queued, blocked before sending or cancelled are not counted.",
    input: z.object({ subAccountIds: z.array(Id).max(10_000), days: z.number().int().min(1).max(90) }),
    output: z.object({
      subAccounts: z.array(z.object({ subAccountId: Id, sent: z.number().int().nonnegative(), delivered: z.number().int().nonnegative(), failed: z.number().int().nonnegative() })),
    }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    nestedIn: READERS,
    examples: [{ subAccountIds: [], days: 30 }],
    handler: async (input, context) => {
      if (input.subAccountIds.length === 0) return { subAccounts: [] };
      const found = await rows<{ sub_account_id: string; sent: number; delivered: number; failed: number }>(
        dbOf(context),
        'SELECT sub_account_id::text AS sub_account_id, sent, delivered, failed FROM public.conversations_texting_stats($1::uuid[], $2::integer)',
        [input.subAccountIds, input.days],
      );
      return { subAccounts: found.map((r) => ({ subAccountId: r.sub_account_id, sent: r.sent, delivered: r.delivered, failed: r.failed })) };
    },
  });
  return [stats];
}
