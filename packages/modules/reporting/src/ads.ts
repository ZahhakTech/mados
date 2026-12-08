// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { rows, type Place } from '@mados/record-core';
import type { CallResult } from '@mados/tools';
import type { ClientBase } from 'pg';
import { MADE_CAMPAIGNS_SQL } from './touches.ts';

export const AD_BY = 'adBy';

export interface SaleFact {
  id: string;
  contact_id: string | null;
  dims: Record<string, unknown>;
}

interface AdOf {
  adId: string | null;
  adSetId: string | null;
  adCampaignId: string | null;
  adAccountId: string | null;
  network: string | null;
  by: 'lead-form' | 'click' | 'source' | 'utm';
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const word = (v: unknown): string | null => text(v)?.trim().toLowerCase() ?? null;

async function campaignsOf(db: ClientBase, place: Place): Promise<(value: unknown) => AdOf | null> {
  const found = await rows<{ id: string; ad_account: string | null; network: string | null; name: string | null; ref: string | null; current: boolean }>(
    db,
    `SELECT DISTINCT dims ->> 'adCampaignId' AS id, dims ->> 'adAccountId' AS ad_account, dims ->> 'network' AS network, dims ->> 'adCampaignName' AS name, dims ->> 'adCampaignRef' AS ref, false AS current
       FROM metric_facts WHERE sub_account_id = $1 AND account_id = $2 AND metric = 'ad-spend' AND NOT deleted AND dims ->> 'adCampaignId' IS NOT NULL
     UNION ALL
     SELECT c.id, c.dims ->> 'adAccountId', a.dims ->> 'network', c.dims ->> 'adCampaignName', c.dims ->> 'adCampaignRef', true
       FROM metric_facts c JOIN metric_facts a ON a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id
        AND a.metric = 'ad-account-catalogue' AND a.id = c.dims ->> 'adAccountId'
       WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.metric = 'ad-campaign-catalogue' AND NOT c.deleted`,
    [place.subAccountId, place.accountId],
  );
  const level = new Map<string, AdOf>();
  const byRef = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, key: string | null, id: string) => {
    if (key === null) return;
    into.set(key, (into.get(key) ?? new Set()).add(id));
  };
  for (const f of found) {
    if (f.current || !level.has(f.id)) level.set(f.id, { adId: null, adSetId: null, adCampaignId: f.id, adAccountId: f.ad_account, network: f.network, by: 'utm' });
    add(byRef, word(f.ref), f.id);
    add(byName, word(f.name), f.id);
  }
  return (value) => {
    const key = word(value);
    if (key === null) return null;
    const ids = byRef.get(key) ?? byName.get(key);
    const only = ids?.size === 1 ? [...ids][0] : undefined;
    return only === undefined ? null : (level.get(only) ?? null);
  };
}

export type PaymentOpportunities = (payments: readonly { id: string; contactId: string }[]) => Promise<ReadonlyMap<string, string | null>>;

const TRANSACTIONS = 'payments.transactions.list';
const PAGE = 200;

