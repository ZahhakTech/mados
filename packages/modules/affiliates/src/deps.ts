// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one, rows, standardValues, type Place } from '@mados/record-core';
import { linkOrigin, type LinkHost } from '@mados/shared';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { JOIN_PATH, REF_PATH, type AffiliateRow } from './store.ts';

export interface Deps {
  now: () => number;
  linkHost: LinkHost | null;
  fallbackOrigin: string;
}

export async function linksOf(deps: Deps, place: Place, affiliate: Pick<AffiliateRow, 'ref_token'>): Promise<{ referralUrl: string; recruitUrl: string }> {
  const origin = await linkOrigin(deps.linkHost, place, deps.fallbackOrigin);
  return { referralUrl: `${origin}${REF_PATH}${affiliate.ref_token}`, recruitUrl: `${origin}${JOIN_PATH}${affiliate.ref_token}` };
}

export async function firstNames(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids)];
  const values = unique.length ? await standardValues(db, place, 'contact', unique, ['firstName']) : new Map<string, Record<string, unknown>>();
  return new Map(unique.map((id) => {
    const name = values.get(id)?.['firstName'];
    return [id, typeof name === 'string' && name !== '' ? name : null];
  }));
}

export interface Totals {
  sales: number;
  owedMicros: number;
  paidMicros: number;
  currency: string;
}

export async function totalsOf(db: ClientBase, place: Place, affiliateIds: readonly string[]): Promise<Map<string, Totals>> {
  const found = affiliateIds.length
    ? await rows<{ affiliate_id: string; sales: number; owed: string; paid: string; currency: string | null }>(
        db,
        `SELECT affiliate_id,
                count(*) FILTER (WHERE level = 1 AND status <> 'reversed')::int AS sales,
                coalesce(sum(commission_micros - reversed_micros) FILTER (WHERE status = 'earned'), 0)::text AS owed,
                coalesce(sum(commission_micros) FILTER (WHERE status = 'paid'), 0)::text AS paid,
                min(currency) AS currency
           FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND affiliate_id = ANY ($3::uuid[]) GROUP BY affiliate_id`,
        [place.subAccountId, place.accountId, [...affiliateIds]],
      )
    : [];
  return new Map(found.map((r) => [r.affiliate_id, { sales: r.sales, owedMicros: Number(r.owed), paidMicros: Number(r.paid), currency: r.currency ?? 'USD' }]));
}

export async function currencyHere(db: ClientBase, place: Place): Promise<string> {
  const row = await one<{ currency: string | null }>(db, "SELECT currency FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 LIMIT 1", [place.subAccountId, place.accountId]);
  return row?.currency ?? 'USD';
}

export const isoNow = (context: ToolContext) => new Date(context.now()).toISOString();
