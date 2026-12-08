// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { BidMicros, Bidding, NetworkBidding, biddingOf, cpcBidOf } from '../../ad-bidding.ts';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { NeedsPerson, ToolError, notByAPerson, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { askBeforeSending, changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, undoTarget, type ObjectKind, type Row } from '../../objects.ts';
import type { AdBudget, AdLevel, AdNetwork, AdTargeting, NetworkAdSet, NetworkCampaign, Refusal, TargetingPart } from '../../providers.ts';
import { Keyword, SetKeyword, keywordCriteria, storedKeyword, type AdKeyword, type SearchKeyword } from '../../ad-keywords.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';
import { AD, AD_ACCOUNT, Budget, campaignKeywords, adAccountHere, adContentOf, closedToCaller, connection, holdAdAgents, readWholeNext, refusedBy, type AdContent, type AdNetworks } from './common.ts';
import { BoundedLocalDate, BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An ad runs on one Sub-account's own ad account." } as const;
export const Delivery = z.enum(['draft', 'in-review', 'active', 'paused', 'rejected', 'ended']);
const AT_NETWORK = ['in-review', 'active', 'paused'];

export const atNetworkRow = (row: Readonly<Record<string, unknown>>) => row['deleted_at'] === null && typeof row['external_ref'] === 'string' && AT_NETWORK.includes(String(row['delivery']));

const moneyText = (micros: number) => (micros / 1_000_000).toFixed(2);

export const AD_CAMPAIGN: ObjectKind = {
  kind: 'ad-campaign',
  table: 'ad_campaigns',
  columns: ['ad_account_id', 'name', 'objective', 'budget', 'budget_at', 'share_budget', 'special_ad_categories', 'negative_keywords', 'bidding', 'external_ref', 'delivery', 'delivery_reason', 'outside', 'notes', 'deleted_at'],
  remove: 'trash',
  stamped: true,
  jsonArrays: ['negative_keywords'],
  sends: {
    going: atNetworkRow,
    carries: ['budget', 'negative_keywords', 'bidding'],
    ask: (row) => ({ kind: 'money-above-cap', words: `Changing the budget of the Ad campaign "${text(row['name'])}" at its network changes what it spends; it needs a person's approval, as publishing it does.` }),
  },
};

export const AD_SET: ObjectKind = {
  kind: 'ad-set',
  table: 'ad_sets',
  columns: ['ad_campaign_id', 'ad_account_id', 'name', 'audience_id', 'page_ref', 'starts_at', 'ends_at', 'targeting', 'budget', 'cpc_bid_micros', 'instagram_ref', 'conversion_location', 'placements', 'external_ref', 'delivery', 'delivery_reason', 'outside', 'deleted_at'],
  remove: 'trash',
  stamped: true,
  jsonArrays: ['placements'],
  sends: {
    going: atNetworkRow,
    carries: ['audience_id', 'page_ref', 'starts_at', 'ends_at', 'targeting', 'budget', 'cpc_bid_micros', 'instagram_ref', 'conversion_location', 'placements'],
    ask: (row) => ({ kind: 'money-above-cap', words: `Changing whom or when the Ad set "${text(row['name'])}" reaches at its network changes what it spends; it needs a person's approval, as publishing it does.` }),
  },
};

export const Figures = z.object({
  spendMicros: z.number(),
  impressions: z.number(),
  clicks: z.number(),
  results: z.number(),
  leads: z.number(),
  conversions: z.number(),
  ctr: z.number().nullable().describe('Clicks per 100 impressions; null with no impressions.'),
  cpcMicros: z.number().nullable().describe('Spend per click; null with no clicks.'),
  costPerLeadMicros: z.number().nullable().describe('Spend per lead; null with no leads.'),
  costPerConversionMicros: z.number().nullable().describe('Spend per conversion; null with no conversions.'),
  cpmMicros: z.number().nullable().describe('Spend per 1,000 impressions; null with no impressions.'),
});
export type FiguresOut = z.input<typeof Figures>;
export const DayFigures = Figures.extend({ day: BoundedLocalDate });

export const Period = {
  from: BoundedLocalDate.optional().describe("The first day counted, in the ad account's time zone; from the first day when absent."),
  to: BoundedLocalDate.optional().describe("The last day counted, in the ad account's time zone; to today when absent."),
};

interface Sums {
  s: string | null;
  i: string | null;
  c: string | null;
  r: string | null;
  l: string | null;
  v: string | null;
}

export function figuresOf(t: Partial<Sums> | undefined): FiguresOut {
  const n = (v: string | null | undefined) => Number(v ?? 0) || 0;
  const spend = n(t?.s);
  const impressions = n(t?.i);
  const clicks = n(t?.c);
  const leads = n(t?.l);
  const conversions = n(t?.v);
  const per = (by: number) => (by > 0 ? Math.round(spend / by) : null);
  return {
    spendMicros: spend,
    impressions,
    clicks,
    results: n(t?.r),
    leads,
    conversions,
    ctr: impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 100 : null,
    cpcMicros: per(clicks),
    costPerLeadMicros: per(leads),
    costPerConversionMicros: per(conversions),
    cpmMicros: impressions > 0 ? Math.round((spend * 1000) / impressions) : null,
  };
}

const GROUP: Record<AdLevel, string> = { campaign: 's.ad_campaign_id', 'ad-set': 'a.ad_set_id', ad: 'a.id' };

function checkPeriod(period: { from?: string | undefined; to?: string | undefined }): void {
  if (period.from !== undefined && period.to !== undefined && period.from > period.to) throw invalid('to', `The period ends (${period.to}) before it starts (${period.from}).`);
}

export async function figuresBy(db: ClientBase, place: Place, level: AdLevel, ids: readonly string[], period: { from?: string | undefined; to?: string | undefined }): Promise<Map<string, FiguresOut>> {
  checkPeriod(period);
  const out = new Map<string, FiguresOut>();
  if (ids.length === 0) return out;
  const found = await rows<Sums & { id: string }>(db, `${SUMS(level, false)} GROUP BY 1`, [place.subAccountId, place.accountId, [...ids], period.from ?? null, period.to ?? null]);
  for (const id of ids) out.set(id, figuresOf(found.find((f) => f.id === id)));
  return out;
}

export async function daysOf(db: ClientBase, place: Place, level: AdLevel, id: string, period: { from?: string | undefined; to?: string | undefined }): Promise<z.input<typeof DayFigures>[]> {
  checkPeriod(period);
  const found = await rows<Sums & { id: string; day: string }>(db, `${SUMS(level, true)} GROUP BY 1, 2 ORDER BY 2`, [place.subAccountId, place.accountId, [id], period.from ?? null, period.to ?? null]);
  return found.map((f) => ({ day: f.day, ...figuresOf(f) }));
}

const SUMS = (level: AdLevel, byDay: boolean) => `SELECT ${GROUP[level]}::text AS id${byDay ? ", to_char(d.day, 'YYYY-MM-DD') AS day" : ''},
    sum(d.spend_micros)::text AS s, sum(d.impressions)::text AS i, sum(d.clicks)::text AS c, sum(d.results)::text AS r, sum(d.leads)::text AS l, sum(d.conversions)::text AS v
  FROM ad_days d
  JOIN ads a ON a.sub_account_id = d.sub_account_id AND a.account_id = d.account_id AND a.id = d.ad_id
  LEFT JOIN ad_sets s ON s.sub_account_id = a.sub_account_id AND s.account_id = a.account_id AND s.id = a.ad_set_id
  WHERE d.sub_account_id = $1 AND d.account_id = $2 AND ${GROUP[level]} = ANY ($3::uuid[]) AND ($4::date IS NULL OR d.day >= $4::date) AND ($5::date IS NULL OR d.day <= $5::date)`;

export const Conflict = z
  .array(z.object({ field: z.string(), network: z.unknown(), here: z.unknown(), at: Instant }))
  .describe("Settings changed both at the network and here since the last read: the network's value was kept, and each side's change shows.");

export const Targeting = z
  .object({
    countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250).optional().describe('ISO country codes, such as US or GB.'),
    ageMin: z.number().int().min(13).max(65).optional(),
    ageMax: z.number().int().min(13).max(65).optional(),
    keywords: z.array(SetKeyword).max(200).optional().describe('Google search keywords. A string is a positive broad match.'),
    places: z
      .array(z.object({ ref: z.string().min(1).max(200), name: z.string().max(300), kind: z.string().max(60).optional(), exclude: z.boolean().optional() }))
      .max(200)
      .optional()
      .describe('Regions, cities or postcodes by the network\'s ids (ad-targeting.search), each reached or left out (exclude).'),
    genders: z.array(z.enum(['male', 'female'])).max(2).optional().describe('Both, or neither, for everyone.'),
    languages: z.array(z.object({ ref: z.string().min(1).max(200), name: z.string().max(300) })).max(50).optional(),
    interests: z.array(z.object({ ref: z.string().min(1).max(200), name: z.string().max(300) })).max(200).optional(),
  })
  .describe("Who it reaches beyond a custom audience, by the parts its network takes (ad-accounts.networks' rules.targeting).");

