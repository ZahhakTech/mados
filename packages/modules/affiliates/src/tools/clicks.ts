// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, notFound, placeOf, recordTool } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { CLICK_TOOL } from '../serve.ts';
import { MODULE, loadAffiliate, loadProgram, takeReferenced } from '../store.ts';

export const LINK_CLICKED = 'affiliates.link.clicked';

export function clickTools(): AnyTool[] {
  const record = recordTool({
    name: CLICK_TOOL,
    title: "Record an opening of an affiliate's link",
    description:
      "The platform's own job, run by the referral link service for each opening of an affiliate's referral link (ref) or recruiting link (join): counts it (a link preview's or scanner's fetch apart) and answers the program's landing page, where the visitor goes on.",
    input: z.object({ affiliateId: Id, via: z.enum(['ref', 'join']), scanner: z.boolean() }),
    output: z.object({ landingUrl: z.string().nullable(), live: z.boolean() }),
    tables: ['affiliate_clicks'],
    actionClass: 'irreversible',
    undo: { none: 'An opening happened; it is counted as it was.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ affiliateId: EXAMPLE_ID, via: 'ref', scanner: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await takeReferenced(db, place, { affiliates: [input.affiliateId] });
      const affiliate = await loadAffiliate(db, place, input.affiliateId);
      if (!affiliate || affiliate.deleted_at !== null) throw notFound();
      const program = await loadProgram(db, place, affiliate.program_id);
      const programLive = program !== null && program.deleted_at === null;
      const live = programLive && affiliate.status === 'active';
      const at = new Date(context.now());
      const clickId = uuidv7();
      await db.query('INSERT INTO affiliate_clicks (sub_account_id, account_id, id, affiliate_id, via, scanner, at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        place.subAccountId,
        place.accountId,
        clickId,
        affiliate.id,
        input.via,
        input.scanner || !live,
        at,
      ]);
      context.activity.event({
        type: LINK_CLICKED,
        schemaVersion: 1,
        data: { clickId, affiliateId: affiliate.id, programId: affiliate.program_id, affiliateContactId: affiliate.contact_id, via: input.via, counts: live && !input.scanner, at: at.toISOString() },
      });
      return { landingUrl: programLive ? (program?.landing_url ?? null) : null, live: programLive };
    },
  });
  return [record];
}
