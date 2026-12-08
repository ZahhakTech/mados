// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { fixPage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { askBeforeSending, changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, undoTarget, type Row } from '../../objects.ts';
import type { AdDelivery, AdMade, AdNetwork, NetworkAd, NetworkAdSet, NetworkCampaign, Refusal } from '../../providers.ts';
import { pause as waitMs } from '../../networks/http.ts';
import { intentOf, keepIntent, stepWords, unsureKey, unsureOf, writeIntent, type Unsure } from './publish-intent.ts';
import { ApprovalRequest, approvalRequestOf, askAgain } from '../approval-state.ts';
import { googleLeadDelivery } from './google-lead-webhook.ts';
import { ensureLeadForm } from './leads.ts';
import { ApprovalState, CAMPAIGN, CampaignStatus, MARKETING } from '../common.ts';
import { AD, AD_ACCOUNT, Budget, Creative, LeadForm, adAccountHere, adContentOf, holdAdAgents, adRow, checkAd, claimOnAccount, claimRow, closedToCaller, connection, filledCreatives, leadFormOf, makesAdsOf, readWholeNext, refusedBy, refuseReadOnly, specOf, statusOfDelivery, type AdContent, type AdNetworks } from './common.ts';
import {
  AD_CAMPAIGN,
  AD_SET,
  Conflict,
  DayFigures,
  Delivery,
  Figures,
  Period,
  adSetHere,
  askPersonToSpend,
  atNetworkRow,
  audienceOfAccount,
  copyAd,
  daysOf,
  decideLevel,
  effectiveContent,
  ensureLevels,
  figuresBy,
  figuresOf,
  insertAdCampaign,
  insertAdSet,
  levelsOfAd,
  netOf,
  planLevel,
  plannedLevels,
  recordLevel,
  sendLevel,
  targetingOf,
  type FiguresOut,
  type LevelAsk,
  type LevelPlan,
} from './levels.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;

const LAG_RECHECKS = 2;
const LAG_WAIT_MS = 3_000;

type Asked =
  | { kind: 'done'; ref: string; status: AdDelivery; reason: string | null; leadFormRef: string | null; campaignRef: string; adSetRef: string; campaignStatus: AdDelivery; setStatus: AdDelivery }
  | { kind: 'refused'; refusal: Refusal; made: AdMade; still: Unsure | null }
  | { kind: 'unsure'; step: Unsure; reason: string; made: AdMade; notFound: boolean };

function foundAt(step: Unsure, found: { lost: unknown; setThere: boolean; campaignThere: boolean }): boolean {
  if (found.lost !== undefined) return true;
  if (step === 'creative') return true;
  if (step === 'ad-set') return found.setThere;
  if (step === 'campaign') return found.campaignThere || found.setThere;
  return false;
}
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An ad runs on one Sub-account's own ad account." } as const;

export const Ad = z.object({
  id: Id,
  name: z.string(),
  adAccountId: Id,
  adCampaignId: Id.nullable().describe('The Ad campaign it sits in (its goal and budget).'),
  adSetId: Id.nullable().describe('The Ad set it sits in (its audience and schedule).'),
  network: z.string(),
  currency: z.string(),
  objective: z.string().describe("Its Ad campaign's goal."),
  pageRef: z.string().nullable(),
  budget: z.object({ kind: z.enum(['daily', 'lifetime']), amountMicros: z.number() }).describe("Its Ad campaign's budget."),
  startsAt: Instant.nullable().describe("Its Ad set's start."),
  endsAt: Instant.nullable().describe("Its Ad set's end."),
  creatives: z.record(
    z.string(),
    z.object({
      headline: z.string(),
      text: z.string(),
      mediaUrl: z.string().nullable(),
      link: z.string().nullable(),
      callToAction: z.string().nullable(),
      moreHeadlines: z.array(z.string()).optional(),
      moreTexts: z.array(z.string()).optional(),
      descriptions: z.array(z.string()).optional(),
      cards: z.array(z.object({ mediaUrl: z.string().nullable(), headline: z.string(), description: z.string().nullable(), link: z.string().nullable() })).optional(),
    }),
  ),
  leadForm: z
    .object({
      name: z.string(),
      questions: z.array(z.string()),
      businessName: LeadForm.shape.businessName,
      callToAction: LeadForm.shape.callToAction,
      consentWording: z.string().nullable(),
      formType: z.enum(['more-volume', 'higher-intent']).optional(),
      greeting: z.object({ headline: z.string(), description: z.string() }).nullable().optional(),
      privacyPolicy: z.object({ url: z.string(), linkText: z.string().nullable() }).nullable().optional(),
      thankYou: z.object({ headline: z.string(), description: z.string(), callToAction: z.string(), buttonText: z.string(), link: z.string().nullable() }).nullable().optional(),
    })
    .nullable(),
  leadFormRef: z.string().nullable().describe("One of the page's lead forms at the network it uses (ad-leads.forms.list), instead of making one."),
  status: CampaignStatus.describe('Where it is on the calendar: draft, waiting-approval, published (at the network), paused, failed (rejected).'),
  delivery: Delivery.describe('Its state at the network: draft (not sent), in-review, active, paused, rejected or ended.'),
  deliveryReason: z.string().nullable().describe("The network's reason, such as why it rejected the ad."),
  approval: ApprovalState,
  contentVersion: z.number().int(),
  outside: z.boolean().describe("Made in the network's own ad manager and synced here."),
  figures: Figures,
  conflict: Conflict,
  notes: z.string(),
  syncedAt: Instant.nullable(),
});

type Levels = { set: Row; campaign: Row } | null;