export const AdCampaign = z.object({
  id: Id,
  adAccountId: Id,
  network: z.string(),
  currency: z.string(),
  name: z.string(),
  objective: z.string().describe('The goal the network optimises for, such as traffic, leads or sales.'),
  budget: z.object({ kind: z.enum(['daily', 'lifetime']), amountMicros: z.number() }).nullable().describe('Null when the budget sits on its Ad sets (budgetAt ad-set).'),
  budgetAt: z.enum(['campaign', 'ad-set']),
  shareBudget: z.boolean().describe('Its Ad sets share up to a fifth of their budgets.'),
  specialAdCategories: z.array(z.string()),
  bidding: NetworkBidding.optional(),
  negativeKeywords: z.array(Keyword),
  delivery: Delivery.describe('Its state at the network: draft (not sent), in-review, active, paused, rejected or ended.'),
  deliveryReason: z.string().nullable(),
  outside: z.boolean().describe("Made in the network's own ad manager and read here."),
  adSets: z.number().int(),
  ads: z.number().int(),
  figures: Figures,
  conflict: Conflict,
  notes: z.string(),
  syncedAt: Instant.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});

export const AdSet = z.object({
  cpcBidMicros: BidMicros.nullable().optional(),
  id: Id,
  adCampaignId: Id,
  adAccountId: Id,
  network: z.string(),
  currency: z.string(),
  name: z.string(),
  audienceId: Id.nullable(),
  pageRef: z.string().nullable(),
  startsAt: Instant.nullable(),
  endsAt: Instant.nullable(),
  targeting: Targeting.extend({ keywords: z.array(SetKeyword).optional() }),
  budget: z.object({ kind: z.enum(['daily', 'lifetime']), amountMicros: z.number() }).nullable().describe('Its own budget, when its Ad campaign keeps the budget on its Ad sets.'),
  instagramRef: z.string().nullable(),
  conversionLocation: z.string().nullable(),
  placements: z.array(z.string()).nullable().describe("Placements picked by hand; null for the network's automatic ones."),
  delivery: Delivery,
  deliveryReason: z.string().nullable(),
  outside: z.boolean(),
  ads: z.number().int(),
  figures: Figures,
  conflict: Conflict,
  syncedAt: Instant.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});

const conflictOf = (row: Row | undefined) => (Array.isArray(row?.['conflict']) ? (row['conflict'] as { field: string; network: unknown; here: unknown; at: string }[]) : []);
const deliveryOf = (row: Row | undefined) => {
  const d = Delivery.safeParse(row?.['delivery']);
  return d.success ? d.data : 'draft';
};

export function budgetOf(row: Row | undefined): { kind: 'daily' | 'lifetime'; amountMicros: number } {
  const b = (row?.['budget'] ?? {}) as Record<string, unknown>;
  return { kind: b['kind'] === 'lifetime' ? 'lifetime' : 'daily', amountMicros: Number(b['amountMicros'] ?? 0) || 0 };
}

type TargetingOut = {
  countries?: string[];
  ageMin?: number;
  ageMax?: number;
  keywords?: AdKeyword[];
  places?: { ref: string; name: string; kind?: string; exclude?: boolean }[];
  genders?: ('male' | 'female')[];
  languages?: { ref: string; name: string }[];
  interests?: { ref: string; name: string }[];
};

export function targetingOf(row: Row | undefined): TargetingOut {
  const t = (row?.['targeting'] ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);
  const refs = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).map((r) => ({ ref: text(r['ref']), name: text(r['name']) })) : undefined);
  const out: TargetingOut = {};
  const places = Array.isArray(t['places'])
    ? (t['places'] as Record<string, unknown>[]).map((r) => ({ ref: text(r['ref']), name: text(r['name']), ...(typeof r['kind'] === 'string' ? { kind: r['kind'] } : {}), ...(r['exclude'] === true ? { exclude: true } : {}) }))
    : undefined;
  if (places) out.places = places;
  const genders = Array.isArray(t['genders']) ? (t['genders'] as unknown[]).filter((g): g is 'male' | 'female' => g === 'male' || g === 'female') : undefined;
  if (genders) out.genders = genders;
  const languages = refs(t['languages']);
  if (languages) out.languages = languages;
  const interests = refs(t['interests']);
  if (interests) out.interests = interests;
  const countries = list(t['countries']);
  const keywords = t['keywords'];
  if (countries) out.countries = countries;
  if (Array.isArray(keywords)) out.keywords = keywords as AdKeyword[];
  if (typeof t['ageMin'] === 'number') out.ageMin = t['ageMin'];
  if (typeof t['ageMax'] === 'number') out.ageMax = t['ageMax'];
  return out;
}

