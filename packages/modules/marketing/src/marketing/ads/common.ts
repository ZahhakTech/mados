// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { biddingOf, cpcBidOf } from '../../ad-bidding.ts';
import { secrets } from '@mados/db';
import { scheduleEvent } from '@mados/engine';
import { Id, customValuesFor, fillMergeFields, invalid, json, mergeFieldsIn, notFound, one, rows, type Place } from '@mados/record-core';
import { fixPage, ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { holdOutsideAgents } from '../../agents.ts';
import { isoOrNull, keepNeedsReconnect, loadRow, text, type ObjectKind, type Row } from '../../objects.ts';
import type { SearchKeyword } from '../../ad-keywords.ts';
import type { AdBudget, AdCreative, AdLeadForm, AdNetwork, AdRules, AdSpec, AdTargeting, Refusal } from '../../providers.ts';
import { MARKETING } from '../common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const AD_TOKEN = 'marketing.ad-token';
export const AD_SYNC_TOOL = 'ad-accounts.sync';
export const AD_SYNC_EVERY_MS = 60 * 60_000;

export const AD_ACCOUNT: ObjectKind = {
  kind: 'ad-account',
  table: 'ad_accounts',
  columns: ['network', 'name', 'external_ref', 'currency', 'time_zone', 'pages', 'default_page_ref', 'status', 'status_reason', 'makes_ads', 'own_credentials', 'connected_by', 'connected_at', 'sync_campaigns', 'dataset_ref'],
  remove: { status: 'disconnected', status_reason: 'The connection was undone.' },
  jsonArrays: ['pages'],
};

export const AD: ObjectKind = {
  kind: 'ad',
  table: 'ads',
  columns: ['ad_account_id', 'ad_set_id', 'external_ref', 'delivery', 'delivery_reason', 'lead_form_ref'],
  remove: { delivery: 'draft' },
};

export interface AdNetworks {
  get(name: string): AdNetwork | undefined;
  all: readonly AdNetwork[];
}

export function adNetworksOf(list: readonly AdNetwork[]): AdNetworks {
  const byName = new Map(list.map((n) => [n.name, n]));
  return { get: (name) => byName.get(name), all: list };
}

const Instant = BoundedOffsetInstant;

export const AdAccount = z.object({
  id: Id,
  network: z.string(),
  networkLabel: z.string(),
  name: z.string(),
  currency: z.string(),
  timeZone: z.string(),
  pages: z.array(z.object({ ref: z.string(), name: z.string() })),
  defaultPageRef: z.string().nullable(),
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: z.string().nullable(),
  makesAds: z
    .enum(['yes', 'unverified', 'no'])
    .describe(
      "What its sign-in may do at the network, as the network said: make ads (yes); read its ads and figures only (no), where publishing or changing an ad is refused before the network is asked; or read them, making ads not shown either way (unverified) until an ad published there shows it.",
    ),
  ownCredentials: z.boolean(),
  syncCampaigns: z.boolean().describe("Campaigns made in the network's own ad manager are brought in."),
  datasetRef: z.string().nullable().describe("The dataset its conversions go to (ad-accounts.datasets); the network's first when null."),
  connectedAt: Instant,
  syncedAt: Instant.nullable(),
});

export function adAccountOut(networks: AdNetworks, row: Row): z.input<typeof AdAccount> {
  const status = row['status'];
  return {
    id: row.id,
    network: String(row['network']),
    networkLabel: networks.get(String(row['network']))?.label ?? String(row['network']),
    name: String(row['name']),
    currency: String(row['currency']),
    timeZone: String(row['time_zone']),
    pages: Array.isArray(row['pages']) ? (row['pages'] as { ref: string; name: string }[]) : [],
    defaultPageRef: typeof row['default_page_ref'] === 'string' ? row['default_page_ref'] : null,
    status: status === 'needs-reconnect' || status === 'disconnected' ? status : 'connected',
    statusReason: typeof row['status_reason'] === 'string' ? row['status_reason'] : null,
    makesAds: makesAdsOf(row),
    ownCredentials: row['own_credentials'] === true,
    syncCampaigns: row['sync_campaigns'] !== false,
    datasetRef: typeof row['dataset_ref'] === 'string' ? row['dataset_ref'] : null,
    connectedAt: isoOrNull(row['connected_at']) ?? new Date(0).toISOString(),
    syncedAt: isoOrNull(row['synced_at']),
  };
}

export type MakesAds = 'yes' | 'unverified' | 'no';

export const makesAdsOf = (row: Row): MakesAds => (row['makes_ads'] === 'no' || row['makes_ads'] === 'yes' ? row['makes_ads'] : 'unverified');

export function makesAdsFrom(rights: readonly string[]): MakesAds | null {
  if (rights.includes('ads')) return 'yes';
  if (rights.includes('ads-read')) return rights.includes('ads-unverified') ? 'unverified' : 'no';
  return null;
}

export function refuseReadOnly(network: AdNetwork, account: Row, path = 'adAccountId'): void {
  if (makesAdsOf(account) !== 'no') return;
  throw new ToolError({
    code: 'invalid_input',
    message: `${String(account['name'])} may only read ads: ${network.label} did not give its sign-in the right to make ads on this ad account, so nothing is sent there. Connect it again and sign in with the right to manage ads on it.`,
    fields: [{ path, message: 'Its sign-in may only read ads.' }],
  });
}

export function holdAdAgents(context: Pick<ToolContext, 'tenant' | 'surface'>, networks: AdNetworks, account: Row): void {
  const network = networks.get(String(account['network']));
  holdOutsideAgents(context, { label: network?.label ?? String(account['network']), closed: network?.closedToOutsideAgents === true, ownCredentials: account['own_credentials'] === true }, 'its ad tools');
}

export async function adAccountHere(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, id: string, lock = false): Promise<Row> {
  const row = await loadRow(db, place, AD_ACCOUNT, id, lock);
  if (!row) throw notFound();
  holdAdAgents(context, networks, row);
  return row;
}

export async function connectedAdAccounts(context: Pick<ToolContext, 'tenant' | 'surface'>, db: ClientBase, place: Place, networks: AdNetworks, lock = false): Promise<Row[]> {
  const found = await rows<Row>(db, `SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2 AND status = 'connected' ORDER BY connected_at, id ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId]);
  return found.filter((account) => !closedToCaller(context, networks, account));
}

export function closedToCaller(context: Pick<ToolContext, 'tenant' | 'surface'>, networks: AdNetworks, account: Row): boolean {
  try {
    holdAdAgents(context, networks, account);
    return false;
  } catch {
    return true;
  }
}

export async function connection(context: Pick<ToolContext, 'tenant' | 'surface'> | null, db: ClientBase, networks: AdNetworks, account: Row, use: 'read' | 'write' = 'read'): Promise<{ network: AdNetwork; token: string; ref: string }> {
  if (context !== null) holdAdAgents(context, networks, account);
  const network = networks.get(String(account['network']));
  if (!network) throw invalid('adAccountId', `${String(account['network'])} is not set up here any more.`);
  if (use === 'write') refuseReadOnly(network, account);
  const secretId = account['token_secret_id'];
  const token = account['status'] === 'connected' && typeof secretId === 'string' ? await secrets.get(db, secretId, AD_TOKEN) : null;
  if (token === null) {
    throw new ToolError({
      code: 'invalid_input',
      message: `${String(account['name'])} needs to reconnect before anything goes to ${network.label}.`,
      fields: [{ path: 'adAccountId', message: 'It needs to reconnect.' }],
      waitsFor: { kind: AD_ACCOUNT.kind, id: account.id },
    });
  }
  return { network, token, ref: String(account['external_ref']) };
}

export const reconnectKey = (id: string) => `ad-account-reconnect:ad-account:${id}`;

const CLAIM_HOLDS = "interval '2 minutes'";

const CLAIMED = { ads: 'publishing_at', ad_audiences: 'sending_at' } as const;

export async function claimRow(context: ToolContext, db: ClientBase, place: Place, table: keyof typeof CLAIMED, id: string): Promise<boolean> {
  const column = CLAIMED[table];
  const taken = await rows<{ at: string }>(
    db,
    `UPDATE ${table} SET ${column} = clock_timestamp() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND (${column} IS NULL OR ${column} < clock_timestamp() - ${CLAIM_HOLDS}) RETURNING ${column}::text AS at`,
    [place.subAccountId, place.accountId, id],
  );
  const at = taken[0]?.at;
  if (at === undefined) return false;
  context.keep(async (tx) => {
    await tx.query(`UPDATE ${table} SET ${column} = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND ${column} = $4::timestamptz`, [place.subAccountId, place.accountId, id, at]);
  });
  return true;
}

export async function claimOnAccount(context: ToolContext, db: ClientBase, place: Place, adAccountId: string, key: string): Promise<boolean> {
  const taken = await rows<{ at: string }>(
    db,
    `UPDATE ad_accounts SET claimed_at = (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM jsonb_each_text(claimed_at) AS held (k, v) WHERE v::timestamptz >= clock_timestamp() - ${CLAIM_HOLDS}) || jsonb_build_object($4::text, clock_timestamp()::text)
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND coalesce((claimed_at ->> $4::text)::timestamptz < clock_timestamp() - ${CLAIM_HOLDS}, true)
      RETURNING claimed_at ->> $4::text AS at`,
    [place.subAccountId, place.accountId, adAccountId, key],
  );
  const at = taken[0]?.at;
  if (at === undefined) return false;
  context.keep(async (tx) => {
    await tx.query('UPDATE ad_accounts SET claimed_at = claimed_at - $4::text WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND claimed_at ->> $4::text = $5', [place.subAccountId, place.accountId, adAccountId, key, at]);
  });
  return true;
}

export const AD_ACCESS_TAKEN_BACK = 'ad-accounts.access-taken-back';

export function adAccountRevoked(context: ToolContext, place: Place, networks: AdNetworks, account: Row, reason: string): void {
  const network = networks.get(String(account['network']));
  const label = network?.label ?? String(account['network']);
  keepNeedsReconnect(context, place, AD_ACCOUNT, account, {
    reason,
    action: AD_ACCESS_TAKEN_BACK,
    why: (after) => `${label} took back our access to ${String(after['name'])}: ${reason}`,
    events: (after) => {
      const name = String(after['name']);
      return [
        {
          type: 'marketing.ad-account.needs-reconnect',
          schemaVersion: 1,
          data: json({
            adAccountId: after.id,
            reason,
            attention: {
              key: reconnectKey(after.id),
              kind: 'ad-account-reconnect',
              title: `${name} needs to reconnect`,
              detail: `${reason} Its ads' figures stop updating, and nothing goes to ${label} until an Admin signs in again.`,
              about: { kind: AD_ACCOUNT.kind, id: after.id },
                fix: { label: 'Reconnect', tool: 'ad-accounts.connect', input: { network: String(after['network']) }, url: fixPage(context.tenant.subAccountId, 'settings/ad-accounts') },
              right: { module: MARKETING, action: 'manage-settings' },
            },
          }),
        },
      ];
    },
  });
}

