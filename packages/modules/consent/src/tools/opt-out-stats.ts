// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, recordTool, rows } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';

export const OPT_OUT_STATS = 'consent.text-opt-outs.list';

const READERS = ['phone.overview.get', 'phone.clients.list', 'phone.clients.export', 'phone.warnings.check'];

export function optOutStatsTools(): AnyTool[] {
  const stats = recordTool({
    name: OPT_OUT_STATS,
    title: "Count the Sub-accounts' text opt-outs",
    description:
      "Part of the Account's phone overview only: for each Sub-account named (in reach), how many numbers withdrew from its texts in the last `days` days (an opt-out word, a request, or the carrier's block after STOP), each number once.",
    input: z.object({ subAccountIds: z.array(Id).max(10_000), days: z.number().int().min(1).max(90) }),
    output: z.object({ subAccounts: z.array(z.object({ subAccountId: Id, optOuts: z.number().int().nonnegative() })) }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    nestedIn: READERS,
    examples: [{ subAccountIds: [], days: 30 }],
    handler: async (input, context) => {
      if (input.subAccountIds.length === 0) return { subAccounts: [] };
      const found = await rows<{ recorded_in: string; opt_outs: number }>(
        dbOf(context),
        'SELECT sub_account_id::text AS recorded_in, opt_outs FROM public.consent_text_opt_outs($1::uuid[], $2::integer)',
        [input.subAccountIds, input.days],
      );
      return { subAccounts: found.map((r) => ({ subAccountId: r.recorded_in, optOuts: r.opt_outs })) };
    },
  });
  return [stats];
}
