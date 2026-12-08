// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, dbOf, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { currencyHere, firstNames, linksOf, type Deps } from '../deps.ts';
import { CommissionOut, Money, Payout } from '../schemas.ts';
import { MODULE, listAffiliates, loadProgram, type AffiliateRow } from '../store.ts';
import { commissionsOut, listCommissions } from './commissions.ts';
import { listPayouts } from './payouts.ts';

const Referral = z.object({ firstName: z.string().nullable(), amount: Money, referredAt: z.string() });

const PortalAffiliate = z.object({
  id: Id,
  programName: z.string(),
  status: z.enum(['active', 'paused', 'removed']),
  referralUrl: z.string(),
  recruitUrl: z.string(),
  coupon: z.string().nullable(),
  referrals: z.array(Referral),
  commissions: z.array(CommissionOut),
  payouts: z.array(Payout),
});

function memberContact(context: ToolContext): string {
  if (context.tenant.principal.kind !== 'member') throw notFound();
  return context.tenant.principal.id;
}

async function referralsOf(db: ClientBase, place: Place, affiliateId: string): Promise<z.input<typeof Referral>[]> {
  const found = await rows<{ contact_id: string; at: Date; currency: string | null; total: string | null }>(
    db,
    `SELECT r.contact_id, max(r.at) AS at, c.currency, sum(c.sale_micros)::text AS total
       FROM affiliate_referrals r
       LEFT JOIN affiliate_commissions c ON c.sub_account_id = r.sub_account_id AND c.account_id = r.account_id AND c.affiliate_id = r.affiliate_id
                                        AND c.customer_contact_id = r.contact_id AND c.level = 1 AND c.sale_key NOT LIKE 'contact:%'
      WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.affiliate_id = $3 AND r.contact_id IS NOT NULL
      GROUP BY r.contact_id, c.currency
      ORDER BY max(r.at) DESC, r.contact_id LIMIT 500`,
    [place.subAccountId, place.accountId, affiliateId],
  );
  const names = await firstNames(db, place, found.map((r) => r.contact_id));
  const currency = await currencyHere(db, place);
  return found.map((r) => ({
    firstName: names.get(r.contact_id) ?? null,
    amount: r.currency === null || r.total === null ? { amountMicros: 0, currency } : { amountMicros: Number(r.total), currency: r.currency },
    referredAt: r.at.toISOString(),
  }));
}

async function portalOut(context: ToolContext, deps: Deps, affiliate: AffiliateRow): Promise<z.input<typeof PortalAffiliate>> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const program = await loadProgram(db, place, affiliate.program_id);
  const commissions = await commissionsOut(context, await listCommissions(db, place, { affiliateId: affiliate.id }), 'all');
  return {
    id: affiliate.id,
    programName: program?.name ?? '',
    status: affiliate.status,
    ...(await linksOf(deps, place, affiliate)),
    coupon: affiliate.coupon,
    referrals: await referralsOf(db, place, affiliate.id),
    commissions,
    payouts: await listPayouts(db, place, [affiliate.id]),
  };
}

export function portalTools(deps: Deps): AnyTool[] {
  const get = recordTool({
    name: 'affiliates.portal.get',
    title: 'Open your affiliate tab',
    description:
      "A Member who is an affiliate reads their affiliate tab in the Client Portal: for each program, their referral and recruiting links, their coupon, the customers they referred (first names and what they paid), their commissions and their payouts. Never another affiliate's, and never a customer's email or phone.",
    input: z.object({}),
    output: z.object({ affiliates: z.array(PortalAffiliate) }),
    tables: [],
    actionClass: 'read',
    principals: ['member'],
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const contactId = memberContact(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const mine = (await listAffiliates(db, place, { contactId })).filter((a) => a.deleted_at === null);
      const out: z.input<typeof PortalAffiliate>[] = [];
      for (const affiliate of mine) out.push(await portalOut(context, deps, affiliate));
      return { affiliates: out };
    },
  });

  const referrals = recordTool({
    name: 'affiliates.portal.referrals',
    title: 'List your referrals',
    description: "A Member who is an affiliate lists the customers one of their enrolments referred: first names and what they paid. Another affiliate's is not found.",
    input: z.object({ affiliateId: Id }),
    output: z.object({ referrals: z.array(Referral) }),
    tables: [],
    actionClass: 'read',
    principals: ['member'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ affiliateId: '00000000-0000-7000-8000-000000000000' }],
    handler: async (input, context) => {
      const contactId = memberContact(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const [affiliate] = await listAffiliates(db, place, { contactId, ids: [input.affiliateId] });
      if (!affiliate || affiliate.deleted_at !== null || affiliate.contact_id !== contactId) throw notFound();
      return { referrals: await referralsOf(db, place, affiliate.id) };
    },
  });

  return [get, referrals];
}