export function refusedBy(context: ToolContext, place: Place, networks: AdNetworks, account: Row, answer: Refusal, path: string): never {
  const network = networks.get(String(account['network']));
  if (answer.revoked) {
    adAccountRevoked(context, place, networks, account, answer.reason);
    throw new ToolError({ code: 'invalid_input', message: `${network?.label ?? 'The network'} took back our access to ${String(account['name'])}: ${answer.reason} An Admin must connect it again.`, fields: [{ path, message: answer.reason }], waitsFor: { kind: AD_ACCOUNT.kind, id: account.id } });
  }
  throw invalid(path, `${network?.label ?? 'The network'} refused: ${answer.reason}`);
}

export async function readWholeNext(db: ClientBase, place: Place, adAccountId: string): Promise<void> {
  await db.query('UPDATE ad_accounts SET levels_read_at = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, adAccountId]);
}

export async function keepAdSync(db: ClientBase, context: ToolContext, adAccountId: string, at?: number): Promise<void> {
  const now = context.now();
  await scheduleEvent(db, { key: `${AD_SYNC_TOOL}:${adAccountId}`, type: 'ad-accounts.sync-due', data: { adAccountId }, at: new Date(at ?? now + AD_SYNC_EVERY_MS), now, tool: AD_SYNC_TOOL });
}

export const Budget = z.object({
  kind: z.enum(['daily', 'lifetime']),
  amountMicros: z.number().int().positive().max(1e15).describe("In micros of the ad account's currency: 20,000,000 is 20."),
});

export const Creative = z.object({
  headline: z.string().max(500),
  text: z.string().max(5_000),
  mediaUrl: z.url().max(2_000).nullable().optional(),
  link: z.url().max(2_000).nullable().optional(),
  callToAction: z.string().max(60).nullable().optional(),
  moreHeadlines: z.array(z.string().max(500)).max(20).optional().describe("More headlines the network mixes with the first, where its rules take them (Google's search ads need 3 in all)."),
  moreTexts: z.array(z.string().max(5_000)).max(10).optional().describe('More texts the network mixes with the first, where its rules take them (Google: 2 to 4 in all).'),
  descriptions: z.array(z.string().max(1_000)).max(10).optional().describe("Descriptions beside the headlines (Meta's link description), where its rules take them."),
  cards: z
    .array(z.object({ mediaUrl: z.url().max(2_000).nullable().optional(), headline: z.string().max(500), description: z.string().max(1_000).nullable().optional(), link: z.url().max(2_000).nullable().optional() }))
    .max(10)
    .optional()
    .describe("A carousel: its cards in order, each a picture with its own headline, description and link, where the network's rules take one; a single picture when absent."),
});

export const LeadForm = z.object({
  name: z.string().trim().min(1).max(200),
  businessName: z.string().trim().min(1).max(25).optional(),
  callToAction: z.object({ type: z.string().trim().min(1).max(50), description: z.string().trim().min(1).max(30) }).optional(),
  questions: z.array(z.string().trim().min(1).max(200)).min(1).max(20).describe('Such as full_name, email, phone_number, or a question of your own.'),
  consentWording: z.string().max(2_000).nullable().optional().describe('Marketing consent wording the form shows; an answer that accepts it is recorded in the consent ledger.'),
  formType: z.enum(['more-volume', 'higher-intent']).optional().describe('higher-intent adds a step where the person reviews their answers before sending.'),
  greeting: z.object({ headline: z.string().trim().min(1).max(60), description: z.string().max(2_000) }).nullable().optional(),
  privacyPolicy: z.object({ url: z.url().max(2_000), linkText: z.string().trim().max(70).nullable().optional() }).nullable().optional().describe("The business's privacy policy; the ad's link when absent."),
  thankYou: z
    .object({
      headline: z.string().trim().min(1).max(60),
      description: z.string().max(2_000),
      callToAction: z.enum(['view-website', 'call-business', 'download']),
      buttonText: z.string().trim().min(1).max(60),
      link: z.string().max(2_000).nullable().optional().describe('The website or download address, or the phone number to call.'),
    })
    .nullable()
    .optional(),
});

export function leadFormOf(given: z.infer<typeof LeadForm> | null | undefined): AdLeadForm | null {
  if (!given) return null;
  const out: AdLeadForm = { name: given.name, questions: [...given.questions], consentWording: given.consentWording ?? null };
  if (given.businessName !== undefined) out.businessName = given.businessName;
  if (given.callToAction !== undefined) out.callToAction = given.callToAction;
  if (given.formType !== undefined) out.formType = given.formType;
  if (given.greeting !== undefined) out.greeting = given.greeting;
  if (given.privacyPolicy !== undefined) out.privacyPolicy = given.privacyPolicy === null ? null : { url: given.privacyPolicy.url, linkText: given.privacyPolicy.linkText ?? null };
  if (given.thankYou !== undefined) out.thankYou = given.thankYou === null ? null : { ...given.thankYou, link: given.thankYou.link ?? null };
  return out;
}

export interface AdContent {
  adAccountId: string;
  objective: string;
  pageRef: string | null;
  budget: { kind: 'daily' | 'lifetime'; amountMicros: number };
  audienceId: string | null;
  creatives: Record<string, AdCreative>;
  leadForm: AdLeadForm | null;
  leadFormRef?: string | null;
}

export function adContentOf(row: Row): AdContent {
  const c = (row['content'] ?? {}) as Record<string, unknown>;
  const budget = (c['budget'] ?? {}) as Record<string, unknown>;
  const creatives = (c['creatives'] ?? {}) as Record<string, Record<string, unknown>>;
  const form = c['leadForm'] as Record<string, unknown> | null | undefined;
  return {
    adAccountId: text(c['adAccountId']),
    objective: text(c['objective']),
    pageRef: typeof c['pageRef'] === 'string' ? c['pageRef'] : null,
    budget: { kind: budget['kind'] === 'lifetime' ? 'lifetime' : 'daily', amountMicros: Number(budget['amountMicros'] ?? 0) },
    audienceId: typeof c['audienceId'] === 'string' ? c['audienceId'] : null,
    creatives: Object.fromEntries(
      Object.entries(creatives).map(([placement, v]) => [
        placement,
        {
          headline: text(v['headline']),
          text: text(v['text']),
          mediaUrl: typeof v['mediaUrl'] === 'string' ? v['mediaUrl'] : null,
          link: typeof v['link'] === 'string' ? v['link'] : null,
          callToAction: typeof v['callToAction'] === 'string' ? v['callToAction'] : null,
          ...(Array.isArray(v['moreHeadlines']) ? { moreHeadlines: (v['moreHeadlines'] as unknown[]).map(String) } : {}),
          ...(Array.isArray(v['moreTexts']) ? { moreTexts: (v['moreTexts'] as unknown[]).map(String) } : {}),
          ...(Array.isArray(v['descriptions']) ? { descriptions: (v['descriptions'] as unknown[]).map(String) } : {}),
          ...(Array.isArray(v['cards'])
            ? {
                cards: (v['cards'] as Record<string, unknown>[]).map((k) => ({
                  mediaUrl: typeof k['mediaUrl'] === 'string' ? k['mediaUrl'] : null,
                  headline: text(k['headline']),
                  description: typeof k['description'] === 'string' ? k['description'] : null,
                  link: typeof k['link'] === 'string' ? k['link'] : null,
                })),
              }
            : {}),
        },
      ]),
    ),
    leadForm: form && typeof form === 'object' ? storedLeadForm(form) : null,
    ...(typeof c['leadFormRef'] === 'string' ? { leadFormRef: c['leadFormRef'] } : {}),
  };
}

function storedLeadForm(form: Record<string, unknown>): AdLeadForm {
  const out: AdLeadForm = { name: text(form['name']), questions: Array.isArray(form['questions']) ? (form['questions'] as unknown[]).map(String) : [], consentWording: typeof form['consentWording'] === 'string' ? form['consentWording'] : null };
  if (form['formType'] === 'higher-intent' || form['formType'] === 'more-volume') out.formType = form['formType'];
  if (typeof form['businessName'] === 'string') out.businessName = form['businessName'];
  if (form['callToAction'] !== undefined) out.callToAction = form['callToAction'] as NonNullable<AdLeadForm['callToAction']>;
  if (form['greeting'] !== undefined) out.greeting = form['greeting'] as Exclude<AdLeadForm['greeting'], undefined>;
  if (form['privacyPolicy'] !== undefined) out.privacyPolicy = form['privacyPolicy'] as Exclude<AdLeadForm['privacyPolicy'], undefined>;
  if (form['thankYou'] !== undefined) out.thankYou = form['thankYou'] as Exclude<AdLeadForm['thankYou'], undefined>;
  return out;
}

export function checkAd(content: AdContent, rules: AdRules, startsAt: string | null, endsAt: string | null, now: number, targeting?: AdTargeting): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  if (!rules.objectives.includes(content.objective)) out.push({ path: 'objective', message: `The network takes the objectives ${rules.objectives.join(', ')}.` });
  for (const placement of rules.placements) {
    const creative = content.creatives[placement];
    if (!creative || creative.headline.trim() === '' || creative.text.trim() === '') {
      out.push({ path: `creatives.${placement}`, message: `The ${placement} placement has no creative: give it a headline and text.` });
      continue;
    }
    if (creative.headline.length > rules.maxHeadline) out.push({ path: `creatives.${placement}.headline`, message: `The ${placement} headline is ${creative.headline.length} characters; the network takes ${rules.maxHeadline}.` });
    if (creative.text.length > rules.maxText) out.push({ path: `creatives.${placement}.text`, message: `The ${placement} text is ${creative.text.length} characters; the network takes ${rules.maxText}.` });
    for (const [field, more, limits, max] of [
      ['moreHeadlines', creative.moreHeadlines ?? [], rules.headlines ?? { min: 1, max: 1 }, rules.maxHeadline],
      ['moreTexts', creative.moreTexts ?? [], rules.texts ?? { min: 1, max: 1 }, rules.maxText],
    ] as const) {
      const count = 1 + more.filter((m) => m.trim() !== '').length;
      const what = field === 'moreHeadlines' ? 'headlines' : 'texts';
      if (count < limits.min) out.push({ path: `creatives.${placement}.${field}`, message: `The ${placement} creative has ${count} ${what}; the network needs ${limits.min}.` });
      if (count > limits.max) out.push({ path: `creatives.${placement}.${field}`, message: `The ${placement} creative has ${count} ${what}; the network takes ${limits.max}.` });
      more.forEach((m, i) => {
        if (m.length > max) out.push({ path: `creatives.${placement}.${field}.${i}`, message: `That one is ${m.length} characters; the network takes ${max}.` });
      });
    }
    if (rules.needsLink === true && (creative.link ?? '') === '') out.push({ path: `creatives.${placement}.link`, message: `The ${placement} creative needs a link: where the ad sends people.` });
    const descriptions = (creative.descriptions ?? []).filter((d) => d.trim() !== '');
    if (descriptions.length > 0 && rules.descriptions === undefined) out.push({ path: `creatives.${placement}.descriptions`, message: 'The network takes no descriptions; leave them out.' });
    if (rules.descriptions !== undefined) {
      const limits = rules.descriptions;
      if (descriptions.length < limits.min) out.push({ path: `creatives.${placement}.descriptions`, message: `The ${placement} creative has ${descriptions.length} descriptions; the network needs ${limits.min}.` });
      if (descriptions.length > limits.max) out.push({ path: `creatives.${placement}.descriptions`, message: `The ${placement} creative has ${descriptions.length} descriptions; the network takes ${limits.max}.` });
      (creative.descriptions ?? []).forEach((d, i) => {
        if (d.length > limits.maxLength) out.push({ path: `creatives.${placement}.descriptions.${i}`, message: `That one is ${d.length} characters; the network takes ${limits.maxLength}.` });
      });
    }
    const cards = creative.cards ?? [];
    if (cards.length > 0) {
      if (rules.carousel === undefined) out.push({ path: `creatives.${placement}.cards`, message: 'The network takes no carousel; give one picture.' });
      else if (cards.length < rules.carousel.min || cards.length > rules.carousel.max) out.push({ path: `creatives.${placement}.cards`, message: `A carousel there takes ${rules.carousel.min} to ${rules.carousel.max} cards; this one has ${cards.length}.` });
      cards.forEach((card, i) => {
        if (card.headline.length > rules.maxHeadline) out.push({ path: `creatives.${placement}.cards.${i}.headline`, message: `The card's headline is ${card.headline.length} characters; the network takes ${rules.maxHeadline}.` });
        if (card.mediaUrl === null) out.push({ path: `creatives.${placement}.cards.${i}.mediaUrl`, message: 'Each card needs a picture.' });
      });
    }
    if (rules.callsToAction !== undefined && creative.callToAction !== null && !rules.callsToAction.includes(creative.callToAction)) out.push({ path: `creatives.${placement}.callToAction`, message: `The network takes the calls to action ${rules.callsToAction.join(', ')}.` });
  }
  if (content.budget.kind === 'daily' && content.budget.amountMicros < rules.minDailyBudgetMicros) out.push({ path: 'budget.amountMicros', message: `The daily budget is below the network's least of ${rules.minDailyBudgetMicros / 1_000_000}.` });
  if (rules.leadObjectives.includes(content.objective) && content.leadForm === null && (content.leadFormRef ?? null) === null) out.push({ path: 'leadForm', message: `The ${content.objective} objective needs a lead form: make one, or name one of the page's (leadFormRef).` });
  if (startsAt === null) out.push({ path: 'startsAt', message: 'The ad needs a start date.' });
  if (endsAt !== null && startsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt)) out.push({ path: 'endsAt', message: 'The ad ends before it starts.' });
  if (endsAt !== null && Date.parse(endsAt) <= now) out.push({ path: 'endsAt', message: 'The end date has passed.' });
  if (content.budget.kind === 'lifetime' && endsAt === null) out.push({ path: 'endsAt', message: 'A lifetime budget needs an end date.' });
  if (rules.needsCountries === true && (targeting?.countries ?? []).length === 0) out.push({ path: 'targeting.countries', message: 'Its Ad set needs at least one country to reach.' });
  return out;
}