export function adCampaignOut(row: Row, account: Row | undefined, counts: { adSets: number; ads: number }, figures: FiguresOut): z.input<typeof AdCampaign> {
  return {
    id: row.id,
    adAccountId: String(row['ad_account_id']),
    network: text(account?.['network']),
    currency: text(account?.['currency']),
    name: text(row['name']),
    objective: text(row['objective']),
    budget: row['budget'] === null || row['budget'] === undefined ? null : budgetOf(row),
    budgetAt: row['budget_at'] === 'ad-set' ? 'ad-set' : 'campaign',
    shareBudget: row['share_budget'] === true,
    ...(account?.['network'] === 'google-ads' ? { bidding: biddingOf(row) } : {}),
    negativeKeywords: campaignKeywords(row),
    specialAdCategories: Array.isArray(row['special_ad_categories']) ? (row['special_ad_categories'] as string[]) : [],
    delivery: deliveryOf(row),
    deliveryReason: typeof row['delivery_reason'] === 'string' ? row['delivery_reason'] : null,
    outside: row['outside'] === true,
    adSets: counts.adSets,
    ads: counts.ads,
    figures,
    conflict: conflictOf(row),
    notes: text(row['notes']),
    syncedAt: isoOrNull(row['synced_at']),
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

export function adSetOut(row: Row, account: Row | undefined, ads: number, figures: FiguresOut): z.input<typeof AdSet> {
  return {
    id: row.id,
    ...(account?.['network'] === 'google-ads' ? { cpcBidMicros: cpcBidOf(row) } : {}),
    adCampaignId: String(row['ad_campaign_id']),
    adAccountId: String(row['ad_account_id']),
    network: text(account?.['network']),
    currency: text(account?.['currency']),
    name: text(row['name']),
    audienceId: typeof row['audience_id'] === 'string' ? row['audience_id'] : null,
    pageRef: typeof row['page_ref'] === 'string' ? row['page_ref'] : null,
    startsAt: isoOrNull(row['starts_at']),
    endsAt: isoOrNull(row['ends_at']),
    targeting: targetingOf(row),
    budget: row['budget'] === null || row['budget'] === undefined ? null : budgetOf(row),
    instagramRef: typeof row['instagram_ref'] === 'string' ? row['instagram_ref'] : null,
    conversionLocation: typeof row['conversion_location'] === 'string' ? row['conversion_location'] : null,
    placements: Array.isArray(row['placements']) ? (row['placements'] as string[]) : null,
    delivery: deliveryOf(row),
    deliveryReason: typeof row['delivery_reason'] === 'string' ? row['delivery_reason'] : null,
    outside: row['outside'] === true,
    ads: ads,
    figures,
    conflict: conflictOf(row),
    syncedAt: isoOrNull(row['synced_at']),
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

export async function adCampaignHere(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, id: string, lock = false): Promise<{ row: Row; account: Row }> {
  const row = await loadRow(db, place, AD_CAMPAIGN, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  return { row, account: await adAccountHere(context, db, place, networks, String(row['ad_account_id']), lock) };
}

export async function adSetHere(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, id: string, lock = false): Promise<{ row: Row; campaign: Row; account: Row }> {
  const row = await loadRow(db, place, AD_SET, id, lock);
  if (!row || row['deleted_at'] !== null) throw notFound();
  const { row: campaign, account } = await adCampaignHere(context, db, place, networks, String(row['ad_campaign_id']), lock);
  return { row, campaign, account };
}

export async function levelsOfAd(db: ClientBase, place: Place, ad: Row | undefined, lock = false): Promise<{ set: Row; campaign: Row } | null> {
  const setId = ad?.['ad_set_id'];
  if (typeof setId !== 'string') return null;
  const set = await loadRow(db, place, AD_SET, setId, lock);
  const campaign = set ? await loadRow(db, place, AD_CAMPAIGN, String(set['ad_campaign_id']), lock) : undefined;
  return set && campaign ? { set, campaign } : null;
}

export function effectiveContent(adCampaignRow: Row, levels: { set: Row; campaign: Row } | null): AdContent {
  const own = adContentOf(adCampaignRow);
  if (levels === null) return own;
  return {
    ...own,
    objective: text(levels.campaign['objective']),
    budget: levels.campaign['budget_at'] === 'ad-set' ? budgetOf(levels.set) : budgetOf(levels.campaign),
    audienceId: typeof levels.set['audience_id'] === 'string' ? levels.set['audience_id'] : null,
    pageRef: typeof levels.set['page_ref'] === 'string' ? levels.set['page_ref'] : null,
  };
}

export async function insertAdCampaign(context: ToolContext, db: ClientBase, place: Place, values: { adAccountId: string; name: string; objective: string; budget: { kind: 'daily' | 'lifetime'; amountMicros: number } | null; notes?: string; extra?: Record<string, unknown> }): Promise<Row> {
  const row = await insertRow(db, place, AD_CAMPAIGN, {
    id: uuidv7(),
    ad_account_id: values.adAccountId,
    name: values.name,
    objective: values.objective,
    budget: values.budget === null ? null : { kind: values.budget.kind, amountMicros: values.budget.amountMicros },
    notes: values.notes ?? '',
    created_by: principalOf(context),
    ...values.extra,
  });
  logChange(context, AD_CAMPAIGN, null, row);
  return row;
}

export async function insertAdSet(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  campaign: Row,
  values: { name: string; audienceId: string | null; pageRef: string | null; startsAt: string | null; endsAt: string | null; targeting: AdTargeting; extra?: Record<string, unknown> },
): Promise<Row> {
  const row = await insertRow(db, place, AD_SET, {
    id: uuidv7(),
    ad_campaign_id: campaign.id,
    ad_account_id: campaign['ad_account_id'],
    name: values.name,
    audience_id: values.audienceId,
    page_ref: values.pageRef,
    starts_at: values.startsAt,
    ends_at: values.endsAt,
    targeting: values.targeting,
    created_by: principalOf(context),
    ...values.extra,
  });
  logChange(context, AD_SET, null, row);
  return row;
}

export function plannedLevels(adCampaignRow: Row, ad: Row, ids?: { campaign: string; set: string }): { set: Row; campaign: Row } {
  const c = adContentOf(adCampaignRow);
  const delivery = ad['delivery'] === 'rejected' ? 'draft' : ad['delivery'];
  const name = text(adCampaignRow['name']) || 'Ad';
  const common = { version: 0, ad_account_id: ad['ad_account_id'], name, delivery, delivery_reason: null, external_ref: null, outside: adCampaignRow['outside'] === true, synced: null, changed_here: {}, conflict: null, deleted_at: null };
  const campaign: Row = { ...common, id: ids?.campaign ?? uuidv7(), objective: c.objective, budget: c.budget, notes: '' };
  const set: Row = { ...common, id: ids?.set ?? uuidv7(), ad_campaign_id: campaign.id, audience_id: c.audienceId, page_ref: c.pageRef, starts_at: isoOrNull(adCampaignRow['scheduled_at']), ends_at: isoOrNull(adCampaignRow['ends_at']), targeting: {} };
  return { campaign, set };
}

export async function ensureLevels(context: ToolContext, db: ClientBase, place: Place, ad: Row, planned: { set: Row; campaign: Row }): Promise<{ ad: Row; set: Row; campaign: Row }> {
  const now = (await loadRow(db, place, AD, ad.id, true)) ?? ad;
  const held = await levelsOfAd(db, place, now, true);
  if (held) return { ad: now, ...held };
  const p = planned;
  const extra = (row: Row) => ({ id: row.id, delivery: row['delivery'], outside: row['outside'] === true });
  const campaign = await insertAdCampaign(context, db, place, { adAccountId: String(now['ad_account_id']), name: text(p.campaign['name']), objective: text(p.campaign['objective']), budget: budgetOf(p.campaign), extra: extra(p.campaign) });
  const set = await insertAdSet(context, db, place, campaign, {
    name: text(p.set['name']),
    audienceId: typeof p.set['audience_id'] === 'string' ? p.set['audience_id'] : null,
    pageRef: typeof p.set['page_ref'] === 'string' ? p.set['page_ref'] : null,
    startsAt: isoOrNull(p.set['starts_at']),
    endsAt: isoOrNull(p.set['ends_at']),
    targeting: {},
    extra: extra(p.set),
  });
  const { row } = await changeRow(context, db, place, AD, now, { ad_set_id: set.id }, { observed: true });
  return { ad: row, set, campaign };
}

async function counts(db: ClientBase, place: Place, level: 'campaign' | 'ad-set', ids: readonly string[]): Promise<Map<string, { adSets: number; ads: number }>> {
  const out = new Map<string, { adSets: number; ads: number }>();
  if (ids.length === 0) return out;
  const sql =
    level === 'campaign'
      ? `SELECT s.ad_campaign_id::text AS id, count(DISTINCT s.id)::int AS sets, count(a.id)::int AS ads
           FROM ad_sets s LEFT JOIN ads a ON a.sub_account_id = s.sub_account_id AND a.account_id = s.account_id AND a.ad_set_id = s.id
             AND EXISTS (SELECT 1 FROM campaigns c WHERE c.sub_account_id = a.sub_account_id AND c.account_id = a.account_id AND c.id = a.id AND c.deleted_at IS NULL)
          WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.ad_campaign_id = ANY ($3::uuid[]) AND s.deleted_at IS NULL GROUP BY 1`
      : `SELECT a.ad_set_id::text AS id, 0 AS sets, count(*)::int AS ads
           FROM ads a JOIN campaigns c ON c.sub_account_id = a.sub_account_id AND c.account_id = a.account_id AND c.id = a.id AND c.deleted_at IS NULL
          WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_set_id = ANY ($3::uuid[]) GROUP BY 1`;
  const found = await rows<{ id: string; sets: number; ads: number }>(db, sql, [place.subAccountId, place.accountId, [...ids]]);
  for (const id of ids) {
    const f = found.find((x) => x.id === id);
    out.set(id, { adSets: f?.sets ?? 0, ads: f?.ads ?? 0 });
  }
  return out;
}

export interface LevelAsk {
  bidding?: Bidding;
  cpcBidMicros?: number | null;
  name?: string;
  budget?: { kind: 'daily' | 'lifetime'; amountMicros: number };
  endsAt?: string | null;
}

type LevelChange = Omit<LevelAsk, 'budget'> & { budget?: AdBudget };

export interface LevelPlan {
  kind: ObjectKind;
  level: 'campaign' | 'ad-set';
  row: Row;
  ask: LevelAsk;
  local: Record<string, unknown>;
  change: LevelChange;
  keptBidding?: NetworkBidding;
  values: Record<string, unknown>;
  conflicts: { field: string; network: unknown; here: unknown; at: string }[];
}

const COLUMN = { bidding: 'bidding', cpcBidMicros: 'cpc_bid_micros', name: 'name', budget: 'budget', endsAt: 'ends_at' } as const;

const FIXED_THERE: Readonly<Record<string, string>> = {
  objective: 'objective',
  budget_at: 'budgetAt',
  share_budget: 'shareBudget',
  special_ad_categories: 'specialAdCategories',
  negative_keywords: 'negativeKeywords',
  audience_id: 'audienceId',
  page_ref: 'pageRef',
  starts_at: 'startsAt',
  targeting: 'targeting',
  instagram_ref: 'instagramRef',
  conversion_location: 'conversionLocation',
  placements: 'placements',
};

export function planLevel(kind: ObjectKind, level: 'campaign' | 'ad-set', row: Row, ask: LevelAsk, local: Record<string, unknown> = {}): LevelPlan {
  const values: Record<string, unknown> = { ...local };
  for (const field of Object.keys(ask) as (keyof LevelAsk)[]) {
    const v = ask[field];
    if (v !== undefined) values[COLUMN[field]] = field === 'cpcBidMicros' && typeof v === 'number' ? String(v) : v;
  }
  return { kind, level, row, ask, local, change: {}, values, conflicts: [] };
}

export function decideLevel(plan: LevelPlan, net: NetworkCampaign | NetworkAdSet | null, currency: string, at: string): void {
  const synced = (plan.row['synced'] ?? {}) as { name?: string; budget?: { kind?: string; amountMicros?: number }; endsAt?: string | null; updatedAt?: string | null };
  const changedThere = net !== null && net.updatedAt !== synced.updatedAt;
  const { ask } = plan;
  if (ask.bidding !== undefined) {
    const there = net && 'bidding' in net ? net.bidding : undefined;
    if (there && !sameStored(there, ask.bidding) && !sameStored(there, biddingOf(plan.row))) {
      plan.conflicts.push({ field: 'bidding', network: there, here: ask.bidding, at });
      plan.values['bidding'] = there;
    } else if (!sameStored(there, ask.bidding)) plan.change.bidding = ask.bidding;
  }
  if (ask.cpcBidMicros !== undefined) {
    const there = net && 'cpcBidMicros' in net ? net.cpcBidMicros : undefined;
    if (there !== undefined && there !== ask.cpcBidMicros && there !== cpcBidOf(plan.row)) {
      plan.conflicts.push({ field: 'cpcBidMicros', network: there, here: ask.cpcBidMicros, at });
      plan.values['cpc_bid_micros'] = there === null ? null : String(there);
    } else if (there !== ask.cpcBidMicros) plan.change.cpcBidMicros = ask.cpcBidMicros;
  }
  if (ask.name !== undefined && ask.name !== text(plan.row['name'])) {
    if (changedThere && net.name !== synced.name) {
      plan.conflicts.push({ field: 'name', network: net.name, here: ask.name, at });
      plan.values['name'] = net.name;
    } else plan.change.name = ask.name;
  }
  if (ask.budget !== undefined && !sameStored(ask.budget, budgetOf(plan.row))) {
    const there = net !== null && 'budget' in net && net.budget !== null && net.budget !== undefined ? { kind: net.budget.kind, amountMicros: net.budget.amountMicros } : null;
    if (changedThere && there !== null && !sameStored(there, { kind: synced.budget?.kind, amountMicros: synced.budget?.amountMicros })) {
      plan.conflicts.push({ field: 'budget', network: there, here: ask.budget, at });
      plan.values['budget'] = there;
    } else plan.change.budget = { ...ask.budget, currency };
  }
  if (ask.endsAt !== undefined && !sameStored(ask.endsAt, isoOrNull(plan.row['ends_at']))) {
    const there = net !== null && 'endsAt' in net ? net.endsAt : undefined;
    if (changedThere && there !== undefined && !sameStored(there, synced.endsAt ?? null)) {
      plan.conflicts.push({ field: 'endsAt', network: there, here: ask.endsAt, at });
      plan.values['ends_at'] = there;
    } else plan.change.endsAt = ask.endsAt;
  }
}

export function netOf(plan: LevelPlan, read: { campaigns: readonly NetworkCampaign[]; adSets: readonly NetworkAdSet[] }): NetworkCampaign | NetworkAdSet | null {
  const ref = plan.row['external_ref'];
  return (plan.level === 'campaign' ? read.campaigns.find((c) => c.ref === ref) : read.adSets.find((s) => s.ref === ref)) ?? null;
}

/** @outside */
export async function sendLevel(network: AdNetwork, token: string, accountRef: string, plan: LevelPlan): Promise<Refusal | null> {
  if (Object.keys(plan.change).length === 0) return null;
  const answer = await network.update(token, accountRef, String(plan.row['external_ref']), plan.change, plan.level);
  if (!answer.ok) return answer;
  if (answer.kept?.bidding !== undefined) {
    plan.keptBidding = answer.kept.bidding;
    plan.values['bidding'] = answer.kept.bidding;
  }
  if (answer.kept?.endsAt !== undefined && plan.change.endsAt !== undefined) {
    plan.change.endsAt = answer.kept.endsAt;
    plan.values['ends_at'] = answer.kept.endsAt;
  }
  return null;
}

export async function recordLevel(context: ToolContext, db: ClientBase, place: Place, plan: LevelPlan, at: string): Promise<Row> {
  const now = (await loadRow(db, place, plan.kind, plan.row.id, true)) ?? plan.row;
  const { row } = await changeRow(context, db, place, plan.kind, now, plan.values);
  const sent = Object.keys(plan.change);
  if (sent.length > 0 || plan.conflicts.length > 0) {
    const here = { ...((now['changed_here'] ?? {}) as Record<string, unknown>) };
    const taken: Record<string, unknown> = { ...plan.change, ...(plan.keptBidding ? { bidding: plan.keptBidding } : {}) };
    for (const field of sent) here[field] = { value: taken[field], at };
    await db.query(
      `UPDATE ${plan.kind.table} SET changed_here = $4::jsonb, conflict = coalesce($5::jsonb, conflict), synced = coalesce(synced, '{}'::jsonb) || $6::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
      [place.subAccountId, place.accountId, row.id, JSON.stringify(here), plan.conflicts.length > 0 ? JSON.stringify(plan.conflicts) : null, JSON.stringify(taken)],
    );
  }
  if (plan.level === 'ad-set') await scheduleOntoAds(context, db, place, row);
  return row;
}

export async function scheduleOntoAds(context: ToolContext, db: ClientBase, place: Place, set: Row, observed = false): Promise<void> {
  const ads = await rows<Row>(
    db,
    `SELECT c.* FROM campaigns c JOIN ads a ON a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.id = c.id
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_set_id = $3 AND c.deleted_at IS NULL FOR UPDATE OF c`,
    [place.subAccountId, place.accountId, set.id],
  );
  for (const c of ads) await changeRow(context, db, place, CAMPAIGN, c, { scheduled_at: set['starts_at'] ?? c['scheduled_at'], ends_at: set['ends_at'] }, observed ? { observed: true } : {});
}

export function askPersonToSpend(context: ToolContext, words: string): void {
  if (context.approved !== true && notByAPerson(context)) throw new NeedsPerson('money-above-cap', words);
}

export async function changeLevels(context: ToolContext, place: Place, networks: AdNetworks, account: Row, plans: readonly LevelPlan[]): Promise<Row[]> {
  const there = plans.filter((p) => atNetworkRow(p.row) && Object.entries(p.values).some(([column, value]) => !sameStored(p.row[column], value)));
  for (const p of there) {
    for (const fixed of Object.keys(p.local)) {
      if (FIXED_THERE[fixed] !== undefined && !sameStored(p.local[fixed], p.row[fixed])) throw invalid(FIXED_THERE[fixed], 'This is fixed once it is at the network; duplicate it and change the copy.');
    }
    askBeforeSending(context, p.kind, p.row, p.values);
  }
  const at = new Date(context.now()).toISOString();
  if (there.length > 0) {
    const db = dbOf(context);
    const { network, token, ref } = await connection(context, db, networks, account, 'write');
    const currency = String(account['currency']);
    const refusal = await context.outside(async (): Promise<Refusal | null> => {
      const read = await network.ads(token, ref);
      if (!read.ok) return read;
      for (const p of there) decideLevel(p, netOf(p, read), currency, at);
      for (const p of there) {
        const refused = await sendLevel(network, token, ref, p);
        if (refused) return refused;
      }
      return null;
    }, { again: 'checks-first' });
    if (refusal !== null) refusedBy(context, place, networks, account, refusal, 'id');
    await readWholeNext(dbOf(context), place, account.id);
  }
  const db = dbOf(context);
  const out: Row[] = [];
  for (const p of plans) out.push(await recordLevel(context, db, place, p, at));
  return out;
}

export async function setLevelStatus(context: ToolContext, place: Place, networks: AdNetworks, kind: ObjectKind, level: AdLevel, row: Row, account: Row, want: 'active' | 'paused'): Promise<Row> {
  const { network, token, ref } = await connection(context, dbOf(context), networks, account, 'write');
  const externalRef = String(row['external_ref']);
  const answer = await context.outside(() => network.setStatus(token, ref, externalRef, want, level), { again: 'checks-first' });
  const db = dbOf(context);
  if (!answer.ok) refusedBy(context, place, networks, account, answer, 'id');
  await readWholeNext(db, place, account.id);
  const now = (await loadRow(db, place, kind, row.id, true)) ?? row;
  if (now['delivery'] === want) return now;
  const { row: after } = await changeRow(context, db, place, kind, now, { delivery: want, delivery_reason: null });
  return after;
}

export function levelUndo(kind: ObjectKind, level: 'campaign' | 'ad-set', networks: AdNetworks): RecordUndoTarget {
  return undoTarget(kind, {
    mayUndo: async (context, place, id) => {
      const row = await loadRow(dbOf(context), place, kind, id);
      const account = row ? await loadRow(dbOf(context), place, AD_ACCOUNT, String(row['ad_account_id'])) : undefined;
      if (account) holdAdAgents(context, networks, account);
    },
    check: async (db, place, id, state) => {
      const row = await loadRow(db, place, kind, id);
      if (row && atNetworkRow(row) && (state === null || typeof state !== 'object')) throw invalid('id', 'It is at its network: pause it there instead of undoing its creation.');
    },
    provider: async (db, place, id, state) => {
      const now = await loadRow(db, place, kind, id);
      const was = state as Record<string, unknown> | null;
      if (!now || was === null || !atNetworkRow(now)) return null;
      const account = await loadRow(db, place, AD_ACCOUNT, String(now['ad_account_id']));
      if (!account) return null;
      const change: LevelChange = {};
      if (level === 'campaign' && 'bidding' in was && account['network'] === 'google-ads' && !sameStored(biddingOf(was), biddingOf(now))) {
        const earlier = biddingOf(was);
        if (earlier.strategy === 'external' || biddingOf(now).strategy === 'external') throw invalid('bidding', 'This bidding strategy is managed in Google Ads.');
        change.bidding = earlier;
      }
      if (level === 'ad-set' && 'cpc_bid_micros' in was && cpcBidOf(was) !== cpcBidOf(now)) change.cpcBidMicros = cpcBidOf(was);
      if (was['name'] !== undefined && !sameStored(was['name'], now['name'])) change.name = text(was['name']);
      if (was['budget'] !== undefined && was['budget'] !== null && !sameStored(was['budget'], now['budget'])) change.budget = { ...budgetOf({ id, version: 1, budget: was['budget'] }), currency: String(account['currency']) };
      if (level === 'ad-set' && was['ends_at'] !== undefined && !sameStored(was['ends_at'], now['ends_at'])) change.endsAt = isoOrNull(was['ends_at']);
      const back = was['delivery'];
      const status = (back === 'active' || back === 'paused') && back !== now['delivery'] ? back : null;
      if (Object.keys(change).length === 0 && status === null) return null;
      const { network, token, ref } = await connection(null, db, networks, account);
      const externalRef = String(now['external_ref']);
      return () => sendLevelBack(network, token, ref, externalRef, level, change, status);
    },
  });
}

/** @outside */
async function sendLevelBack(network: AdNetwork, token: string, ref: string, externalRef: string, level: 'campaign' | 'ad-set', change: LevelChange, status: 'active' | 'paused' | null): Promise<void> {
  if (Object.keys(change).length > 0) {
    const answer = await network.update(token, ref, externalRef, change, level);
    if (!answer.ok) throw invalid('id', `${network.label} refused to take the earlier version back: ${answer.reason}`);
  }
  if (status !== null) {
    const answer = await network.setStatus(token, ref, externalRef, status, level);
    if (!answer.ok) throw invalid('id', `${network.label} refused to ${status === 'active' ? 'resume' : 'pause'} it again: ${answer.reason}`);
  }
}

function checkTargeting(network: AdNetwork | undefined, targeting: AdTargeting): void {
  const takes = new Set(network?.rules.targeting ?? []);
  const parts: [keyof AdTargeting, TargetingPart][] = [
    ['countries', 'countries'],
    ['ageMin', 'age'],
    ['ageMax', 'age'],
    ['keywords', 'keywords'],
    ['places', 'places'],
    ['genders', 'genders'],
    ['languages', 'languages'],
    ['interests', 'interests'],
  ];
  for (const [field, part] of parts) {
    if (targeting[field] !== undefined && !takes.has(part)) throw invalid(`targeting.${field}`, `${network?.label ?? 'This network'} takes no ${part} here.`);
  }
  if (targeting.ageMin !== undefined && targeting.ageMax !== undefined && targeting.ageMin > targeting.ageMax) throw invalid('targeting.ageMax', 'The oldest age is below the youngest.');
}

export async function audienceOfAccount(db: ClientBase, place: Place, audienceId: string, adAccountId: string): Promise<void> {
  const found = await one<{ id: string }>(db, 'SELECT id FROM ad_audiences WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND ad_account_id = $4 AND deleted_at IS NULL', [place.subAccountId, place.accountId, audienceId, adAccountId]);
  if (!found) throw new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: 'audienceId', message: 'Not found.' }] });
}

const cleanTargeting = (t: z.infer<typeof Targeting> | undefined): TargetingOut => {
  const out: TargetingOut = {};
  const once = <T extends { ref: string }>(list: readonly T[]) => [...new Map(list.map((r) => [r.ref, r])).values()];
  if (t?.countries !== undefined) out.countries = [...new Set(t.countries)];
  if (t?.keywords !== undefined) out.keywords = keywordCriteria(t.keywords).map(storedKeyword);
  if (t?.ageMin !== undefined) out.ageMin = t.ageMin;
  if (t?.ageMax !== undefined) out.ageMax = t.ageMax;
  if (t?.genders !== undefined) out.genders = [...new Set(t.genders)];
  if (t?.places !== undefined) out.places = once(t.places).map((p) => ({ ref: p.ref, name: p.name, ...(p.kind === undefined ? {} : { kind: p.kind }), ...(p.exclude === true ? { exclude: true } : {}) }));
  if (t?.languages !== undefined) out.languages = once(t.languages).map((l) => ({ ref: l.ref, name: l.name }));
  if (t?.interests !== undefined) out.interests = once(t.interests).map((l) => ({ ref: l.ref, name: l.name }));
  return out;
};

const copyName = (name: string, given: string | undefined) => given ?? `${name} (copy)`.slice(0, 200);

export async function copyAd(context: ToolContext, db: ClientBase, place: Place, from: Row, set: Row, name: string): Promise<{ campaign: Row; ad: Row }> {
  const id = uuidv7();
  const c = adContentOf(from);
  const campaign = await insertRow(db, place, CAMPAIGN, {
    id,
    type: 'ad',
    name,
    status: 'draft',
    scheduled_at: set['starts_at'] ?? from['scheduled_at'],
    ends_at: set['ends_at'],
    content: { adAccountId: String(set['ad_account_id']), creatives: c.creatives, leadForm: c.leadForm },
    tags: Array.isArray(from['tags']) ? from['tags'] : [],
    notes: text(from['notes']),
    created_by: principalOf(context),
  });
  logChange(context, CAMPAIGN, null, campaign);
  const ad = await insertRow(db, place, AD, { id, ad_account_id: set['ad_account_id'], ad_set_id: set.id, delivery: 'draft' });
  logChange(context, AD, null, ad);
  return { campaign, ad };
}

async function copySet(context: ToolContext, db: ClientBase, place: Place, from: Row, into: Row, name: string): Promise<Row> {
  const set = await insertAdSet(context, db, place, into, {
    name,
    audienceId: typeof from['audience_id'] === 'string' ? from['audience_id'] : null,
    pageRef: typeof from['page_ref'] === 'string' ? from['page_ref'] : null,
    startsAt: isoOrNull(from['starts_at']),
    endsAt: isoOrNull(from['ends_at']),
    targeting: targetingOf(from),
    extra: {
      budget: into['budget_at'] === 'ad-set' ? (from['budget'] ?? null) : null,
      cpc_bid_micros: from['cpc_bid_micros'] ?? null,
      instagram_ref: from['instagram_ref'] ?? null,
      conversion_location: from['conversion_location'] ?? null,
      placements: Array.isArray(from['placements']) ? from['placements'] : null,
    },
  });
  const ads = await rows<Row>(
    db,
    `SELECT c.* FROM campaigns c JOIN ads a ON a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.id = c.id
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_set_id = $3 AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`,
    [place.subAccountId, place.accountId, from.id],
  );
  for (const ad of ads) await copyAd(context, db, place, ad, set, text(ad['name']));
  return set;
}

const SetFields = {
  cpcBidMicros: BidMicros.nullable().optional().describe('The Ad set default bid for manual CPC, in micros of the Google Ads account currency.'),
  budget: Budget.nullable().optional().describe('Its own budget, when its Ad campaign keeps the budget on its Ad sets (budgetAt ad-set).'),
  instagramRef: z.string().min(1).max(200).nullable().optional().describe('The Instagram account it runs as beside its page, where the network has one.'),
  conversionLocation: z.string().min(1).max(60).nullable().optional().describe("Where its results happen, by the network's names (rules.conversionLocations): website, instant-form..."),
  placements: z.array(z.string().min(1).max(60)).max(30).nullable().optional().describe("Placements picked by hand (rules.placementChoices); null for the network's automatic ones (recommended)."),
};

function checkSetSettings(
  network: AdNetwork | undefined,
  campaign: Row,
  input: { budget?: { kind: 'daily' | 'lifetime'; amountMicros: number } | null | undefined; instagramRef?: string | null | undefined; conversionLocation?: string | null | undefined; placements?: readonly string[] | null | undefined },
  creating: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const holds = campaign['budget_at'] === 'ad-set';
  const label = network?.label ?? 'The network';
  if (input.budget !== undefined && input.budget !== null) {
    if (!holds) throw invalid('budget', 'Its Ad campaign holds the budget: change it with ad-campaigns.update, or keep the budget on its Ad sets there (budgetAt ad-set).');
    if (network && input.budget.kind === 'daily' && input.budget.amountMicros < network.rules.minDailyBudgetMicros) throw invalid('budget.amountMicros', `The daily budget is below ${label}'s least of ${network.rules.minDailyBudgetMicros / 1_000_000}.`);
    out['budget'] = { kind: input.budget.kind, amountMicros: input.budget.amountMicros };
  } else if (holds && creating) throw invalid('budget', 'Its Ad campaign keeps the budget on its Ad sets: give this one its budget.');
  if (input.instagramRef !== undefined) {
    if (input.instagramRef !== null && network?.rules.instagram !== true) throw invalid('instagramRef', `${label} runs no Instagram account.`);
    out['instagram_ref'] = input.instagramRef;
  }
  if (input.conversionLocation !== undefined) {
    const takes = network?.rules.conversionLocations ?? [];
    if (input.conversionLocation !== null && !takes.includes(input.conversionLocation)) throw invalid('conversionLocation', takes.length === 0 ? `${label} asks for no conversion location.` : `${label} takes ${takes.join(', ')}.`);
    out['conversion_location'] = input.conversionLocation;
  }
  if (input.placements !== undefined) {
    const takes = network?.rules.placementChoices ?? [];
    const placements = input.placements === null ? null : [...new Set(input.placements)];
    const unknown = placements === null ? -1 : placements.findIndex((p) => !takes.includes(p));
    if (unknown !== -1) throw invalid(`placements.${unknown}`, takes.length === 0 ? `${label} picks placements itself.` : `${label} takes the placements ${takes.join(', ')}.`);
    if (placements !== null && placements.length === 0) throw invalid('placements', 'Pick at least one placement, or none for the automatic ones (null).');
    out['placements'] = placements;
  }
  return out;
}

export function levelTools(networks: AdNetworks): AnyTool[] {
  const campaignOut = async (db: ClientBase, place: Place, row: Row, account: Row | undefined, period: { from?: string | undefined; to?: string | undefined } = {}) =>
    adCampaignOut(row, account, (await counts(db, place, 'campaign', [row.id])).get(row.id) ?? { adSets: 0, ads: 0 }, (await figuresBy(db, place, 'campaign', [row.id], period)).get(row.id) ?? figuresOf(undefined));
  const setOut = async (db: ClientBase, place: Place, row: Row, account: Row | undefined, period: { from?: string | undefined; to?: string | undefined } = {}) =>
    adSetOut(row, account, (await counts(db, place, 'ad-set', [row.id])).get(row.id)?.ads ?? 0, (await figuresBy(db, place, 'ad-set', [row.id], period)).get(row.id) ?? figuresOf(undefined));

  const checkCampaign = (network: AdNetwork | undefined, at: { objective?: string; budgetAt?: 'campaign' | 'ad-set'; budget?: { kind: 'daily' | 'lifetime'; amountMicros: number } | null; specialAdCategories?: readonly string[] }) => {
    if (!network) return;
    const { rules, label } = network;
    if (at.objective !== undefined && !rules.objectives.includes(at.objective)) throw invalid('objective', `${label} takes the objectives ${rules.objectives.join(', ')}.`);
    if (at.budgetAt !== undefined && !(rules.budgetLevels ?? ['campaign']).includes(at.budgetAt)) throw invalid('budgetAt', `${label} keeps the budget on the Ad campaign only.`);
    if (at.budget && at.budget.kind === 'daily' && at.budget.amountMicros < rules.minDailyBudgetMicros) throw invalid('budget.amountMicros', `The daily budget is below ${label}'s least of ${rules.minDailyBudgetMicros / 1_000_000}.`);
    const unknown = (at.specialAdCategories ?? []).findIndex((c) => !(rules.specialAdCategories ?? []).includes(c));
    if (unknown !== -1) throw invalid(`specialAdCategories.${unknown}`, (rules.specialAdCategories ?? []).length === 0 ? `${label} takes no special ad categories.` : `${label} takes the categories ${(rules.specialAdCategories ?? []).join(', ')}.`);
  };

  function exclusions(network: AdNetwork | undefined, keywords: readonly SearchKeyword[]) {
    if (keywords.length > 0 && !network?.rules.targeting?.includes('keywords')) throw invalid('negativeKeywords', 'This network takes no campaign keyword exclusions.');
    return keywordCriteria(keywords).map(({ text, matchType }) => ({ text, matchType }));
  }

  const createCampaign = recordTool({
    name: 'ad-campaigns.create',
    title: 'Draft an Ad campaign',
    description:
      "Drafts an Ad campaign on an ad account: its goal (the network's objective, such as traffic, leads or sales), its special ad categories (housing, employment, credit... where they apply), and its budget (daily or lifetime, in micros of the account's currency), held by the Ad campaign or (budgetAt ad-set, where the network allows it) by each Ad set, which may share up to a fifth between them (shareBudget). Add Ad sets with ad-sets.create and ads with ads.create; nothing reaches the network until an ad in it is published (ads.publish).",
    input: z.object({
      adAccountId: Id,
      name: z.string().trim().min(1).max(200),
      objective: z.string().min(1).max(60),
      budget: Budget.optional().describe('The Ad campaign\'s budget; leave it out when each Ad set holds one (budgetAt ad-set).'),
      budgetAt: z.enum(['campaign', 'ad-set']).optional().describe('Where the budget sits: campaign (the default; the network spreads it) or ad-set.'),
      shareBudget: z.boolean().optional().describe('With budgetAt ad-set: the Ad sets share up to a fifth of their budgets.'),
      bidding: Bidding.optional().describe('Google Ads bidding in account currency micros. Defaults to Maximize clicks.'),
      negativeKeywords: z.array(Keyword).max(200).optional().describe('Google search keywords excluded across all Ad sets in this Ad campaign.'),
      specialAdCategories: z.array(z.string().min(1).max(60)).max(10).optional().describe("Categories the network handles apart (ad-accounts.networks' rules.specialAdCategories), such as housing or employment."),
      notes: z.string().max(10_000).optional().describe('Internal, never published.'),
    }),
    output: AdCampaign,
    tables: ['ad_campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, name: 'Spring offer', objective: 'traffic', budget: { kind: 'daily', amountMicros: 20_000_000 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const network = networks.get(String(account['network']));
      const budgetAt = input.budgetAt ?? 'campaign';
      checkCampaign(network, { objective: input.objective, budgetAt, budget: input.budget ?? null, specialAdCategories: input.specialAdCategories ?? [] });
      if (budgetAt === 'campaign' && input.budget === undefined) throw invalid('budget', 'Give the Ad campaign its budget, or keep the budget on its Ad sets (budgetAt ad-set).');
      if (budgetAt === 'ad-set' && input.budget !== undefined) throw invalid('budget', 'With budgetAt ad-set each Ad set holds the budget: give it with ad-sets.create.');
      if (input.shareBudget === true && budgetAt !== 'ad-set') throw invalid('shareBudget', 'Sharing is between Ad sets, which hold the budget only with budgetAt ad-set.');
      const row = await insertAdCampaign(context, db, place, {
        adAccountId: account.id,
        name: input.name,
        objective: input.objective,
        budget: input.budget ?? null,
        ...(input.notes === undefined ? {} : { notes: input.notes }),
        extra: { bidding: account['network'] === 'google-ads' ? input.bidding ?? null : null, negative_keywords: exclusions(network, input.negativeKeywords ?? []), budget_at: budgetAt, share_budget: input.shareBudget === true, special_ad_categories: [...new Set(input.specialAdCategories ?? [])] },
      });
      return campaignOut(db, place, row, account);
    },
  });

  const updateCampaign = recordTool({
    name: 'ad-campaigns.update',
    title: 'Change an Ad campaign',
    description:
      "Changes an Ad campaign: before it is at its network, anything; once there, its name, Google bidding and budget, which go to the network at once (its goal is fixed there: duplicate it to change that). A setting the network changed since the last read keeps the network's value, and both show in conflict. An internal agent's budget change to one at its network waits for a person. Undo sends the earlier settings back.",
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).max(200).optional(),
      objective: z.string().min(1).max(60).optional(),
      budget: Budget.optional().describe("The Ad campaign's budget, while it holds one (budgetAt campaign)."),
      budgetAt: z.enum(['campaign', 'ad-set']).optional(),
      shareBudget: z.boolean().optional(),
      bidding: Bidding.optional().describe('Google Ads bidding in account currency micros. Defaults to Maximize clicks.'),
      negativeKeywords: z.array(Keyword).max(200).optional().describe('Google search keywords excluded across all Ad sets in this Ad campaign.'),
      specialAdCategories: z.array(z.string().min(1).max(60)).max(10).optional(),
      notes: z.string().max(10_000).optional(),
    }),
    output: AdCampaign,
    tables: ['ad_campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, budget: { kind: 'daily', amountMicros: 30_000_000 } }, { id: EXAMPLE_ID, name: 'Spring offer, week 2' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { row, account } = await adCampaignHere(context, dbOf(context), place, networks, input.id, true);
      const network = networks.get(String(account['network']));
      checkCampaign(network, { ...(input.objective === undefined ? {} : { objective: input.objective }), ...(input.budgetAt === undefined ? {} : { budgetAt: input.budgetAt }), ...(input.budget === undefined ? {} : { budget: input.budget }), ...(input.specialAdCategories === undefined ? {} : { specialAdCategories: input.specialAdCategories }) });
      const budgetAt = input.budgetAt ?? (row['budget_at'] === 'ad-set' ? 'ad-set' : 'campaign');
      if (input.budget !== undefined && budgetAt === 'ad-set') throw invalid('budget', 'Its Ad sets hold the budget: change it with ad-sets.update.');
      if (input.budgetAt === 'campaign' && row['budget_at'] === 'ad-set' && input.budget === undefined) throw invalid('budget', 'Keeping the budget on the Ad campaign needs its budget.');
      const before = budgetOf(row);
      if (input.budget !== undefined && atNetworkRow(row) && input.budget.amountMicros > before.amountMicros) {
        askPersonToSpend(context, `Raising the Ad campaign "${text(row['name'])}" from ${moneyText(before.amountMicros)} to ${moneyText(input.budget.amountMicros)} ${String(account['currency'])} a ${input.budget.kind === 'daily' ? 'day' : 'run'} needs a person's approval.`);
      }
      const local: Record<string, unknown> = {};
      if (input.negativeKeywords !== undefined) local['negative_keywords'] = exclusions(network, input.negativeKeywords);
      if (input.objective !== undefined) local['objective'] = input.objective;
      if (input.notes !== undefined) local['notes'] = input.notes;
      if (input.budgetAt !== undefined) local['budget_at'] = input.budgetAt;
      if (input.budgetAt === 'ad-set') local['budget'] = null;
      if (input.shareBudget !== undefined) local['share_budget'] = input.shareBudget;
      if (input.specialAdCategories !== undefined) local['special_ad_categories'] = [...new Set(input.specialAdCategories)];
      const ask: LevelAsk = {};
      if (input.name !== undefined) ask.name = input.name;
      if (input.budget !== undefined) ask.budget = input.budget;
      if (account['network'] === 'google-ads' && input.bidding !== undefined) {
        if (biddingOf(row).strategy === 'external') throw invalid('bidding', 'This bidding strategy is managed in Google Ads.');
        ask.bidding = input.bidding;
      }
      const plan = planLevel(AD_CAMPAIGN, 'campaign', row, ask, local);
      const [after] = await changeLevels(context, place, networks, account, [plan]);
      const db = dbOf(context);
      const out = await campaignOut(db, place, (await loadRow(db, place, AD_CAMPAIGN, row.id)) ?? after ?? row, account);
      return context.activity.recorded || plan.conflicts.length > 0 ? out : kept(context, out);
    },
  });

  const pauseCampaign = recordTool({
    name: 'ad-campaigns.pause',
    title: 'Pause or resume an Ad campaign',
    description: "Pauses an Ad campaign at its network (paused true, the default), which stops every Ad set and ad in it, or resumes it (paused false); logged, and undo sends the earlier state back. An internal agent's resume waits for a person.",
    input: z.object({ id: Id, paused: z.boolean().optional() }),
    output: AdCampaign,
    tables: ['ad_campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, paused: false }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { row, account } = await adCampaignHere(context, dbOf(context), place, networks, input.id, true);
      const want = input.paused === false ? 'active' : 'paused';
      if (row['delivery'] === want) return kept(context, await campaignOut(dbOf(context), place, row, account));
      if (!atNetworkRow(row)) throw invalid('id', `Only an Ad campaign at its network can be ${want === 'paused' ? 'paused' : 'resumed'}; this one is ${String(row['delivery'])}.`);
      if (want === 'active') askPersonToSpend(context, `Resuming the Ad campaign "${text(row['name'])}" spends its budget again; it needs a person's approval.`);
      const after = await setLevelStatus(context, place, networks, AD_CAMPAIGN, 'campaign', row, account, want);
      context.activity.event({ type: want === 'paused' ? 'marketing.ad-campaign.paused' : 'marketing.ad-campaign.resumed', schemaVersion: 1, data: { adCampaignId: row.id, adAccountId: account.id } });
      const out = await campaignOut(dbOf(context), place, after, account);
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const listCampaigns = recordTool({
    name: 'ad-campaigns.list',
    title: 'List Ad campaigns',
    description:
      "The Sub-account's Ad campaigns, made here or in the network's own ad manager, newest first, each with its goal, budget, state at the network, how many Ad sets and ads it holds, and its figures over the period (spend, impressions, clicks, CTR, CPC, leads, cost per lead, conversions). By ad account, network, delivery, where it was made (outside true: in the network's own ad manager) or words in its name. For an outside agent, those of networks closed to it are left out and named in closedNetworks.",
    input: z.object({
      adAccountId: Id.optional(),
      networks: z.array(z.string().min(1).max(63)).max(10).optional(),
      delivery: Delivery.optional(),
      outside: queryBoolean().optional(),
      q: z.string().trim().min(1).max(200).optional().describe('Words in its name.'),
      ...Period,
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ adCampaigns: z.array(AdCampaign), closedNetworks: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { delivery: 'active', from: '2027-03-01', to: '2027-03-31' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.adAccountId !== undefined) await adAccountHere(context, db, place, networks, input.adAccountId);
      const found = await rows<Row>(
        db,
        `SELECT c.* FROM ad_campaigns c JOIN ad_accounts a ON a.id = c.ad_account_id AND a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id
          WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.deleted_at IS NULL AND ($3::uuid IS NULL OR c.ad_account_id = $3) AND ($4::text IS NULL OR c.delivery = $4)
            AND ($6::text[] IS NULL OR a.network = ANY($6)) AND ($7::boolean IS NULL OR c.outside = $7) AND ($8::text IS NULL OR strpos(lower(c.name), lower($8)) > 0)
          ORDER BY c.created_at DESC, c.id DESC LIMIT $5`,
        [place.subAccountId, place.accountId, input.adAccountId ?? null, input.delivery ?? null, input.limit ?? 50, input.networks ?? null, input.outside ?? null, input.q ?? null],
      );
      const accounts = new Map((await rows<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId])).map((a) => [a.id, a]));
      const closed = new Set<string>();
      const shown = found.filter((r) => {
        const account = accounts.get(String(r['ad_account_id']));
        if (account && closedToCaller(context, networks, account)) {
          closed.add(networks.get(String(account['network']))?.label ?? String(account['network']));
          return false;
        }
        return account !== undefined;
      });
      const ids = shown.map((r) => r.id);
      const figures = await figuresBy(db, place, 'campaign', ids, input);
      const held = await counts(db, place, 'campaign', ids);
      return {
        adCampaigns: shown.map((r) => adCampaignOut(r, accounts.get(String(r['ad_account_id'])), held.get(r.id) ?? { adSets: 0, ads: 0 }, figures.get(r.id) ?? figuresOf(undefined))),
        closedNetworks: [...closed],
      };
    },
  });

  const getCampaign = recordTool({
    name: 'ad-campaigns.get',
    title: 'Read an Ad campaign',
    description: 'One Ad campaign: its goal, budget, state at the network, any setting changed on both sides since the last read, and its figures over the period, in all and day by day. Its Ad sets are in ad-sets.list with adCampaignId.',
    input: z.object({ id: Id, ...Period }),
    output: AdCampaign.extend({ days: z.array(DayFigures) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row, account } = await adCampaignHere(context, db, place, networks, input.id);
      return { ...(await campaignOut(db, place, row, account, input)), days: await daysOf(db, place, 'campaign', row.id, input) };
    },
  });

  const duplicateCampaign = recordTool({
    name: 'ad-campaigns.duplicate',
    title: 'Duplicate an Ad campaign',
    description: 'Copies an Ad campaign with its Ad sets and their ads, as drafts on the same ad account (named "<name> (copy)" unless name is given). Nothing reaches the network until an ad in the copy is published.',
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional() }),
    output: AdCampaign,
    tables: ['ad_campaigns', 'ad_sets', 'campaigns', 'ads'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row, account } = await adCampaignHere(context, db, place, networks, input.id);
      const bidding = biddingOf(row);
      const copy = await insertAdCampaign(context, db, place, {
        adAccountId: account.id,
        name: copyName(text(row['name']), input.name),
        objective: text(row['objective']),
        budget: row['budget'] === null || row['budget'] === undefined ? null : budgetOf(row),
        notes: text(row['notes']),
        extra: { bidding: bidding.strategy === 'external' ? null : row['bidding'], negative_keywords: campaignKeywords(row), budget_at: row['budget_at'] === 'ad-set' ? 'ad-set' : 'campaign', share_budget: row['share_budget'] === true, special_ad_categories: Array.isArray(row['special_ad_categories']) ? row['special_ad_categories'] : [] },
      });
      const sets = await rows<Row>(db, 'SELECT * FROM ad_sets WHERE sub_account_id = $1 AND account_id = $2 AND ad_campaign_id = $3 AND deleted_at IS NULL ORDER BY created_at, id', [place.subAccountId, place.accountId, row.id]);
      for (const set of sets) await copySet(context, db, place, set, copy, text(set['name']));
      return campaignOut(db, place, copy, account);
    },
  });

  const createSet = recordTool({
    name: 'ad-sets.create',
    title: 'Draft an Ad set',
    description:
      "Drafts an Ad set in an Ad campaign: who it reaches (a custom audience from ad-audiences.create, and targeting by the parts its network takes: countries, places to reach or leave out, ages, genders, languages, interests or keywords, found with ad-targeting.search), the page and Instagram account it runs as, where its results happen (conversionLocation), its placements (automatic unless picked), its budget when its Ad campaign keeps the budget on its Ad sets, and its schedule (start and end). Add ads to it with ads.create and adSetId.",
    input: z.object({
      adCampaignId: Id,
      name: z.string().trim().min(1).max(200),
      startsAt: Instant,
      endsAt: Instant.nullable().optional(),
      audienceId: Id.nullable().optional().describe('A custom audience (ad-audiences.create); broad targeting when absent.'),
      pageRef: z.string().min(1).max(500).nullable().optional().describe("The page it runs as; the ad account's default when absent."),
      targeting: Targeting.optional(),
      ...SetFields,
    }),
    output: AdSet,
    tables: ['ad_sets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ adCampaignId: EXAMPLE_ID, name: 'New York, 25 to 54', startsAt: '2027-03-01T09:00:00.000Z', endsAt: '2027-03-08T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row: campaign, account } = await adCampaignHere(context, db, place, networks, input.adCampaignId);
      if (input.audienceId !== undefined && input.audienceId !== null) await audienceOfAccount(db, place, input.audienceId, account.id);
      const network = networks.get(String(account['network']));
      const targeting = cleanTargeting(input.targeting);
      checkTargeting(network, targeting);
      const settings = checkSetSettings(network, campaign, input, true);
      if (account['network'] === 'google-ads' && input.cpcBidMicros != null) settings['cpc_bid_micros'] = String(input.cpcBidMicros);
      if (input.endsAt !== undefined && input.endsAt !== null && Date.parse(input.endsAt) <= Date.parse(input.startsAt)) throw invalid('endsAt', 'It ends before it starts.');
      const row = await insertAdSet(context, db, place, campaign, { name: input.name, audienceId: input.audienceId ?? null, pageRef: input.pageRef ?? null, startsAt: input.startsAt, endsAt: input.endsAt ?? null, targeting, extra: settings });
      return setOut(db, place, row, account);
    },
  });

  const updateSet = recordTool({
    name: 'ad-sets.update',
    title: 'Change an Ad set',
    description:
      "Changes an Ad set: before it is at its network, anything; once there, its name, end and (when it holds one) budget, which go to the network at once (its audience, page, Instagram account, start, targeting, conversion location and placements are fixed there: duplicate it to change them). An internal agent's budget rise waits for a person. A setting the network changed since the last read keeps the network's value, and both show in conflict. An internal agent's change to one at its network waits for a person. Its ads' calendar days follow its schedule. Undo sends the earlier settings back.",
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).max(200).optional(),
      startsAt: Instant.optional(),
      endsAt: Instant.nullable().optional(),
      audienceId: Id.nullable().optional(),
      pageRef: z.string().min(1).max(500).nullable().optional(),
      targeting: Targeting.optional(),
      ...SetFields,
    }),
    output: AdSet,
    tables: ['ad_sets', 'campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, endsAt: '2027-03-15T09:00:00.000Z' }, { id: EXAMPLE_ID, name: 'New York, all ages' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      const { row, campaign, account } = await adSetHere(context, db, place, networks, input.id, true);
      if (input.audienceId !== undefined && input.audienceId !== null) await audienceOfAccount(db, place, input.audienceId, account.id);
      const settings = checkSetSettings(networks.get(String(account['network'])), campaign, input, false);
      const { budget, ...local } = settings as { budget?: { kind: 'daily' | 'lifetime'; amountMicros: number } } & Record<string, unknown>;
      if (budget !== undefined && atNetworkRow(row) && budget.amountMicros > budgetOf(row).amountMicros) {
        askPersonToSpend(context, `Raising the Ad set "${text(row['name'])}" from ${moneyText(budgetOf(row).amountMicros)} to ${moneyText(budget.amountMicros)} ${String(account['currency'])} a ${budget.kind === 'daily' ? 'day' : 'run'} needs a person's approval.`);
      }
      if (input.startsAt !== undefined) local['starts_at'] = input.startsAt;
      if (input.audienceId !== undefined) local['audience_id'] = input.audienceId;
      if (input.pageRef !== undefined) local['page_ref'] = input.pageRef;
      if (input.targeting !== undefined) {
        const targeting = cleanTargeting(input.targeting);
        checkTargeting(networks.get(String(account['network'])), targeting);
        local['targeting'] = targeting;
      }
      const starts = input.startsAt ?? isoOrNull(row['starts_at']);
      const ends = input.endsAt === undefined ? isoOrNull(row['ends_at']) : input.endsAt;
      if (starts !== null && ends !== null && Date.parse(ends) <= Date.parse(starts)) throw invalid('endsAt', 'It ends before it starts.');
      const ask: LevelAsk = {};
      if (input.name !== undefined) ask.name = input.name;
      if (input.endsAt !== undefined) ask.endsAt = input.endsAt;
      if (budget !== undefined) ask.budget = budget;
      if (account['network'] === 'google-ads' && input.cpcBidMicros !== undefined) ask.cpcBidMicros = input.cpcBidMicros;
      const plan = planLevel(AD_SET, 'ad-set', row, ask, local);
      const [after] = await changeLevels(context, place, networks, account, [plan]);
      const now = dbOf(context);
      const out = await setOut(now, place, (await loadRow(now, place, AD_SET, row.id)) ?? after ?? row, account);
      return context.activity.recorded || plan.conflicts.length > 0 ? out : kept(context, out);
    },
  });

  const pauseSet = recordTool({
    name: 'ad-sets.pause',
    title: 'Pause or resume an Ad set',
    description: "Pauses an Ad set at its network (paused true, the default), which stops its ads, or resumes it (paused false); logged, and undo sends the earlier state back. An internal agent's resume waits for a person.",
    input: z.object({ id: Id, paused: z.boolean().optional() }),
    output: AdSet,
    tables: ['ad_sets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, paused: false }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { row, account } = await adSetHere(context, dbOf(context), place, networks, input.id, true);
      const want = input.paused === false ? 'active' : 'paused';
      if (row['delivery'] === want) return kept(context, await setOut(dbOf(context), place, row, account));
      if (!atNetworkRow(row)) throw invalid('id', `Only an Ad set at its network can be ${want === 'paused' ? 'paused' : 'resumed'}; this one is ${String(row['delivery'])}.`);
      if (want === 'active') askPersonToSpend(context, `Resuming the Ad set "${text(row['name'])}" spends its Ad campaign's budget again; it needs a person's approval.`);
      const after = await setLevelStatus(context, place, networks, AD_SET, 'ad-set', row, account, want);
      context.activity.event({ type: want === 'paused' ? 'marketing.ad-set.paused' : 'marketing.ad-set.resumed', schemaVersion: 1, data: { adSetId: row.id, adAccountId: account.id } });
      const out = await setOut(dbOf(context), place, after, account);
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const listSets = recordTool({
    name: 'ad-sets.list',
    title: 'List Ad sets',
    description:
      "The Sub-account's Ad sets, of one Ad campaign or ad account or all, newest first, each with its audience, schedule, state at the network, how many ads it holds and its figures over the period (spend, impressions, clicks, CTR, CPC, leads, cost per lead, conversions). For an outside agent, those of networks closed to it are left out and named in closedNetworks.",
    input: z.object({ adCampaignId: Id.optional(), adAccountId: Id.optional(), delivery: Delivery.optional(), ...Period, limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ adSets: z.array(AdSet), closedNetworks: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { adCampaignId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.adCampaignId !== undefined) await adCampaignHere(context, db, place, networks, input.adCampaignId);
      if (input.adAccountId !== undefined) await adAccountHere(context, db, place, networks, input.adAccountId);
      const found = await rows<Row>(
        db,
        `SELECT * FROM ad_sets WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR ad_campaign_id = $3) AND ($4::uuid IS NULL OR ad_account_id = $4) AND ($5::text IS NULL OR delivery = $5) ORDER BY created_at DESC, id DESC LIMIT $6`,
        [place.subAccountId, place.accountId, input.adCampaignId ?? null, input.adAccountId ?? null, input.delivery ?? null, input.limit ?? 50],
      );
      const accounts = new Map((await rows<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId])).map((a) => [a.id, a]));
      const closed = new Set<string>();
      const shown = found.filter((r) => {
        const account = accounts.get(String(r['ad_account_id']));
        if (account && closedToCaller(context, networks, account)) {
          closed.add(networks.get(String(account['network']))?.label ?? String(account['network']));
          return false;
        }
        return account !== undefined;
      });
      const ids = shown.map((r) => r.id);
      const figures = await figuresBy(db, place, 'ad-set', ids, input);
      const held = await counts(db, place, 'ad-set', ids);
      return { adSets: shown.map((r) => adSetOut(r, accounts.get(String(r['ad_account_id'])), held.get(r.id)?.ads ?? 0, figures.get(r.id) ?? figuresOf(undefined))), closedNetworks: [...closed] };
    },
  });

  const getSet = recordTool({
    name: 'ad-sets.get',
    title: 'Read an Ad set',
    description: 'One Ad set: its audience, targeting, page and schedule, its state at the network, any setting changed on both sides since the last read, and its figures over the period, in all and day by day. Its ads are in ads.list with adSetId.',
    input: z.object({ id: Id, ...Period }),
    output: AdSet.extend({ days: z.array(DayFigures) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row, account } = await adSetHere(context, db, place, networks, input.id);
      return { ...(await setOut(db, place, row, account, input)), days: await daysOf(db, place, 'ad-set', row.id, input) };
    },
  });

  const duplicateSet = recordTool({
    name: 'ad-sets.duplicate',
    title: 'Duplicate an Ad set',
    description: 'Copies an Ad set with its ads, as drafts, into the same Ad campaign or another of the same ad account (adCampaignId), named "<name> (copy)" unless name is given.',
    input: z.object({ id: Id, adCampaignId: Id.optional(), name: z.string().trim().min(1).max(200).optional() }),
    output: AdSet,
    tables: ['ad_sets', 'campaigns', 'ads'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row, campaign, account } = await adSetHere(context, db, place, networks, input.id);
      const into = input.adCampaignId === undefined ? campaign : (await adCampaignHere(context, db, place, networks, input.adCampaignId)).row;
      if (into['ad_account_id'] !== row['ad_account_id']) throw invalid('adCampaignId', 'An Ad set is copied only into an Ad campaign of the same ad account.');
      const copy = await copySet(context, db, place, row, into, copyName(text(row['name']), input.name));
      return setOut(db, place, copy, account);
    },
  });

  const searchTargeting = recordTool({
    name: 'ad-targeting.search',
    title: 'Find places, languages or interests to target',
    description:
      "Finds what an Ad set can target at an ad account's network by its own ids: places (regions, cities, postcodes), languages or interests whose names match the words given, each with its ref, name and kind, to put in ad-sets.create's targeting. Asks the network each time; a network that takes no such targeting answers none.",
    input: z.object({ adAccountId: Id, kind: z.enum(['places', 'languages', 'interests']), query: z.string().trim().min(1).max(100) }),
    output: z.object({ results: z.array(z.object({ ref: z.string(), name: z.string(), kind: z.string().nullable(), detail: z.string().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, kind: 'places', query: 'Manchester' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const network = networks.get(String(account['network']));
      if (!network?.searchTargeting || !(network.rules.targeting ?? []).includes(input.kind)) return { results: [] };
      const search = network.searchTargeting.bind(network);
      const { token, ref } = await connection(context, db, networks, account);
      const answer = await context.outside(() => search(token, ref, input.kind, input.query), { again: 'reads' });
      if (!answer.ok) throw invalid('query', `${network.label} could not search just now: ${answer.reason}`);
      return { results: answer.results.slice(0, 50).map((r) => ({ ref: r.ref, name: r.name, kind: r.kind, detail: r.detail })) };
    },
  });

  return [createCampaign, updateCampaign, pauseCampaign, listCampaigns, getCampaign, duplicateCampaign, createSet, updateSet, pauseSet, listSets, getSet, duplicateSet, searchTargeting];
}
