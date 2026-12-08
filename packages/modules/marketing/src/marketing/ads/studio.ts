// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Bidding, biddingOf, cpcBidOf, BidMicros } from '../../ad-bidding.ts';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import { TemplateCardsPage, cardMatches, templateListInput, type TemplateCard } from '@mados/shared/templates';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, text, undoTarget, type ObjectKind, type Row } from '../../objects.ts';
import type { AdRules } from '../../providers.ts';
import { CAMPAIGN, MARKETING } from '../common.ts';
import { AD, Budget, campaignKeywords, Creative, LeadForm, adAccountHere, adContentOf, type AdNetworks } from './common.ts';
import { Keyword } from '../../ad-keywords.ts';
import { Targeting, adCampaignHere, budgetOf, insertAdCampaign, insertAdSet, targetingOf } from './levels.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'An Ad campaign and its use of a template stay in their Sub-account; the template itself is copied through ad-templates.get and ad-templates.copy.' } as const;
const COPIED = { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'Snapshots copy ad templates; Shared items do not link them yet.' } as const;

const TreeInput = z.object({
  campaign: z.object({ bidding: Bidding.optional(), negativeKeywords: z.array(Keyword).optional(), objective: z.string().min(1).max(60), budget: Budget.nullable(), budgetAt: z.enum(['campaign', 'ad-set']), shareBudget: z.boolean(), specialAdCategories: z.array(z.string().max(60)).max(10) }),
  adSets: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        cpcBidMicros: BidMicros.nullable().optional(),
        days: z.number().int().min(1).max(3650).nullable(),
        budget: Budget.nullable(),
        targeting: Targeting,
        conversionLocation: z.string().max(60).nullable(),
        placements: z.array(z.string().max(60)).max(50).nullable(),
        ads: z.array(z.object({ name: z.string().trim().min(1).max(200), content: z.object({ creatives: z.record(z.string().max(60), Creative), leadForm: LeadForm.nullable() }) })).max(50),
      }),
    )
    .max(50),
});