export function adOut(campaign: Row, ad: Row | undefined, account: Row | undefined, levels: Levels, figures: FiguresOut): z.input<typeof Ad> {
  const c = effectiveContent(campaign, levels);
  const delivery = Delivery.safeParse(ad?.['delivery']);
  const conflictOf = (row: Row | undefined) => (Array.isArray(row?.['conflict']) ? (row['conflict'] as { field: string; network: unknown; here: unknown; at: string }[]) : []);
  return {
    id: campaign.id,
    name: text(campaign['name']),
    adAccountId: c.adAccountId || text(ad?.['ad_account_id']),
    adCampaignId: levels?.campaign.id ?? null,
    adSetId: levels?.set.id ?? null,
    network: text(account?.['network']),
    currency: text(account?.['currency']),
    objective: c.objective,
    pageRef: c.pageRef,
    budget: c.budget,
    startsAt: levels ? isoOrNull(levels.set['starts_at']) : isoOrNull(campaign['scheduled_at']),
    endsAt: levels ? isoOrNull(levels.set['ends_at']) : isoOrNull(campaign['ends_at']),
    creatives: c.creatives,
    leadForm: c.leadForm,
    leadFormRef: c.leadFormRef ?? null,
    status: CampaignStatus.parse(campaign['status']),
    delivery: delivery.success ? delivery.data : 'draft',
    deliveryReason: typeof ad?.['delivery_reason'] === 'string' ? ad['delivery_reason'] : null,
    approval: ApprovalState.parse(campaign['approval']),
    contentVersion: Number(campaign['content_version']),
    outside: campaign['outside'] === true,
    figures,
    conflict: [...conflictOf(ad), ...conflictOf(levels?.campaign), ...conflictOf(levels?.set)],
    notes: text(campaign['notes']),
    syncedAt: isoOrNull(ad?.['synced_at']),
  };
}

export async function adHere(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, id: string, lock = false): Promise<{ campaign: Row; ad: Row; account: Row; levels: Levels }> {
  const campaign = await loadRow(db, place, CAMPAIGN, id, lock);
  if (!campaign || campaign['type'] !== 'ad' || campaign['deleted_at'] !== null) throw notFound();
  const ad = await adRow(db, place, id, lock);
  if (!ad) throw notFound();
  const account = await adAccountHere(context, db, place, networks, String(ad['ad_account_id']), lock);
  return { campaign, ad, account, levels: await levelsOfAd(db, place, ad, lock) };
}

async function shownAd(db: ClientBase, place: Place, campaign: Row, ad: Row, account: Row, levels: Levels, period: { from?: string | undefined; to?: string | undefined } = {}) {
  return adOut(campaign, ad, account, levels, (await figuresBy(db, place, 'ad', [ad.id], period)).get(ad.id) ?? figuresOf(undefined));
}