export async function filledCreatives(context: ToolContext, creatives: Record<string, AdCreative>): Promise<Record<string, AdCreative>> {
  const texts: string[] = [];
  for (const c of Object.values(creatives)) {
    for (const t of [c.headline, c.text].concat(c.moreHeadlines ?? [], c.moreTexts ?? [], c.descriptions ?? [])) texts.push(t);
    for (const card of c.cards ?? []) texts.push(card.headline, card.description ?? '');
  }
  const used = mergeFieldsIn(texts.join('\n'));
  if (used.length === 0) return creatives;
  const value = await customValuesFor(context, used);
  const unknown = used.find((field) => value(field) === undefined);
  if (unknown !== undefined) throw invalid('creatives', `{{ ${unknown} }} fills nothing in an ad, which everyone sees: use the Sub-account's custom values instead.`);
  const fill = (t: string) => fillMergeFields(t, value);
  return Object.fromEntries(
    Object.entries(creatives).map(([placement, c]) => [
      placement,
      {
        ...c,
        headline: fill(c.headline),
        text: fill(c.text),
        ...(c.moreHeadlines === undefined ? {} : { moreHeadlines: c.moreHeadlines.map(fill) }),
        ...(c.moreTexts === undefined ? {} : { moreTexts: c.moreTexts.map(fill) }),
        ...(c.descriptions === undefined ? {} : { descriptions: c.descriptions.map(fill) }),
        ...(c.cards === undefined ? {} : { cards: c.cards.map((k) => ({ ...k, headline: fill(k.headline), description: k.description === null ? null : fill(k.description) })) }),
      },
    ]),
  );
}