export function opportunitiesFromPayments(lookup: (tool: string, input: Record<string, unknown>) => Promise<CallResult>): PaymentOpportunities {
  return async (payments) => {
    const out = new Map<string, string | null>();
    const byContact = new Map<string, Set<string>>();
    for (const p of payments) byContact.set(p.contactId, (byContact.get(p.contactId) ?? new Set()).add(p.id));
    for (const [contactId, wanted] of byContact) {
      let cursor: string | undefined;
      for (;;) {
        const listed = await lookup(TRANSACTIONS, { contactId, kind: 'payment', limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
        if (!listed.ok) break;
        const page = listed.data as { transactions?: readonly { id?: unknown; opportunityId?: unknown }[]; cursor?: unknown };
        for (const t of page.transactions ?? []) if (typeof t.id === 'string' && wanted.has(t.id)) out.set(t.id, text(t.opportunityId));
        if (typeof page.cursor !== 'string' || [...wanted].every((id) => out.has(id))) break;
        cursor = page.cursor;
      }
    }
    return out;
  };
}

export async function attributeSales(
  db: ClientBase,
  place: Place,
  facts: readonly SaleFact[],
  sourceOf: (fact: SaleFact) => unknown,
  created: ReadonlyMap<string, unknown>,
  opportunitiesOf?: PaymentOpportunities,
): Promise<void> {
  if (facts.length === 0) return;
  const contacts = [...new Set(facts.map((f) => f.contact_id).filter((c): c is string => c !== null))];
  const links = new Map<string, AdOf>();
  if (contacts.length > 0) {
    const found = await rows<{ contact: string; dims: Record<string, unknown> }>(
      db,
      `SELECT DISTINCT ON (contact_id) contact_id::text AS contact, dims FROM metric_facts
        WHERE sub_account_id = $1 AND account_id = $2 AND metric = 'ad-contact' AND NOT deleted AND contact_id = ANY ($3::uuid[])
        ORDER BY contact_id, at, id`,
      [place.subAccountId, place.accountId, contacts],
    );
    for (const l of found) {
      const d = l.dims;
      links.set(l.contact, { adId: text(d['adId']), adSetId: text(d['adSetId']), adCampaignId: text(d['adCampaignId']), adAccountId: text(d['adAccountId']), network: text(d['network']), by: d['via'] === 'click' ? 'click' : 'lead-form' });
    }
  }
  const named = await campaignsOf(db, place);
  const known = contacts.filter((id) => !links.has(id) && created.get(id) !== null && created.get(id) !== undefined);
  const made = new Map<string, string>();
  if (known.length > 0) {
    const found = await rows<{ id: string; campaign: string | null }>(db, MADE_CAMPAIGNS_SQL, [place.subAccountId, place.accountId, known, known.map((id) => new Date(String(created.get(id))))]);
    for (const m of found) if (m.campaign !== null) made.set(m.id, m.campaign);
  }
  const brought = new Map<SaleFact, AdOf>();
  for (const f of facts) {
    const link = f.contact_id === null ? undefined : links.get(f.contact_id);
    const bySource = link ? null : named(sourceOf(f));
    const campaign = link || bySource || f.contact_id === null ? undefined : made.get(f.contact_id);
    const ad = link ?? (bySource ? { ...bySource, by: 'source' as const } : campaign === undefined ? null : named(campaign));
    if (ad) brought.set(f, ad);
  }
  const unnamed = [...brought.keys()].flatMap((f) => (!('opportunityId' in f.dims) && f.contact_id !== null ? [{ id: f.id, contactId: f.contact_id }] : []));
  const anyWon =
    opportunitiesOf !== undefined &&
    unnamed.length > 0 &&
    (await rows(db, `SELECT 1 FROM metric_facts WHERE sub_account_id = $1 AND account_id = $2 AND metric = 'won' AND NOT deleted LIMIT 1`, [place.subAccountId, place.accountId])).length > 0;
  const answered = anyWon && opportunitiesOf ? await opportunitiesOf(unnamed) : new Map<string, string | null>();
  const opportunityOf = (f: SaleFact): string | null => text(f.dims['opportunityId']) ?? answered.get(f.id) ?? null;
  const paid = [...new Set([...brought.keys()].map(opportunityOf).filter((o): o is string => o !== null))];
  const won = new Set<string>();
  if (paid.length > 0) {
    const found = await rows<{ id: string }>(db, `SELECT id FROM metric_facts WHERE sub_account_id = $1 AND account_id = $2 AND metric = 'won' AND NOT deleted AND id = ANY ($3::text[])`, [
      place.subAccountId,
      place.accountId,
      paid,
    ]);
    for (const w of found) won.add(w.id);
  }
  for (const [f, ad] of brought) {
    const opportunity = opportunityOf(f);
    if (opportunity !== null && won.has(opportunity)) continue;
    f.dims = { ...f.dims, adId: ad.adId, adSetId: ad.adSetId, adCampaignId: ad.adCampaignId, adAccountId: ad.adAccountId, network: ad.network, [AD_BY]: ad.by };
  }
}