async function audienceRefOf(db: ClientBase, place: Place, audienceId: string | null): Promise<string | null> {
  if (audienceId === null) return null;
  const found = await rows<{ external_ref: string | null }>(db, 'SELECT external_ref FROM ad_audiences WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, audienceId]);
  const ref = found[0]?.external_ref ?? null;
  if (ref === null) throw invalid('audienceId', 'The audience has not reached the network yet; sync it with ad-audiences.sync first.');
  return ref;
}

const money = (micros: number, currency: string) => `${(micros / 1_000_000).toFixed(2)} ${currency}`;
const creativesOf = (given: Record<string, z.infer<typeof Creative>>) =>
  Object.fromEntries(
    Object.entries(given).map(([k, v]) => [
      k,
      {
        headline: v.headline,
        text: v.text,
        mediaUrl: v.mediaUrl ?? null,
        link: v.link ?? null,
        callToAction: v.callToAction ?? null,
        ...(v.moreHeadlines === undefined ? {} : { moreHeadlines: v.moreHeadlines }),
        ...(v.moreTexts === undefined ? {} : { moreTexts: v.moreTexts }),
        ...(v.descriptions === undefined ? {} : { descriptions: v.descriptions }),
        ...(v.cards === undefined ? {} : { cards: v.cards.map((k) => ({ mediaUrl: k.mediaUrl ?? null, headline: k.headline, description: k.description ?? null, link: k.link ?? null })) }),
      },
    ]),
  );

/** @outside */
async function sendBack(network: AdNetwork, token: string, ref: string, externalRef: string, back: { change: Parameters<AdNetwork['update']>[3] } | { delivery: 'active' | 'paused' }): Promise<void> {
  if ('change' in back) {
    const answer = await network.update(token, ref, externalRef, back.change);
    if (!answer.ok) throw invalid('id', `${network.label} refused to take the earlier version back: ${answer.reason}`);
    return;
  }
  const answer = await network.setStatus(token, ref, externalRef, back.delivery);
  if (!answer.ok) throw invalid('id', `${network.label} refused to ${back.delivery === 'active' ? 'resume' : 'pause'} the ad again: ${answer.reason}`);
}

async function atNetwork(db: ClientBase, place: Place, networks: AdNetworks, id: string): Promise<{ ad: Row; account: Row; network: AdNetwork; token: string; ref: string; externalRef: string } | null> {
  const ad = await adRow(db, place, id);
  if (!ad || typeof ad['external_ref'] !== 'string' || ad['delivery'] === 'draft') return null;
  const account = await loadRow(db, place, AD_ACCOUNT, String(ad['ad_account_id']));
  if (!account) return null;
  return { ad, account, ...(await connection(null, db, networks, account)), externalRef: ad['external_ref'] };
}

export function adUndo(networks: AdNetworks): RecordUndoTarget {
  return undoTarget(AD, {
    mayUndo: adUndoHold(networks),
    provider: async (db, place, id, state) => {
      const back = (state as { delivery?: unknown } | null)?.delivery;
      const there = await atNetwork(db, place, networks, id);
      if (!there || back === there.ad['delivery'] || (back !== 'active' && back !== 'paused')) return null;
      return () => sendBack(there.network, there.token, there.ref, there.externalRef, { delivery: back });
    },
  });
}

export function adUndoHold(networks: AdNetworks): NonNullable<RecordUndoTarget['mayUndo']> {
  return async (context, place, id) => {
    const db = dbOf(context);
    const ad = await adRow(db, place, id);
    const account = ad ? await loadRow(db, place, AD_ACCOUNT, String(ad['ad_account_id'])) : undefined;
    if (account) holdAdAgents(context, networks, account);
  };
}

export function adCampaignUndoProvider(networks: AdNetworks): NonNullable<RecordUndoTarget['provider']> {
  return async (db, place, id, state) => {
    const now = await loadRow(db, place, CAMPAIGN, id);
    const was = state as Record<string, unknown> | null;
    if (!now || now['type'] !== 'ad' || was === null) return null;
    const wasContent = adContentOf({ ...now, ...was, id });
    const nowContent = adContentOf(now);
    const same = sameStored(wasContent.creatives, nowContent.creatives) && sameStored(was['name'] ?? now['name'], now['name']);
    if (same) return null;
    const there = await atNetwork(db, place, networks, id);
    if (!there) return null;
    const change = { name: text(was['name'] ?? now['name']), creatives: wasContent.creatives };
    return () => sendBack(there.network, there.token, there.ref, there.externalRef, { change });
  };
}

export function adTools(networks: AdNetworks, hookBase: string): AnyTool[] {
  const Placements = z.record(z.string().min(1).max(60), Creative).describe("Each placement's creative (headline, text, media, link, call to action), by the network's placement name.");
  const Fields = {
    name: z.string().trim().min(1).max(200),
    objective: z.string().min(1).max(60).describe("What the network optimises for, such as traffic, leads or sales: its Ad campaign's goal."),
    budget: Budget,
    startsAt: Instant,
    endsAt: Instant.nullable().optional(),
    pageRef: z.string().min(1).max(500).nullable().optional().describe("The page it runs as; the ad account's default when absent."),
    audienceId: Id.nullable().optional().describe('A custom audience (ad-audiences.create); broad targeting when absent.'),
    creatives: Placements.optional(),
    leadForm: LeadForm.nullable().optional(),
    notes: z.string().max(10_000).optional().describe('Internal, never published.'),
  };

  const create = recordTool({
    name: 'ads.create',
    title: 'Draft an ad',
    description:
      "Drafts an ad: in an Ad set (adSetId, from ad-sets.create), its name, a creative for each of the network's placements and a lead form where the goal needs one; or on its own (adAccountId with the objective, budget, start and end, page and custom audience), which makes an Ad campaign and an Ad set of its own for it. It sits on the calendar and is a draft until ads.publish sends it; it can go through client approval first (campaigns.approval.request).",
    input: z.object({
      adSetId: Id.optional().describe('The Ad set it goes in; without it, adAccountId and the goal, budget and dates make one for it.'),
      adAccountId: Id.optional(),
      name: Fields.name,
      objective: Fields.objective.optional(),
      budget: Budget.optional(),
      startsAt: Instant.optional(),
      endsAt: Fields.endsAt,
      pageRef: Fields.pageRef,
      audienceId: Fields.audienceId,
      creatives: Fields.creatives,
      leadForm: Fields.leadForm,
      leadFormRef: z.string().min(1).max(200).nullable().optional().describe("One of the page's lead forms at the network (ad-leads.forms.list), used instead of making one."),
      notes: Fields.notes,
      tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    }),
    output: Ad,
    tables: ['campaigns', 'ads', 'ad_campaigns', 'ad_sets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [
      {
        adAccountId: EXAMPLE_ID,
        name: 'Spring offer',
        objective: 'traffic',
        budget: { kind: 'daily', amountMicros: 20_000_000 },
        startsAt: '2027-03-01T09:00:00.000Z',
        endsAt: '2027-03-08T09:00:00.000Z',
        creatives: { feed: { headline: 'Spring offer', text: '20% off this week.' } },
      },
      { adSetId: EXAMPLE_ID, name: 'Spring offer, photo 2', creatives: { feed: { headline: 'Spring offer', text: 'Book this week.' } } },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let levels: { set: Row; campaign: Row };
      let account: Row;
      if (input.adSetId !== undefined) {
        for (const level of ['objective', 'budget', 'startsAt', 'endsAt', 'pageRef', 'audienceId'] as const) {
          if (input[level] !== undefined) throw invalid(level, `This is its Ad set's or Ad campaign's: change it with ${level === 'objective' || level === 'budget' ? 'ad-campaigns.update' : 'ad-sets.update'}.`);
        }
        const found = await adSetHere(context, db, place, networks, input.adSetId);
        if (input.adAccountId !== undefined && input.adAccountId !== found.account.id) throw invalid('adAccountId', 'The Ad set is on another ad account.');
        levels = { set: found.row, campaign: found.campaign };
        account = found.account;
      } else {
        if (input.adAccountId === undefined) throw invalid('adAccountId', 'Give the Ad set it goes in (adSetId), or the ad account with its goal, budget and dates.');
        if (input.objective === undefined) throw invalid('objective', 'An ad on its own needs its goal (objective).');
        if (input.budget === undefined) throw invalid('budget', 'An ad on its own needs its budget.');
        if (input.startsAt === undefined) throw invalid('startsAt', 'An ad on its own needs its start.');
        account = await adAccountHere(context, db, place, networks, input.adAccountId);
        if (input.audienceId !== undefined && input.audienceId !== null) await audienceOfAccount(db, place, input.audienceId, account.id);
        const campaign = await insertAdCampaign(context, db, place, { adAccountId: account.id, name: input.name, objective: input.objective, budget: input.budget });
        const set = await insertAdSet(context, db, place, campaign, { name: input.name, audienceId: input.audienceId ?? null, pageRef: input.pageRef ?? null, startsAt: input.startsAt, endsAt: input.endsAt ?? null, targeting: {} });
        levels = { set, campaign };
      }
      if (input.leadForm !== undefined && input.leadForm !== null && input.leadFormRef !== undefined && input.leadFormRef !== null) throw invalid('leadFormRef', "Give a new lead form or one of the page's, not both.");
      const content = { adAccountId: account.id, creatives: creativesOf(input.creatives ?? {}), leadForm: leadFormOf(input.leadForm ?? null), ...(input.leadFormRef ? { leadFormRef: input.leadFormRef } : {}) };
      const id = uuidv7();
      const campaign = await insertRow(db, place, CAMPAIGN, {
        id,
        type: 'ad',
        name: input.name,
        status: 'draft',
        scheduled_at: levels.set['starts_at'],
        ends_at: levels.set['ends_at'],
        content,
        tags: [...new Set(input.tags ?? [])],
        notes: input.notes ?? '',
        created_by: principalOf(context),
      });
      logChange(context, CAMPAIGN, null, campaign);
      const ad = await insertRow(db, place, AD, { id, ad_account_id: account.id, ad_set_id: levels.set.id, delivery: 'draft' });
      logChange(context, AD, null, ad);
      context.activity.event({ type: 'marketing.ad.drafted', schemaVersion: 1, data: { campaignId: id, adAccountId: account.id, adSetId: levels.set.id, adCampaignId: levels.campaign.id } });
      return adOut(campaign, ad, account, levels, figuresOf(undefined));
    },
  });

  const update = recordTool({
    name: 'ads.update',
    title: 'Change an ad',
    description:
      "Changes an ad: its name, creatives, lead form and notes, and its levels' settings through it (the objective and budget are its Ad campaign's, the start, end, page and audience its Ad set's, changed for every ad in them). Before it is published, anything; once published, its name, creatives, budget and end, which go to the network at once (the objective, start, audience, page and lead form are fixed there: duplicate it to change them). A setting the network changed since the last sync keeps the network's value, and the ad shows both changes. An internal agent's change to an ad at its network (its creatives, link, budget or end) waits for a person, and the ad keeps what it had until then. A change to an approved ad's creatives asks its approvers again. Undo sends the earlier settings back.",
    input: z.object({
      id: Id,
      name: Fields.name.optional(),
      objective: Fields.objective.optional(),
      budget: Fields.budget.optional(),
      startsAt: Fields.startsAt.optional(),
      endsAt: Fields.endsAt,
      pageRef: Fields.pageRef,
      audienceId: Fields.audienceId,
      creatives: Fields.creatives,
      leadForm: Fields.leadForm,
      leadFormRef: z.string().min(1).max(200).nullable().optional().describe("One of the page's lead forms at the network (ad-leads.forms.list), used instead of making one."),
      notes: Fields.notes,
    }),
    output: Ad,
    tables: ['campaigns', 'ads', 'ad_campaigns', 'ad_sets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Spring offer, week 2' }, { id: EXAMPLE_ID, budget: { kind: 'daily', amountMicros: 30_000_000 } }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const nowMs = context.now();
      const first = await adHere(context, db, place, networks, input.id, true);
      const { account } = first;
      let { campaign, ad } = first;
      const levels = first.levels ?? plannedLevels(campaign, ad);
      const published = typeof ad['external_ref'] === 'string' && ad['delivery'] !== 'draft';
      if (published) {
        for (const fixed of ['objective', 'startsAt', 'audienceId', 'leadForm', 'leadFormRef', 'pageRef'] as const) {
          if (input[fixed] !== undefined) throw invalid(fixed, 'This is fixed once the ad is at the network; draft a new ad to change it.');
        }
      }
      if (input.audienceId !== undefined && input.audienceId !== null) await audienceOfAccount(db, place, input.audienceId, account.id);
      const network = networks.get(String(account['network']));
      const currency = String(account['currency']);
      const before = effectiveContent(campaign, levels);
      const plans: LevelPlan[] = [];
      const budgetOnSet = levels.campaign['budget_at'] === 'ad-set';
      const campaignBudget = budgetOnSet ? undefined : input.budget;
      const setBudget = budgetOnSet ? input.budget : undefined;
      if (input.objective !== undefined || campaignBudget !== undefined) {
        const ask: LevelAsk = campaignBudget === undefined ? {} : { budget: campaignBudget };
        plans.push(planLevel(AD_CAMPAIGN, 'campaign', levels.campaign, ask, input.objective === undefined ? {} : { objective: input.objective }));
      }
      if (input.startsAt !== undefined || input.endsAt !== undefined || input.audienceId !== undefined || input.pageRef !== undefined || setBudget !== undefined) {
        const local: Record<string, unknown> = {};
        if (input.startsAt !== undefined) local['starts_at'] = input.startsAt;
        if (input.audienceId !== undefined) local['audience_id'] = input.audienceId;
        if (input.pageRef !== undefined) local['page_ref'] = input.pageRef;
        const ask: LevelAsk = {};
        if (input.endsAt !== undefined) ask.endsAt = input.endsAt;
        if (setBudget !== undefined) ask.budget = setBudget;
        plans.push(planLevel(AD_SET, 'ad-set', levels.set, ask, local));
      }
      const own = adContentOf(campaign);
      const nextOwn = {
        adAccountId: own.adAccountId || account.id,
        creatives: input.creatives === undefined ? own.creatives : creativesOf(input.creatives),
        leadForm: input.leadForm === undefined ? own.leadForm : leadFormOf(input.leadForm),
        leadFormRef: input.leadFormRef === undefined ? (own.leadFormRef ?? null) : input.leadFormRef,
      };
      const ownChanged = !sameStored(nextOwn.creatives, own.creatives) || !sameStored(nextOwn.leadForm, own.leadForm) || !sameStored(nextOwn.leadFormRef, own.leadFormRef ?? null);
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) values['name'] = input.name;
      if (input.notes !== undefined) values['notes'] = input.notes;
      const next: AdContent = { ...before, ...nextOwn, ...(input.objective === undefined ? {} : { objective: input.objective }), ...(input.budget === undefined ? {} : { budget: input.budget }) };
      const conflicts: { field: string; network: unknown; here: unknown; at: string }[] = [];
      const change: { name?: string; creatives?: AdContent['creatives'] } = {};
      const at = new Date(nowMs).toISOString();
      const theirs = plans.filter((p) => atNetworkRow(p.row) && Object.entries(p.values).some(([column, value]) => !sameStored(p.row[column], value)));
      if (published || theirs.length > 0) {
        const rise = input.budget !== undefined && input.budget.amountMicros > before.budget.amountMicros;
        if (rise) askPersonToSpend(context, `Raising the ad "${text(campaign['name'])}" from ${money(before.budget.amountMicros, currency)} to ${money(input.budget?.amountMicros ?? 0, currency)} a ${next.budget.kind === 'daily' ? 'day' : 'run'} needs a person's approval.`);
        for (const p of theirs) askBeforeSending(context, p.kind, p.row, p.values);
        if (published) askBeforeSending(context, CAMPAIGN, campaign, { ...values, ...(ownChanged ? { content: { ...(campaign['content'] as object), ...nextOwn }, content_version: Number(campaign['content_version']) + 1 } : {}) });
        const { network: n, token, ref } = await connection(context, db, networks, account, 'write');
        const externalRef = String(ad['external_ref']);
        const synced = (ad['synced'] ?? {}) as { name?: string; updatedAt?: string };
        const name = text(campaign['name']);
        const decide = (net: NetworkAd | null): void => {
          const changedThere = net !== null && net.updatedAt !== synced.updatedAt;
          if (input.name !== undefined && input.name !== name) {
            if (changedThere && net.name !== synced.name) {
              conflicts.push({ field: 'name', network: net.name, here: input.name, at });
              values['name'] = net.name;
            } else change.name = input.name;
          }
          if (input.creatives !== undefined && !sameStored(nextOwn.creatives, own.creatives)) change.creatives = nextOwn.creatives;
          if (network && (Object.keys(change).length > 0 || theirs.length > 0)) {
            const problems = checkAd(next, network.rules, isoOrNull(levels.set['starts_at']), input.endsAt === undefined ? isoOrNull(levels.set['ends_at']) : input.endsAt, nowMs).filter((p) => p.path !== 'startsAt' && p.path !== 'endsAt');
            const problem = problems[0];
            if (problem) throw invalid(problem.path, problem.message);
          }
        };
        const refusal = await context.outside(async (): Promise<Refusal | null> => {
          const read = await n.ads(token, ref);
          if (!read.ok) return read;
          if (published) decide(read.ads.find((a) => a.ref === externalRef) ?? null);
          for (const p of theirs) decideLevel(p, netOf(p, read), currency, at);
          if (Object.keys(change).length > 0) {
            const answer = await n.update(token, ref, externalRef, change);
            if (!answer.ok) return answer;
          }
          for (const p of theirs) {
            const refused = await sendLevel(n, token, ref, p);
            if (refused) return refused;
          }
          return null;
        }, { again: 'checks-first' });
        db = dbOf(context);
        ({ campaign, ad } = await adHere(context, db, place, networks, input.id, true));
        if (refusal !== null) refusedBy(context, place, networks, account, refusal, 'id');
        await readWholeNext(db, place, account.id);
      }
      if (ownChanged) {
        values['content'] = { ...(campaign['content'] as object), ...nextOwn };
        values['content_version'] = Number(campaign['content_version']) + 1;
      }
      if (first.levels === null) ad = (await ensureLevels(context, db, place, ad, levels)).ad;
      const { row, changed } = await changeRow(context, db, place, CAMPAIGN, campaign, values);
      for (const p of plans) await recordLevel(context, db, place, p, at);
      if (published && (Object.keys(change).length > 0 || conflicts.length > 0)) {
        const here = (ad['changed_here'] ?? {}) as Record<string, unknown>;
        for (const field of Object.keys(change)) here[field] = { value: (change as Record<string, unknown>)[field], at };
        const taken = change.name === undefined ? {} : { name: change.name };
        await db.query(
          `UPDATE ads SET changed_here = $4::jsonb, conflict = coalesce($5::jsonb, conflict), synced = coalesce(synced, '{}'::jsonb) || $6::jsonb
            WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
          [place.subAccountId, place.accountId, ad.id, JSON.stringify(here), conflicts.length > 0 ? JSON.stringify(conflicts) : null, JSON.stringify(taken)],
        );
      }
      if (changed && values['content'] !== undefined && campaign['approval'] === 'approved') await askAgain(context, db, place, row);
      const after = (await adRow(db, place, ad.id)) ?? ad;
      const out = await shownAd(db, place, (await loadRow(db, place, CAMPAIGN, row.id)) ?? row, after, account, await levelsOfAd(db, place, after));
      return context.activity.recorded || conflicts.length > 0 || plans.some((p) => p.conflicts.length > 0) ? out : kept(context, out);
    },
  });

  const publish = recordTool({
    name: 'ads.publish',
    title: 'Publish an ad',
    description:
      "Sends a draft ad to its network, with its Ad set and Ad campaign where they are not there yet, after checking it against the network's rules (each placement needs a creative; a check that fails names it and nothing is sent). The network may review it first (in-review, then active) or reject it with a reason, which shows on the ad with Needs attention and a way to edit it; edit and publish it again. Budgets are spent on the customer's own ad account. An ad waiting for its client's approval is published once approved; one its client rejected goes to the same approvers again, and nothing reaches the network until they approve. An internal agent's publish waits for a person, naming its budget and audience. When the network's answer is lost (no answer in time, its own failure), it may have made the ad, its creative, Ad set or Ad campaign: nothing is sent again on its own. Publishing again looks for it by our key first (reading again a little later, as the network's lists lag) and takes it as made once found; until then it is refused, and Needs attention asks a person to check the network's own ad manager and, if it is not there, to publish again with notAtNetwork.",
    input: z.object({
      id: Id,
      pausedOnly: z.boolean().optional().describe('Require this network to create the ad paused before any publish call.'),
      notAtNetwork: z
        .boolean()
        .optional()
        .describe("Only after an earlier publish lost the network's answer: a person checked the network's own ad manager and it holds no such ad (or the Ad campaign, Ad set or creative named). Publishing then goes on, still looking for it by our key first."),
    }),
    output: Ad,
    tables: ['campaigns', 'ads', 'campaign_approvals', 'ad_campaigns', 'ad_sets'],
    actionClass: 'irreversible',
    undo: { none: 'An ad at its network cannot be taken back; pause it with ads.pause.' },
    includes: ['custom-values.list'],
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    spends: {
      estimate: () => ({ amountMicros: 0, currency: 'USD', description: "Spent on the customer's own ad account at the network, not through the Wallet" }),
    },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const nowMs = context.now();
      const first = await adHere(context, db, place, networks, input.id, true);
      let { campaign, ad } = first;
      const { account } = first;
      if (typeof ad['external_ref'] === 'string' && ad['delivery'] !== 'rejected') return kept(context, await shownAd(db, place, campaign, ad, account, first.levels));
      if (campaign['approval'] === 'requested') throw invalid('id', "This ad is waiting for its client's approval; publish it once it is approved.");
      if (campaign['approval'] === 'rejected') {
        const { row } = await changeRow(context, db, place, CAMPAIGN, campaign, { approval: 'requested', approval_comment: null });
        await askAgain(context, db, place, row);
        context.activity.event({ type: 'marketing.campaign.approval-needed-again', schemaVersion: 1, data: { campaignId: row.id } });
        return shownAd(db, place, row, ad, account, first.levels);
      }
      const network = networks.get(String(account['network']));
      if (!network) throw invalid('id', `${String(account['network'])} is not set up here any more.`);
      if (input.pausedOnly && !network.rules.createsPaused) throw invalid('pausedOnly', 'This ad account is no longer configured to create paused ads. Review the delivery setting before publishing.');
      refuseReadOnly(network, account, 'id');
      const earlier = intentOf(ad['publish_intent']);
      const cleared = input.notAtNetwork === true;
      const pending = cleared ? null : unsureOf(earlier);
      const levels = first.levels ?? plannedLevels(campaign, ad, earlier?.planned ?? undefined);
      const content = effectiveContent(campaign, levels);
      const targeting = targetingOf(levels.set);
      const problems = checkAd(content, network.rules, isoOrNull(levels.set['starts_at']), isoOrNull(levels.set['ends_at']), nowMs, targeting);
      const problem = problems[0];
      if (problem) throw invalid(problem.path, problem.message);
      const audienceRef = await audienceRefOf(db, place, content.audienceId);
      const currency = String(account['currency']);
      content.creatives = await filledCreatives(context, content.creatives);
      askPersonToSpend(
        context,
        `Publishing the ad "${text(campaign['name'])}" on ${String(account['name'])} spends up to ${money(content.budget.amountMicros, currency)} ${content.budget.kind === 'daily' ? 'a day' : 'in all'}, shown to ${content.audienceId === null ? "the network's broad targeting" : 'its custom audience'}; it needs a person's approval.${
          cleared && unsureOf(earlier) !== null ? ` It also says ${network.label} holds nothing an earlier publish of it may have made when its answer was lost, which a person must have checked there.` : ''
        }`,
      );
      const { token, ref } = await connection(context, db, networks, account, 'write');
      const spec = specOf(campaign, { ...content, pageRef: content.pageRef ?? (typeof account['default_page_ref'] === 'string' ? account['default_page_ref'] : null) }, currency, audienceRef, new Date(nowMs).toISOString(), levels, targeting);
      if (network.name === 'google-ads' && spec.leadForm) {
        const { url, key } = await googleLeadDelivery(db, place, account, hookBase);
        spec.leadWebhook = { url, key };
      }
      const busy = 'This ad was sent to its network moments ago; it shows as published once the network answers. Try again in two minutes if it does not.';
      if (!(await claimRow(context, db, place, 'ads', ad.id))) throw invalid('id', busy);
      for (const level of [levels.campaign, levels.set]) {
        if (typeof level['external_ref'] !== 'string' && !(await claimOnAccount(context, db, place, account.id, `ad-level:${level.id}`))) throw invalid('id', 'Another ad of the same Ad set or Ad campaign is being sent to its network now; try again in two minutes.');
      }
      const heldRef = typeof ad['external_ref'] === 'string' ? ad['external_ref'] : null;
      const planned = first.levels === null ? { campaign: levels.campaign.id, set: levels.set.id } : null;
      const askedAt = new Date(nowMs).toISOString();
      const made: AdMade = { ...(earlier?.made ?? {}) };
      await writeIntent(db, place, ad.id, { at: askedAt, state: 'asking', unsure: pending, reason: cleared ? null : (earlier?.reason ?? null), made, planned });
      const answer = await context.outside(async (): Promise<Asked> => {
        const look = (there: { ads: readonly NetworkAd[]; adSets: readonly NetworkAdSet[]; campaigns: readonly NetworkCampaign[] }) => {
          const lostSet = spec.adSet.ref === null ? there.adSets.find((s) => s.key === spec.adSet.key) : undefined;
          const lostCampaign = spec.campaign.ref === null ? there.campaigns.find((c) => c.key === spec.campaign.key) : undefined;
          return {
            lost: there.ads.find((a) => a.key === campaign.id && a.ref !== heldRef),
            lostSet,
            lostCampaign,
            setThere: spec.adSet.ref !== null || lostSet !== undefined,
            campaignThere: spec.campaign.ref !== null || lostCampaign !== undefined,
          };
        };
        let there = await network.ads(token, ref);
        if (!there.ok) return { kind: 'refused', refusal: there, made, still: pending };
        let found = look(there);
        for (let i = 0; pending !== null && !foundAt(pending, found) && i < LAG_RECHECKS; i++) {
          await waitMs(LAG_WAIT_MS);
          const again = await network.ads(token, ref);
          if (!again.ok) return { kind: 'refused', refusal: again, made, still: pending };
          there = again;
          found = look(there);
        }
        const { lost, lostSet, lostCampaign } = found;
        const known: AdMade = {
          ...made,
          ...(lostCampaign === undefined ? {} : { campaignRef: lostCampaign.ref }),
          ...(lostSet === undefined ? {} : { campaignRef: lostSet.campaignRef, adSetRef: lostSet.ref }),
        };
        if (pending !== null && !foundAt(pending, found)) {
          return { kind: 'unsure', step: pending, reason: earlier?.reason ?? 'An earlier publish never said how it ended.', made: known, notFound: true };
        }
        const campaignRef = spec.campaign.ref ?? known.campaignRef ?? null;
        const bidding = there.campaigns.find((c) => c.ref === campaignRef)?.bidding;
        const published = lost === undefined
          ? await network.publish(token, ref, {
              ...spec,
              campaign: { ...spec.campaign, ref: campaignRef, ...(bidding ? { bidding } : {}) },
              adSet: { ...spec.adSet, ref: spec.adSet.ref ?? known.adSetRef ?? null },
              ...(known.creativeRef === undefined ? {} : { creativeRef: known.creativeRef }),
              ...(pending === 'creative' && known.creativeRef === undefined ? { creativeUnsure: true as const } : {}),
            })
          : { ok: true as const, ref: lost.ref, status: lost.status, reason: lost.reason, leadFormRef: lost.leadFormRef, adSetRef: lost.adSetRef, campaignRef: there.adSets.find((s) => s.ref === lost.adSetRef)?.campaignRef ?? lostCampaign?.ref ?? '' };
        if (!published.ok) {
          const now = { ...known, ...(published.made ?? {}) };
          if (published.unsure !== undefined) return { kind: 'unsure', step: published.unsure, reason: published.reason, made: now, notFound: pending === published.unsure };
          return { kind: 'refused', refusal: published, made: now, still: pending === 'creative' && now.creativeRef === undefined ? 'creative' : null };
        }
        const initial = network.rules.createsPaused ? 'paused' : 'active';
        return {
          kind: 'done',
          ...published,
          campaignStatus: there.campaigns.find((c) => c.ref === published.campaignRef)?.status ?? initial,
          setStatus: there.adSets.find((s) => s.ref === published.adSetRef)?.status ?? initial,
        };
      }, { again: 'checks-first' });
      db = dbOf(context);
      ({ campaign, ad } = await adHere(context, db, place, networks, input.id, true));
      const name = text(campaign['name']);
      if (answer.kind === 'unsure') {
        const what = stepWords(answer.step);
        const why = answer.notFound ? `An earlier publish lost ${network.label}'s answer (${answer.reason}), and ${network.label} does not show its ${what} by our key yet.` : answer.reason;
        keepIntent(context, place, ad.id, { at: askedAt, state: 'unsure', unsure: answer.step, reason: answer.reason, made: answer.made, planned }, { raise: { name, label: network.label, step: answer.step, reason: why } });
        throw invalid(
          'id',
          `${network.label} may hold this ad's ${what}: ${why} Nothing is sent again on its own. Publishing again looks for it there first and takes it as made once found; if ${network.label}'s own ad manager shows no such ${what}, publish again with notAtNetwork.`,
        );
      }
      if (answer.kind === 'refused') {
        const keep = Object.keys(answer.made).length > 0 || answer.still !== null || planned !== null;
        keepIntent(
          context,
          place,
          ad.id,
          keep ? { at: askedAt, state: answer.still === null ? 'stopped' : 'unsure', unsure: answer.still, reason: answer.still === null ? answer.refusal.reason : (earlier?.reason ?? answer.refusal.reason), made: answer.made, planned } : null,
          answer.still === null && unsureOf(earlier) !== null ? { resolve: true } : null,
        );
        return refusedBy(context, place, networks, account, answer.refusal, 'id');
      }
      if (first.levels === null) ad = (await ensureLevels(context, db, place, ad, levels)).ad;
      await readWholeNext(db, place, account.id);
      const rejected = answer.status === 'rejected';
      const { row: adAfter } = await changeRow(context, db, place, AD, ad, {
        external_ref: answer.ref,
        delivery: answer.status,
        delivery_reason: answer.reason,
        lead_form_ref: answer.leadFormRef,
      });
      await db.query('UPDATE ads SET synced = $4::jsonb, changed_here = $5::jsonb, conflict = NULL, publish_intent = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        ad.id,
        JSON.stringify({ name: spec.name, status: answer.status, updatedAt: null }),
        '{}',
      ]);
      for (const [kind, row, made, synced] of [
        [AD_CAMPAIGN, levels.campaign, answer.campaignRef, { name: spec.campaign.name, budget: spec.budget, status: answer.campaignStatus, updatedAt: null }],
        [AD_SET, levels.set, answer.adSetRef, { name: spec.adSet.name, endsAt: spec.endsAt, status: answer.setStatus, updatedAt: null }],
      ] as const) {
        const now = (await loadRow(db, place, kind, row.id, true)) ?? row;
        if (typeof now['external_ref'] === 'string' || made === '') continue;
        await changeRow(context, db, place, kind, now, { external_ref: made, delivery: synced.status, delivery_reason: null }, { observed: true });
        await db.query(`UPDATE ${kind.table} SET synced = $4::jsonb, changed_here = '{}' WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, row.id, JSON.stringify(synced)]);
      }
      const { row } = await changeRow(context, db, place, CAMPAIGN, campaign, { status: statusOfDelivery(answer.status), published_at: new Date(nowMs).toISOString() });
      if (makesAdsOf(account) === 'unverified') {
        const held = await loadRow(db, place, AD_ACCOUNT, account.id, true);
        if (held && makesAdsOf(held) === 'unverified') await changeRow(context, db, place, AD_ACCOUNT, held, { makes_ads: 'yes' }, { observed: true });
      }
      if (answer.leadFormRef !== null) {
        await ensureLeadForm(context, db, place, account.id, { id: campaign.id, name: campaign['name'], content: campaign['content'], leadFormRef: answer.leadFormRef });
      }
      if (unsureOf(earlier) !== null) context.activity.event({ type: 'marketing.ad.answer-settled', schemaVersion: 1, data: { campaignId: campaign.id, attentionResolved: unsureKey(campaign.id) } });
      const attentionKey = `ad-rejected:ad:${campaign.id}`;
      context.activity.event({
        type: rejected ? 'marketing.ad.rejected' : 'marketing.ad.published',
        schemaVersion: 1,
        data: {
          campaignId: campaign.id,
          adAccountId: account.id,
          delivery: answer.status,
          ...(rejected
            ? {
                reason: answer.reason,
                attention: {
                  key: attentionKey,
                  kind: 'ad-rejected',
                  title: `${network.label} rejected the ad "${text(campaign['name'])}"`,
                  detail: `${answer.reason ?? 'The network gave no reason.'} Edit the ad and publish it again.`,
                  about: { kind: CAMPAIGN.kind, id: campaign.id },
                  fix: { label: 'Edit the ad', tool: 'ads.update', input: { id: campaign.id }, url: fixPage(context.tenant.subAccountId, `marketing/ads/${campaign.id}`) },
                  right: { module: MARKETING, action: 'edit' },
                },
              }
            : { attentionResolved: attentionKey }),
        },
      });
      return shownAd(db, place, row, (await adRow(db, place, ad.id)) ?? adAfter, account, await levelsOfAd(db, place, adAfter));
    },
  });

  const pause = recordTool({
    name: 'ads.pause',
    title: 'Pause or resume an ad',
    description: "Pauses an ad at its network (paused true, the default) or resumes it (paused false); logged, and undo sends the earlier state back to the network. An internal agent's resume waits for a person. Its Ad set and Ad campaign pause with ad-sets.pause and ad-campaigns.pause.",
    input: z.object({ id: Id, paused: z.boolean().optional() }),
    output: Ad,
    tables: ['campaigns', 'ads'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'money-above-cap', agentsOnly: true, agentsAtRunTime: true },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, paused: false }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const first = await adHere(context, db, place, networks, input.id, true);
      let { campaign, ad } = first;
      const { account } = first;
      const want = input.paused === false ? 'active' : 'paused';
      if (ad['delivery'] === want) return kept(context, await shownAd(db, place, campaign, ad, account, first.levels));
      if (typeof ad['external_ref'] !== 'string' || !['active', 'paused', 'in-review'].includes(String(ad['delivery']))) {
        throw invalid('id', `Only an ad running at its network can be ${want === 'paused' ? 'paused' : 'resumed'}; this one is ${String(ad['delivery'])}.`);
      }
      if (want === 'active') askPersonToSpend(context, `Resuming the ad "${text(campaign['name'])}" spends its budget again; it needs a person's approval.`);
      const { network, token, ref } = await connection(context, db, networks, account, 'write');
      const externalRef = String(ad['external_ref']);
      const answer = await context.outside(() => network.setStatus(token, ref, externalRef, want), { again: 'checks-first' });
      db = dbOf(context);
      ({ campaign, ad } = await adHere(context, db, place, networks, input.id, true));
      if (!answer.ok) return refusedBy(context, place, networks, account, answer, 'id');
      await readWholeNext(db, place, account.id);
      if (ad['delivery'] === want) return kept(context, await shownAd(db, place, campaign, ad, account, await levelsOfAd(db, place, ad)));
      const { row: adAfter } = await changeRow(context, db, place, AD, ad, { delivery: want, delivery_reason: null });
      const { row } = await changeRow(context, db, place, CAMPAIGN, campaign, { status: statusOfDelivery(want) });
      context.activity.event({ type: want === 'paused' ? 'marketing.ad.paused' : 'marketing.ad.resumed', schemaVersion: 1, data: { campaignId: campaign.id, adAccountId: account.id } });
      return shownAd(db, place, row, adAfter, account, await levelsOfAd(db, place, adAfter));
    },
  });

  const list = recordTool({
    name: 'ads.list',
    title: 'List ads',
    description:
      "The Sub-account's ads, made here or in the network's own ad manager, newest first, with their state at the network and their figures over the period (spend, impressions, clicks, CTR, CPC, leads, cost per lead, conversions) as of the last sync. By Ad set, Ad campaign, ad account or delivery. For an outside agent, the ads of networks closed to it are left out and named in closedNetworks; asking for such an ad account is refused.",
    input: z.object({ adSetId: Id.optional(), adCampaignId: Id.optional(), adAccountId: Id.optional(), delivery: Delivery.optional(), ...Period, limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ ads: z.array(Ad), closedNetworks: z.array(z.string()).describe("Networks whose terms close their ad tools to outside agents, whose ads are left out for one.") }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { delivery: 'active' }, { adSetId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.adAccountId !== undefined) await adAccountHere(context, db, place, networks, input.adAccountId);
      if (input.adSetId !== undefined) await adSetHere(context, db, place, networks, input.adSetId);
      const found = await rows<Row & { ad: Row; set: Row | null; level: Row | null }>(
        db,
        `SELECT c.*, to_jsonb(a) AS ad, to_jsonb(s) AS set, to_jsonb(k) AS level FROM campaigns c
           JOIN ads a ON a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.id = c.id
           LEFT JOIN ad_sets s ON s.sub_account_id = a.sub_account_id AND s.account_id = a.account_id AND s.id = a.ad_set_id
           LEFT JOIN ad_campaigns k ON k.sub_account_id = s.sub_account_id AND k.account_id = s.account_id AND k.id = s.ad_campaign_id
          WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.type = 'ad' AND c.deleted_at IS NULL AND ($3::uuid IS NULL OR a.ad_account_id = $3) AND ($4::text IS NULL OR a.delivery = $4)
            AND ($6::uuid IS NULL OR a.ad_set_id = $6) AND ($7::uuid IS NULL OR s.ad_campaign_id = $7)
          ORDER BY coalesce(c.scheduled_at, c.created_at) DESC, c.id DESC LIMIT $5`,
        [place.subAccountId, place.accountId, input.adAccountId ?? null, input.delivery ?? null, input.limit ?? 50, input.adSetId ?? null, input.adCampaignId ?? null],
      );
      const accounts = new Map<string, Row>();
      for (const r of await rows<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId])) accounts.set(r.id, r);
      const shown: (Row & { ad: Row; set: Row | null; level: Row | null })[] = [];
      const closed = new Set<string>();
      for (const r of found) {
        const account = accounts.get(String(r.ad['ad_account_id']));
        if (!account) continue;
        if (closedToCaller(context, networks, account)) {
          closed.add(networks.get(String(account['network']))?.label ?? String(account['network']));
          continue;
        }
        shown.push(r);
      }
      const figures = await figuresBy(db, place, 'ad', shown.map((r) => r.id), input);
      return {
        ads: shown.map((r) => adOut(r, r.ad, accounts.get(String(r.ad['ad_account_id'])), r.set && r.level ? { set: r.set, campaign: r.level } : null, figures.get(r.id) ?? figuresOf(undefined))),
        closedNetworks: [...closed],
      };
    },
  });

  const get = recordTool({
    name: 'ads.get',
    title: 'Read an ad',
    description: "One ad: its settings and its levels', creatives, state at the network with its reason, figures over the period in all and day by day, any setting changed on both sides since the last sync, and its open approval request (who may approve it) or else the last one decided.",
    input: z.object({ id: Id, ...Period }),
    output: Ad.extend({ approvalRequest: ApprovalRequest, days: z.array(DayFigures) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { campaign, ad, account, levels } = await adHere(context, db, place, networks, input.id);
      return { ...(await shownAd(db, place, campaign, ad, account, levels, input)), approvalRequest: await approvalRequestOf(context, db, place, campaign.id), days: await daysOf(db, place, 'ad', ad.id, input) };
    },
  });

  const duplicate = recordTool({
    name: 'ads.duplicate',
    title: 'Duplicate an ad',
    description: 'Copies an ad (its creatives, lead form, tags and notes) as a draft into the same Ad set or another of the same ad account (adSetId), named "<name> (copy)" unless name is given.',
    input: z.object({ id: Id, adSetId: Id.optional(), name: Fields.name.optional() }),
    output: Ad,
    tables: ['campaigns', 'ads', 'ad_campaigns', 'ad_sets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { campaign, account, levels } = await adHere(context, db, place, networks, input.id);
      let into: { set: Row; campaign: Row };
      if (input.adSetId !== undefined) {
        const found = await adSetHere(context, db, place, networks, input.adSetId);
        if (found.account.id !== account.id) throw invalid('adSetId', 'An ad is copied only into an Ad set of the same ad account.');
        into = { set: found.row, campaign: found.campaign };
      } else if (levels !== null) into = levels;
      else {
        const c = adContentOf(campaign);
        const level = await insertAdCampaign(context, db, place, { adAccountId: account.id, name: text(campaign['name']) || 'Ad campaign', objective: c.objective, budget: c.budget });
        into = { campaign: level, set: await insertAdSet(context, db, place, level, { name: text(campaign['name']) || 'Ad set', audienceId: c.audienceId, pageRef: c.pageRef, startsAt: isoOrNull(campaign['scheduled_at']), endsAt: isoOrNull(campaign['ends_at']), targeting: {} }) };
      }
      const name = input.name ?? (input.adSetId === undefined ? `${text(campaign['name'])} (copy)`.slice(0, 200) : text(campaign['name']));
      const made = await copyAd(context, db, place, campaign, into.set, name);
      return adOut(made.campaign, made.ad, account, into, figuresOf(undefined));
    },
  });

  return [create, update, publish, pause, list, get, duplicate];
}