export const campaignKeywords = (row: Row): SearchKeyword[] => Array.isArray(row['negative_keywords']) ? row['negative_keywords'] as SearchKeyword[] : [];

export function specOf(campaign: Row, content: AdContent, currency: string, audienceRef: string | null, nowIso: string, levels: { campaign: Row; set: Row }, targeting: AdTargeting): AdSpec {
  const budget: AdBudget = { ...content.budget, currency };
  const cpcBidMicros = cpcBidOf(levels.set);
  const starts = isoOrNull(levels.set['starts_at']) ?? isoOrNull(campaign['scheduled_at']);
  const ref = (row: Row) => (typeof row['external_ref'] === 'string' ? row['external_ref'] : null);
  return {
    key: campaign.id,
    name: text(campaign['name']) || 'Ad',
    objective: content.objective,
    pageRef: content.pageRef,
    budget,
    startsAt: starts !== null && Date.parse(starts) > Date.parse(nowIso) ? starts : nowIso,
    endsAt: isoOrNull(levels.set['ends_at']),
    audienceRef,
    creatives: content.creatives,
    leadForm: content.leadForm,
    campaign: { ...(levels.campaign['bidding'] ? { bidding: biddingOf(levels.campaign) } : {}), negativeKeywords: campaignKeywords(levels.campaign), key: levels.campaign.id, ref: ref(levels.campaign), name: text(levels.campaign['name']) || 'Ad campaign' },
    adSet: { ...(cpcBidMicros === null ? {} : { cpcBidMicros }), key: levels.set.id, ref: ref(levels.set), name: text(levels.set['name']) || 'Ad set' },
    targeting,
    leadFormRef: content.leadFormRef ?? null,
    budgetAt: levels.campaign['budget_at'] === 'ad-set' ? 'ad-set' : 'campaign',
    shareBudget: levels.campaign['share_budget'] === true,
    specialAdCategories: Array.isArray(levels.campaign['special_ad_categories']) ? (levels.campaign['special_ad_categories'] as string[]) : [],
    instagramRef: typeof levels.set['instagram_ref'] === 'string' ? levels.set['instagram_ref'] : null,
    conversionLocation: typeof levels.set['conversion_location'] === 'string' ? levels.set['conversion_location'] : null,
    placements: Array.isArray(levels.set['placements']) ? (levels.set['placements'] as string[]) : null,
  };
}

export function statusOfDelivery(delivery: string): string {
  return delivery === 'rejected' ? 'failed' : delivery === 'paused' ? 'paused' : delivery === 'draft' ? 'draft' : 'published';
}

export async function adRow(db: ClientBase, place: Place, id: string, lock = false): Promise<Row | undefined> {
  return one<Row>(db, `SELECT * FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id]);
}