async function usesOf(db: ClientBase, place: Place, id: string): Promise<number> {
  const used = await rows<{ uses: number }>(db, 'SELECT count(*)::int AS uses FROM ad_campaigns WHERE sub_account_id = $1 AND account_id = $2 AND template_id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, id]);
  return used[0]?.uses ?? 0;
}
const Instant = BoundedOffsetInstant;

export const AD_TEMPLATE: ObjectKind = {
  kind: 'ad-template',
  table: 'ad_templates',
  columns: ['name', 'network', 'objective', 'category', 'tags', 'favorite', 'definition', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};

interface Definition {
  campaign: { bidding?: Bidding; negativeKeywords?: z.output<typeof Keyword>[]; objective: string; budget: { kind: 'daily' | 'lifetime'; amountMicros: number } | null; budgetAt: 'campaign' | 'ad-set'; shareBudget: boolean; specialAdCategories: string[] };
  adSets: { cpcBidMicros?: number | null; name: string; days: number | null; budget: { kind: 'daily' | 'lifetime'; amountMicros: number } | null; targeting: Record<string, unknown>; conversionLocation: string | null; placements: string[] | null; ads: { name: string; content: Record<string, unknown> }[] }[];
}

const AdTemplate = z.object({
  id: Id,
  name: z.string(),
  network: z.string().describe('The network it was made on; its targeting by ids holds there only.'),
  objective: z.string(),
  category: z.string().nullable(),
  tags: z.array(z.string()),
  favorite: z.boolean(),
  uses: z.number().int().describe('How many Ad campaigns were started from it.'),
  adSets: z.number().int(),
  ads: z.number().int(),
  definition: z.unknown().describe("The Ad campaign's settings, each Ad set's (its length in days, not dates), and each ad's words, pictures and lead form."),
  createdAt: Instant,
});

function templateOut(row: Row): z.input<typeof AdTemplate> {
  const d = (row['definition'] ?? {}) as Partial<Definition>;
  const sets = Array.isArray(d.adSets) ? d.adSets : [];
  return {
    id: row.id,
    name: text(row['name']),
    network: text(row['network']),
    objective: text(row['objective']),
    category: typeof row['category'] === 'string' ? row['category'] : null,
    tags: Array.isArray(row['tags']) ? (row['tags'] as string[]) : [],
    favorite: row['favorite'] === true,
    uses: Number(row['uses'] ?? 0),
    adSets: sets.length,
    ads: sets.reduce((n, s) => n + (Array.isArray(s.ads) ? s.ads.length : 0), 0),
    definition: d,
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

function templateCard(row: Row): TemplateCard {
  const out = templateOut(row);
  return {
    id: out.id,
    type: 'ad',
    name: out.name,
    description: `${out.objective} on ${out.network}: ${out.adSets} Ad set${out.adSets === 1 ? '' : 's'}, ${out.ads} ad${out.ads === 1 ? '' : 's'}.`,
    category: out.category ?? null,
    tags: out.tags ?? [],
    source: 'saved',
    updatedAt: isoOrNull(row['updated_at']) ?? out.createdAt,
    preview: { kind: 'none' },
  };
}

async function treeOf(db: ClientBase, place: Place, campaign: Row): Promise<Definition> {
  const sets = await rows<Row>(db, 'SELECT * FROM ad_sets WHERE sub_account_id = $1 AND account_id = $2 AND ad_campaign_id = $3 AND deleted_at IS NULL ORDER BY created_at, id', [place.subAccountId, place.accountId, campaign.id]);
  const out: Definition['adSets'] = [];
  for (const set of sets) {
    const ads = await rows<Row>(
      db,
      `SELECT c.* FROM campaigns c JOIN ads a ON a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.id = c.id
        WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ad_set_id = $3 AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`,
      [place.subAccountId, place.accountId, set.id],
    );
    const starts = isoOrNull(set['starts_at']);
    const ends = isoOrNull(set['ends_at']);
    out.push({
      ...(set['cpc_bid_micros'] == null ? {} : { cpcBidMicros: cpcBidOf(set) }),
      name: text(set['name']),
      days: starts !== null && ends !== null ? Math.max(1, Math.round((Date.parse(ends) - Date.parse(starts)) / 86_400_000)) : null,
      budget: set['budget'] === null || set['budget'] === undefined ? null : budgetOf(set),
      targeting: targetingOf(set),
      conversionLocation: typeof set['conversion_location'] === 'string' ? set['conversion_location'] : null,
      placements: Array.isArray(set['placements']) ? (set['placements'] as string[]) : null,
      ads: ads.map((a) => {
        const c = adContentOf(a);
        return { name: text(a['name']), content: { creatives: c.creatives, leadForm: c.leadForm } };
      }),
    });
  }
  const bidding = biddingOf(campaign);
  return {
    campaign: {
      ...(campaign['bidding'] && bidding.strategy !== 'external' ? { bidding } : {}),
      objective: text(campaign['objective']),
      budget: campaign['budget'] === null || campaign['budget'] === undefined ? null : budgetOf(campaign),
      budgetAt: campaign['budget_at'] === 'ad-set' ? 'ad-set' : 'campaign',
      shareBudget: campaign['share_budget'] === true,
      negativeKeywords: campaignKeywords(campaign),
      specialAdCategories: Array.isArray(campaign['special_ad_categories']) ? (campaign['special_ad_categories'] as string[]) : [],
    },
    adSets: out,
  };
}

interface Part {
  part: 'audience' | 'budget' | 'creative';
  score: number;
  reason: string;
  impact: 'high' | 'medium' | 'low';
  fix: { label: string; tool: string; input: Record<string, unknown> } | null;
}

const impactOf = (score: number): Part['impact'] => (score < 40 ? 'high' : score < 70 ? 'medium' : 'low');
const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

function audiencePart(campaign: Row, sets: readonly Row[], rules: AdRules | undefined): Part {
  if (sets.length === 0) return { part: 'audience', score: 0, reason: 'It has no Ad set, so it reaches no one yet.', impact: 'high', fix: { label: 'Add an Ad set', tool: 'ad-sets.create', input: { adCampaignId: campaign.id } } };
  const takes = new Set(rules?.targeting ?? []);
  let total = 0;
  let weakest: Row | undefined;
  let weakestScore = 101;
  for (const set of sets) {
    const t = targetingOf(set);
    let s = 25;
    if ((t.countries ?? []).length > 0 || (t.places ?? []).length > 0) s += 25;
    if (t.ageMin !== undefined || t.ageMax !== undefined || (t.genders ?? []).length > 0) s += 15;
    if ((t.interests ?? []).length > 0 || (t.keywords ?? []).length > 0 || !(takes.has('interests') || takes.has('keywords'))) s += 20;
    if (typeof set['audience_id'] === 'string') s += 15;
    total += s;
    if (s < weakestScore) {
      weakestScore = s;
      weakest = set;
    }
  }
  const score = clamp(total / sets.length);
  const what = weakest ? `"${text(weakest['name'])}"` : 'An Ad set';
  return {
    part: 'audience',
    score,
    reason: score >= 70 ? 'Its Ad sets say where and whom they reach.' : `${what} says little about whom it reaches: name places, ages, ${takes.has('keywords') ? 'keywords' : 'interests'} or a custom audience.`,
    impact: impactOf(score),
    fix: score >= 70 || !weakest ? null : { label: 'Refine the audience', tool: 'ad-sets.update', input: { id: weakest.id } },
  };
}

function budgetPart(campaign: Row, sets: readonly Row[], rules: AdRules | undefined): Part {
  const least = Math.max(1, rules?.minDailyBudgetMicros ?? 1_000_000);
  const perDay = (budget: { kind: string; amountMicros: number }, set: Row | undefined): number => {
    if (budget.kind === 'daily') return budget.amountMicros;
    const starts = isoOrNull(set?.['starts_at']);
    const ends = isoOrNull(set?.['ends_at']);
    const days = starts !== null && ends !== null ? Math.max(1, (Date.parse(ends) - Date.parse(starts)) / 86_400_000) : 30;
    return budget.amountMicros / days;
  };
  const onSets = campaign['budget_at'] === 'ad-set';
  const daily = onSets ? sets.reduce((n, s) => n + (s['budget'] === null || s['budget'] === undefined ? 0 : perDay(budgetOf(s), s)), 0) : perDay(budgetOf(campaign), sets[0]);
  const score = clamp(((daily / least) / 10) * 100);
  return {
    part: 'budget',
    score,
    reason: score >= 70 ? 'Its budget gives the network room to learn who responds.' : `It spends about ${(daily / 1_000_000).toFixed(2)} a day, close to the network's least of ${(least / 1_000_000).toFixed(2)}: too little for the network to learn who responds.`,
    impact: impactOf(score),
    fix: score >= 70 ? null : onSets ? (sets[0] ? { label: 'Increase the budget', tool: 'ad-sets.update', input: { id: sets[0].id } } : null) : { label: 'Increase the budget', tool: 'ad-campaigns.update', input: { id: campaign.id } },
  };
}

function creativePart(sets: readonly Row[], ads: readonly Row[], rules: AdRules | undefined): Part {
  if (ads.length === 0) return { part: 'creative', score: 0, reason: 'It has no ad yet.', impact: 'high', fix: { label: 'Add an ad', tool: 'ads.create', input: sets[0] ? { adSetId: sets[0].id } : {} } };
  let total = 0;
  let weakest: Row | undefined;
  let weakestScore = 101;
  for (const ad of ads) {
    const creatives = Object.values(adContentOf(ad).creatives);
    let s = 0;
    for (const c of creatives) {
      let one = c.headline.trim() !== '' && c.text.trim() !== '' ? 40 : 0;
      if (c.mediaUrl !== null || (c.cards ?? []).length > 0) one += 20;
      if (c.link !== null) one += 10;
      if (c.callToAction !== null) one += 10;
      if ((c.moreHeadlines ?? []).length > 0 || (rules?.headlines?.min ?? 1) <= 1 + (c.moreHeadlines ?? []).length) one += 10;
      if ((c.moreTexts ?? []).length > 0 || (c.descriptions ?? []).length > 0) one += 10;
      s += one;
    }
    const score = creatives.length === 0 ? 0 : s / creatives.length;
    total += score;
    if (score < weakestScore) {
      weakestScore = score;
      weakest = ad;
    }
  }
  const score = clamp(total / ads.length);
  return {
    part: 'creative',
    score,
    reason: score >= 70 ? 'Its ads carry a picture, a link and words to mix.' : `"${text(weakest?.['name'])}" is thin: give it a picture, a link, a call to action and a second headline or text for the network to try.`,
    impact: impactOf(score),
    fix: score >= 70 || !weakest ? null : { label: 'Improve the creative', tool: 'ads.update', input: { id: weakest.id } },
  };
}

export function studioTools(networks: AdNetworks): AnyTool[] {
  const Part = z.object({
    part: z.enum(['audience', 'budget', 'creative']),
    score: z.number().int().describe('0 to 100.'),
    reason: z.string(),
    impact: z.enum(['high', 'medium', 'low']),
    fix: z.object({ label: z.string(), tool: z.string(), input: z.record(z.string(), z.unknown()) }).nullable(),
  });

  const score = recordTool({
    name: 'ad-campaigns.score',
    title: "Score an Ad campaign's chances",
    description:
      "Guidance at review, not a forecast: scores an Ad campaign's audience (how its Ad sets say whom they reach), budget (its day's spend against the network's least) and creative (each ad's picture, link, call to action and variants), each 0 to 100 with its reason, impact and the tool that fixes it, and lists what to fix first.",
    input: z.object({ id: Id }),
    output: z.object({ score: z.number().int(), parts: z.array(Part), toFix: z.array(Part) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row: campaign, account } = await adCampaignHere(context, db, place, networks, input.id);
      const rules = networks.get(String(account['network']))?.rules;
      const sets = await rows<Row>(db, 'SELECT * FROM ad_sets WHERE sub_account_id = $1 AND account_id = $2 AND ad_campaign_id = $3 AND deleted_at IS NULL ORDER BY created_at, id', [place.subAccountId, place.accountId, campaign.id]);
      const ads = await rows<Row>(
        db,
        `SELECT c.* FROM campaigns c JOIN ads a ON a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.id = c.id
          JOIN ad_sets s ON s.sub_account_id = a.sub_account_id AND s.account_id = a.account_id AND s.id = a.ad_set_id
          WHERE a.sub_account_id = $1 AND a.account_id = $2 AND s.ad_campaign_id = $3 AND s.deleted_at IS NULL AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`,
        [place.subAccountId, place.accountId, campaign.id],
      );
      const parts = [audiencePart(campaign, sets, rules), budgetPart(campaign, sets, rules), creativePart(sets, ads, rules)];
      return { score: clamp(parts.reduce((n, p) => n + p.score, 0) / parts.length), parts, toFix: parts.filter((p) => p.fix !== null).sort((a, b) => a.score - b.score) };
    },
  });

  const create = recordTool({
    name: 'ad-templates.create',
    title: 'Keep an Ad campaign as a template',
    description:
      "Keeps an Ad campaign's whole tree as a template to start others from (ad-templates.use): its goal, budget and special categories, each Ad set's length, budget, targeting, conversion location and placements, and each ad's words, pictures and lead form. Nothing naming its ad account is kept (custom audiences, pages, Instagram accounts, a page's existing forms).",
    input: z.object({ adCampaignId: Id, name: z.string().trim().min(1).max(200), category: z.string().trim().min(1).max(60).optional().describe('Such as Dentist, Restaurant or Real estate.'), tags: z.array(z.string().trim().min(1).max(50)).max(20).optional() }),
    output: AdTemplate,
    tables: ['ad_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ adCampaignId: EXAMPLE_ID, name: 'New patient check-up', category: 'Dentist' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row: campaign, account } = await adCampaignHere(context, db, place, networks, input.adCampaignId);
      const row = await insertRow(db, place, AD_TEMPLATE, {
        id: uuidv7(),
        name: input.name,
        network: account['network'],
        objective: campaign['objective'],
        category: input.category ?? null,
        tags: [...new Set(input.tags ?? [])],
        definition: await treeOf(db, place, campaign),
        created_by: principalOf(context),
      });
      logChange(context, AD_TEMPLATE, null, row);
      return templateOut(row);
    },
  });

  const update = recordTool({
    name: 'ad-templates.update',
    title: 'Change an ad template',
    description: 'Renames an ad template, sets its category, tags or favourite mark, or puts it in the trash (deleted true); undo puts it back.',
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional(), category: z.string().trim().min(1).max(60).nullable().optional(), tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(), favorite: z.boolean().optional(), deleted: z.boolean().optional() }),
    output: AdTemplate,
    tables: ['ad_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, favorite: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, AD_TEMPLATE, input.id, true);
      if (!before || (before['deleted_at'] !== null && input.deleted !== false)) throw notFound();
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) values['name'] = input.name;
      if (input.category !== undefined) values['category'] = input.category;
      if (input.tags !== undefined) values['tags'] = [...new Set(input.tags)];
      if (input.favorite !== undefined) values['favorite'] = input.favorite;
      if (input.deleted !== undefined) values['deleted_at'] = input.deleted ? (before['deleted_at'] ?? new Date(context.now()).toISOString()) : null;
      const { row, changed } = await changeRow(context, db, place, AD_TEMPLATE, before, values);
      const out = templateOut({ ...row, uses: await usesOf(db, place, row.id) });
      return changed ? out : kept(context, out);
    },
  });

  const list = recordTool({
    name: 'ad-templates.list',
    title: 'List ad templates',
    description: "The Sub-account's ad templates, by network, goal, category, favourites or words in their names, most used first, also as template cards (cards).",
    input: templateListInput({ network: z.string().min(1).max(63).optional(), objective: z.string().min(1).max(60).optional(), favorite: z.boolean().optional() }),
    output: z.object({ templates: z.array(AdTemplate), categories: z.array(z.object({ name: z.string(), count: z.number().int() })) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { category: 'Dentist' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(
        db,
        `SELECT t.*, (SELECT count(*)::int FROM ad_campaigns c WHERE c.sub_account_id = t.sub_account_id AND c.account_id = t.account_id AND c.template_id = t.id AND c.deleted_at IS NULL) AS uses
           FROM ad_templates t WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ($3::text IS NULL OR network = $3) AND ($4::text IS NULL OR objective = $4) AND ($5::text IS NULL OR category = $5)
           AND ($6::boolean IS NULL OR favorite = $6)
         ORDER BY uses DESC, created_at DESC, id DESC LIMIT 200`,
        [place.subAccountId, place.accountId, input.network ?? null, input.objective ?? null, input.category ?? null, input.favorite ?? null],
      );
      const all = await rows<{ category: string; count: number }>(
        db,
        'SELECT category, count(*)::int AS count FROM ad_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND category IS NOT NULL GROUP BY category ORDER BY category',
        [place.subAccountId, place.accountId],
      );
      const shown = found.filter((row) => cardMatches(templateCard(row), input));
      return { templates: shown.map(templateOut), categories: all.map((c) => ({ name: c.category, count: c.count })), cards: shown.map(templateCard), nextCursor: null };
    },
  });

  const get = recordTool({
    name: 'ad-templates.get',
    title: 'Get an ad template',
    description: 'One ad template: its network, goal, category, tags and the tree it starts an Ad campaign with. One in the trash is not found.',
    input: z.object({ id: Id }),
    output: AdTemplate,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadRow(db, place, AD_TEMPLATE, input.id);
      if (!row || row['deleted_at'] !== null) throw notFound();
      return templateOut({ ...row, uses: await usesOf(db, place, row.id) });
    },
  });

  const copy = recordTool({
    name: 'ad-templates.copy',
    title: 'Make an ad template from a definition',
    description:
      "Makes an ad template from a definition as ad-templates.get answers one (its network, goal, category, tags and tree), as a Snapshot places one in a Sub-account; with into, changes that ad template to match it instead, keeping its id, its favourite mark and the Ad campaigns started from it. With into it needs edit in Marketing, as ad-templates.update does. Nothing in a tree names an ad account, so it needs nothing chosen here; it is used on one of this Sub-account's ad accounts (ad-templates.use).",
    input: z.object({
      name: z.string().trim().min(1).max(200),
      network: z.string().trim().min(1).max(63),
      objective: z.string().trim().min(1).max(60),
      category: z.string().trim().min(1).max(60).nullable().optional(),
      tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
      definition: TreeInput,
      into: Id.optional().describe('An ad template of this Sub-account to change to match the definition, instead of making one.'),
    }),
    output: AdTemplate,
    tables: ['ad_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    needs: [{ action: 'edit', for: 'changing an ad template (into)', when: (input) => input.into !== undefined }],
    copy: COPIED,
    examples: [
      {
        name: 'New patient check-up',
        network: 'meta',
        objective: 'leads',
        category: 'Dentist',
        definition: {
          campaign: { objective: 'leads', budget: { kind: 'daily', amountMicros: 20_000_000 }, budgetAt: 'campaign', shareBudget: false, specialAdCategories: [] },
          adSets: [{ name: 'Locals', days: 14, budget: null, targeting: { countries: ['GB'] }, conversionLocation: null, placements: null, ads: [{ name: 'Check-up offer', content: { creatives: {}, leadForm: null } }] }],
        },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const tags = [...new Set(input.tags ?? [])];
      if (input.into === undefined) {
        const row = await insertRow(db, place, AD_TEMPLATE, {
          id: uuidv7(),
          name: input.name,
          network: input.network,
          objective: input.objective,
          category: input.category ?? null,
          tags,
          definition: input.definition,
          created_by: principalOf(context),
        });
        logChange(context, AD_TEMPLATE, null, row);
        return templateOut(row);
      }
      const before = await loadRow(db, place, AD_TEMPLATE, input.into, true);
      if (!before || before['deleted_at'] !== null) throw notFound();
      const { row, changed } = await changeRow(context, db, place, AD_TEMPLATE, before, {
        name: input.name,
        network: input.network,
        objective: input.objective,
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.tags !== undefined ? { tags } : {}),
        definition: input.definition,
      });
      const out = templateOut({ ...row, uses: await usesOf(db, place, row.id) });
      return changed ? out : kept(context, out);
    },
  });

  const use = recordTool({
    name: 'ad-templates.use',
    title: 'Start an Ad campaign from a template',
    description:
      "Starts a draft Ad campaign on an ad account from an ad template, every level filled: its Ad sets start tomorrow for the length they had, and its ads hold the template's words, pictures and lead forms. Targeting by a network's own ids is kept only on the network the template was made on. Nothing reaches the network until an ad is published.",
    input: z.object({ id: Id, adAccountId: Id, name: z.string().trim().min(1).max(200).optional() }),
    output: z.object({ adCampaignId: Id, adSetIds: z.array(Id), adIds: z.array(Id) }),
    tables: ['ad_campaigns', 'ad_sets', 'campaigns', 'ads', 'ad_templates'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, adAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const template = await loadRow(db, place, AD_TEMPLATE, input.id);
      if (!template || template['deleted_at'] !== null) throw notFound();
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const rules = networks.get(String(account['network']))?.rules;
      const d = template['definition'] as Definition;
      if (rules && !rules.objectives.includes(d.campaign.objective)) throw invalid('adAccountId', `The template's goal (${d.campaign.objective}) is not one this ad account's network takes.`);
      const sameNetwork = template['network'] === account['network'];
      const budgetAt = d.campaign.budgetAt === 'ad-set' && (rules?.budgetLevels ?? ['campaign']).includes('ad-set') ? 'ad-set' : 'campaign';
      const firstSetBudget = d.adSets.find((s) => s.budget !== null)?.budget ?? null;
      const campaign = await insertAdCampaign(context, db, place, {
        adAccountId: account.id,
        name: input.name ?? text(template['name']),
        objective: d.campaign.objective,
        budget: budgetAt === 'campaign' ? (d.campaign.budget ?? firstSetBudget) : null,
        extra: { bidding: account['network'] === 'google-ads' ? d.campaign.bidding ?? null : null, negative_keywords: rules?.targeting?.includes('keywords') ? d.campaign.negativeKeywords ?? [] : [], template_id: template.id, budget_at: budgetAt, share_budget: budgetAt === 'ad-set' && d.campaign.shareBudget, special_ad_categories: d.campaign.specialAdCategories.filter((c) => (rules?.specialAdCategories ?? []).includes(c)) },
      });
      const tomorrow = new Date(context.now() + 86_400_000);
      tomorrow.setUTCHours(9, 0, 0, 0);
      const adSetIds: string[] = [];
      const adIds: string[] = [];
      for (const s of d.adSets) {
        const t = s.targeting;
        const targeting = sameNetwork ? t : Object.fromEntries(Object.entries(t).filter(([k]) => !['places', 'languages', 'interests'].includes(k)));
        const set = await insertAdSet(context, db, place, campaign, {
          name: s.name,
          audienceId: null,
          pageRef: null,
          startsAt: tomorrow.toISOString(),
          endsAt: s.days === null ? null : new Date(tomorrow.getTime() + s.days * 86_400_000).toISOString(),
          targeting,
          extra: { cpc_bid_micros: account['network'] === 'google-ads' ? s.cpcBidMicros ?? null : null, budget: budgetAt === 'ad-set' ? (s.budget ?? d.campaign.budget) : null, conversion_location: sameNetwork ? s.conversionLocation : null, placements: sameNetwork ? s.placements : null },
        });
        adSetIds.push(set.id);
        for (const a of s.ads) {
          const id = uuidv7();
          const row = await insertRow(db, place, CAMPAIGN, {
            id,
            type: 'ad',
            name: a.name,
            status: 'draft',
            scheduled_at: set['starts_at'],
            ends_at: set['ends_at'],
            content: { adAccountId: account.id, ...a.content },
            tags: [],
            notes: `Started from the template "${text(template['name'])}".`,
            created_by: principalOf(context),
          });
          logChange(context, CAMPAIGN, null, row);
          const ad = await insertRow(db, place, AD, { id, ad_account_id: account.id, ad_set_id: set.id, delivery: 'draft' });
          logChange(context, AD, null, ad);
          adIds.push(id);
        }
      }
      context.activity.event({ type: 'marketing.ad-template.used', schemaVersion: 1, data: { templateId: template.id, adCampaignId: campaign.id } });
      return { adCampaignId: campaign.id, adSetIds, adIds };
    },
  });

  return [score, create, update, list, get, copy, use];
}

export const adTemplateUndo = () => undoTarget(AD_TEMPLATE);
