// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import {
  CAMPAIGN_USE_CASES,
  CAMPAIGN_VETTING_ITEM,
  STARTERS,
  startingWording,
  UNOFFERED,
  UNOFFERED_USE_CASES,
  USE_CASES,
  campaignMonthItem,
  campaignMonthTier,
  campaignProblem,
  campaignStatus,
  numbersAllowed,
  storedStatus,
  useCaseRefusal,
  withBusinessName,
  type CampaignPolicies,
  type CampaignStanding,
  type CampaignStatus,
  type CampaignText,
  type CampaignUseCase,
} from '../campaigns.ts';
import type { CampaignLimit, ReviewAnswer, ReviewProblem } from '../carrier.ts';
import { PHONE_VIEW, PRICES, SETTINGS, charge, event, heldReservation, here, invalid, money, notFound, phoneTool, shownTo, type Deps } from '../common.ts';
import { NUMBER, numbersOf, type NumberData, type NumberObj } from '../numbers.ts';
import { Campaign, CampaignUseCase as UseCaseName, Id, ListPage, Money, MonthTier } from '../schemas.ts';
import { CARRIER_AGAIN, insert, list, load, newestPage, save, type Obj, type Where } from '../store.ts';
import { carrierAccountOf, fromCarrierAccount } from './numbers.ts';
import { askId, reviewOf, type Reviewed } from './registrations.ts';
import type { BrandData } from '../brands.ts';
import type { ClientBase } from 'pg';

export interface CampaignData extends Reviewed, CampaignText, CampaignPolicies, CampaignStanding {
  brandId: string;
  problems?: ReviewProblem[];
  limits?: CampaignLimit[];
  filings?: number;
  vettingHold?: { reservationId: string; filing: number } | null;
}

const filingsOf = (d: CampaignData): number => d.filings ?? (d.ref === null ? 0 : 1);

export const filingKey = (id: string, n: number): string => (n <= 1 ? `a2p-campaign:${id}` : `a2p-campaign:${id}:filing-${n}`);

const VETTING_HOLD_DAYS = 30;

const VETTING = { item: CAMPAIGN_VETTING_ITEM, units: 1, holdDays: VETTING_HOLD_DAYS } as const;

const FILED: ReadonlySet<CampaignStatus> = new Set(['pending', 'approved', 'rejected', 'suspended', 'expired']);

const LIVE: ReadonlySet<CampaignStatus> = new Set(['pending', 'approved', 'suspended']);

type Given<T> = { [K in keyof T]?: T[K] | undefined };

function policiesOf(given: Given<CampaignPolicies>, base: CampaignPolicies | null): CampaignPolicies {
  const privacyPolicyUrl = (given.privacyPolicyUrl ?? base?.privacyPolicyUrl ?? '').trim();
  const termsUrl = (given.termsUrl ?? base?.termsUrl ?? '').trim();
  const ageGated = given.ageGated ?? base?.ageGated ?? false;
  const directLending = given.directLending ?? base?.directLending ?? false;
  const optInKeywords = (given.optInKeywords ?? base?.optInKeywords ?? []).map((k) => k.trim().toUpperCase()).filter((k) => k !== '');
  const optInMessage = (given.optInMessage ?? base?.optInMessage ?? '').trim();
  return {
    ...(privacyPolicyUrl === '' ? {} : { privacyPolicyUrl }),
    ...(termsUrl === '' ? {} : { termsUrl }),
    ...(ageGated ? { ageGated } : {}),
    ...(directLending ? { directLending } : {}),
    ...(optInKeywords.length === 0 ? {} : { optInKeywords }),
    ...(optInKeywords.length === 0 || optInMessage === '' ? {} : { optInMessage }),
  };
}

function withoutPolicies(d: CampaignData): CampaignData {
  const rest: CampaignData = { ...d };
  delete rest.privacyPolicyUrl;
  delete rest.termsUrl;
  delete rest.ageGated;
  delete rest.directLending;
  delete rest.optInKeywords;
  delete rest.optInMessage;
  return rest;
}

const PolicyInput = {
  privacyPolicyUrl: z.string().max(2048).optional().describe("A public https link to the business's privacy policy: every campaign filed needs one."),
  termsUrl: z.string().max(2048).optional().describe("A public https link to the business's terms and conditions: every campaign filed needs one."),
  ageGated: z.boolean().optional().describe('Whether its texts are about age-gated content, such as alcohol or tobacco.'),
  directLending: z.boolean().optional().describe('Whether its texts are about direct lending or loan arrangements.'),
  optInKeywords: z.array(z.string().max(255)).max(20).optional().describe('Words people text to opt in, such as JOIN, when they can: filed with optInMessage. An empty list removes them.'),
  optInMessage: z.string().max(320).optional().describe('The reply someone gets when they text an opt-in keyword (20 to 320 characters), naming the business and how to opt out.'),
};

export type FeeGuide = (item: string) => z.output<typeof Money> | null;

export function feeGuide(deps: Deps): FeeGuide {
  return (item) => {
    if (deps.guidePrice === undefined) return null;
    try {
      return money(deps.guidePrice(item, 1));
    } catch {
      return null;
    }
  };
}

export function campaignWith(c: Obj<CampaignData>, numbers: readonly NumberObj[], brand: Pick<BrandData, 'type'> | null, guide: FeeGuide) {
  const type = brand?.type ?? 'standard';
  const tier = campaignMonthTier(type, c.data.useCase);
  const monthItem = campaignMonthItem(type, c.data.useCase);
  return {
    id: c.id,
    brandId: c.data.brandId,
    useCase: c.data.useCase,
    description: c.data.description,
    samples: c.data.samples,
    optIn: c.data.optIn,
    optOutReply: c.data.optOutReply,
    helpReply: c.data.helpReply,
    privacyPolicyUrl: c.data.privacyPolicyUrl ?? null,
    termsUrl: c.data.termsUrl ?? null,
    ageGated: c.data.ageGated === true,
    directLending: c.data.directLending === true,
    optInKeywords: c.data.optInKeywords ?? [],
    optInMessage: c.data.optInMessage ?? null,
    status: campaignStatus(c.data),
    rejectionReason: c.data.rejectionReason,
    rejectedField: c.data.rejectedField,
    numberIds: numbers.filter((n) => n.data.campaignId === c.id).map((n) => n.id),
    numberRegistrations: numbers
      .filter((n) => n.data.campaignId === c.id)
      .map((n) => {
        const r = n.data.registration?.campaignId === c.id ? n.data.registration : null;
        return { numberId: n.id, status: r?.status ?? ('registered' as const), reason: r?.reason ?? null };
      }),
    problems: c.data.problems ?? [],
    limits: c.data.limits ?? [],
    filings: filingsOf(c.data),
    maxNumbers: numbersAllowed(type),
    fees: { vettingItem: CAMPAIGN_VETTING_ITEM, vetting: guide(CAMPAIGN_VETTING_ITEM), monthItem, month: guide(monthItem), monthTier: tier },
  };
}

export async function campaignsOut(db: ClientBase, where: Where, guide: FeeGuide, campaigns: readonly Obj<CampaignData>[], numbers?: readonly NumberObj[]) {
  const theirs = numbers ?? (campaigns.length === 0 ? [] : await numbersOf(db, where));
  const brands = new Map<string, Obj<BrandData> | null>();
  const out = [];
  for (const c of campaigns) {
    if (!brands.has(c.data.brandId)) brands.set(c.data.brandId, await load<BrandData>(db, where, 'brand', c.data.brandId, { trash: true }));
    out.push(campaignWith(c, theirs, brands.get(c.data.brandId)?.data ?? null, guide));
  }
  return out;
}

async function campaignOut(db: ClientBase, where: Where, guide: FeeGuide, c: Obj<CampaignData>) {
  const [out] = await campaignsOut(db, where, guide, [c]);
  if (out === undefined) throw new Error('a campaign answers itself');
  return out;
}

function knownUseCase(useCase: string): CampaignUseCase {
  if (!(CAMPAIGN_USE_CASES as readonly string[]).includes(useCase)) throw invalid('useCase', `There is no use case "${useCase}". Choose one a2p-campaigns.use-cases offers.`);
  return useCase as CampaignUseCase;
}

function textOf(given: Given<CampaignText> & { starter?: string | undefined }, base: CampaignText | null, name: string): CampaignText {
  let start: CampaignText | undefined;
  if (given.starter !== undefined) {
    const starter = Object.hasOwn(STARTERS, given.starter) ? STARTERS[given.starter] : undefined;
    if (!starter) throw invalid('starter', `There is no starter "${given.starter}". Choose ${Object.keys(STARTERS).join(', ')}.`);
    start = withBusinessName(starter, name);
  }
  return {
    useCase: given.useCase ?? base?.useCase ?? start?.useCase ?? '',
    description: given.description ?? base?.description ?? start?.description ?? '',
    samples: given.samples ?? base?.samples ?? start?.samples ?? [],
    optIn: given.optIn ?? base?.optIn ?? start?.optIn ?? '',
    optOutReply: given.optOutReply ?? base?.optOutReply ?? start?.optOutReply ?? '',
    helpReply: given.helpReply ?? base?.helpReply ?? start?.helpReply ?? '',
  };
}

async function readyToFile(db: ClientBase, where: Where, brand: Obj<BrandData>, fields: CampaignText & CampaignPolicies, self: string | null): Promise<void> {
  if (brand.data.status !== 'approved') throw invalid('brandId', `The brand is ${brand.data.status}; it must be approved before a campaign can be submitted.`);
  for (const field of ['useCase', 'description', 'samples', 'optIn', 'optOutReply', 'helpReply'] as const) {
    const value = fields[field];
    if ((Array.isArray(value) && value.length === 0) || value === '') throw invalid(field, `A campaign needs ${field} before it is submitted; start from a starter or fill it in.`);
  }
  knownUseCase(fields.useCase);
  const problem = campaignProblem(fields);
  if (problem !== null) throw invalid(problem.field, problem.message);
  if (brand.data.type === 'sole-proprietor') {
    const live = (await list<CampaignData>(db, where, 'campaign')).find((c) => c.id !== self && c.data.brandId === brand.id && LIVE.has(campaignStatus(c.data)));
    if (live) throw invalid('brandId', 'A sole proprietor brand registers one campaign; delete the one it has to register another.');
  }
}

interface Replacing {
  ref: string;
  inPlaceOnly: boolean;
}

const filingOf = (brand: Obj<BrandData>, fields: CampaignText & CampaignPolicies, replaces: Replacing | null) => ({
  brandId: brand.id,
  brandRef: brand.data.ref,
  carrierGroup: brand.data.carrierGroup,
  brandType: brand.data.type,
  ...fields,
  ...(replaces === null ? {} : { replaces: replaces.ref, ...(replaces.inPlaceOnly ? { inPlaceOnly: true } : {}) }),
});

const filed = (data: CampaignData, answer: ReviewAnswer, hold: { id: string } | null, refusedFor: string | null): CampaignData => {
  const refused = answer.status === 'rejected' && refusedFor !== null;
  return {
    ...data,
    ...reviewOf(answer),
    ...(refused ? { ref: refusedFor } : {}),
    ...storedStatus(answer.status),
    problems: [],
    limits: [],
    filings: filingsOf(data) + 1,
    vettingHold: hold === null ? null : { reservationId: hold.id, filing: filingsOf(data) + 1 },
  };
};

const vettingHoldOf = (held: { id: string } | null, answer: ReviewAnswer, anew: boolean): { id: string } | null => (anew && answer.status === 'pending' ? held : null);

function chargeVetting(context: ToolContext, key: string, held: { id: string } | null, answer: ReviewAnswer, anew: boolean): void {
  charge(context, key, { item: CAMPAIGN_VETTING_ITEM, quantity: anew && answer.status === 'approved' ? 1 : 0, ...(held === null ? {} : { reservationId: held.id }) });
}

const UseCaseOut = z.object({
  useCase: z.enum([...CAMPAIGN_USE_CASES, ...UNOFFERED_USE_CASES]),
  kind: z.enum(['standard', 'special']),
  offered: z.boolean().describe('Whether this brand may register it.'),
  why: z.string().nullable().describe('Why it is not offered, in plain words; null when it is.'),
  review: z.enum(['post-approval', 'non-profit']).nullable().describe("What the carriers ask beyond vetting: their review after vetting before its numbers text (post-approval), or a brand they know as a 501(c)(3) charity (non-profit)."),
  starter: z.boolean().describe('Whether ready-made wording fills it in (a2p-campaigns.create starter).'),
  wording: z
    .object({ description: z.string().nullable(), samples: z.array(z.string()), optIn: z.string().nullable(), optOutReply: z.string(), helpReply: z.string() })
    .nullable()
    .describe("The wording a campaign of it starts from, naming the brand: the starter's where it has one, else the opt-out and help replies alone; null for one never filed here."),
  monthTier: MonthTier.nullable().describe('Its month\'s price tier; null for one never filed here.'),
  monthItem: z.string().nullable().describe('The Wallet item its month is charged as; null for one never filed here.'),
  monthlyFee: Money.nullable().describe("About what its month costs, the carrier's current fee as our price book holds it; settled at what the carrier billed."),
  maxNumbers: z.number().int().positive().nullable().describe('How many numbers a campaign of it takes: null, as many as the carrier lets it hold.'),
});

export function campaignTools(deps: Deps): AnyTool[] {
  const guide = feeGuide(deps);
  const vettingEstimate = (): number => guide(CAMPAIGN_VETTING_ITEM)?.amountMicros ?? PRICES.campaign;
  const shown = async (context: ToolContext): Promise<FeeGuide> => {
    const items = [CAMPAIGN_VETTING_ITEM, ...MonthTier.options.map((tier) => `a2p.campaign.month.${tier}`)];
    const fees = await shownTo(deps, context.tenant, items.map((item) => ({ item, units: 1 })), items.map(guide));
    return (item) => fees[items.indexOf(item)] ?? null;
  };

  async function file(context: ToolContext, brand: Obj<BrandData>, fields: CampaignText & CampaignPolicies, replaces: Replacing | null): Promise<ReviewAnswer> {
    const id = askId(context);
    const useCase = knownUseCase(fields.useCase);
    const asked = await fromCarrierAccount(context, deps, async (account): Promise<{ ok: true; answer: ReviewAnswer } | { ok: false; why: string }> => {
      const ref = brand.data.ref;
      const listed = brand.data.type !== 'sole-proprietor' && ref !== null && deps.carrier.useCases ? await deps.carrier.useCases(ref, { account }) : null;
      const why = useCaseRefusal(useCase, listed === null ? null : listed.map((l) => l.useCase), brand.data.type);
      if (why !== null) return { ok: false, why };
      return { ok: true, answer: await deps.carrier.submit('a2p-campaign', fields.useCase, filingOf(brand, fields, replaces), { account, id }) };
    });
    if (!asked.ok) throw invalid('useCase', asked.why);
    return asked.answer;
  }

  const useCases = phoneTool({
    name: 'a2p-campaigns.use-cases',
    title: 'What a brand may register',
    description:
      "The A2P use cases a brand may register campaigns for, each with whether it is offered (and why not), what the carriers ask beyond vetting (special use cases), whether ready-made wording fills it in, about what its month costs and how many numbers it takes; and about what the carriers' vetting costs, once a campaign (fees as our price book holds them now, settled at what the carrier billed). The carrier's own list for the brand decides what is offered; where it cannot be read, every use case is, and the carrier decides as it files. A sole proprietor's campaign is filed as the carriers' one sole proprietor kind, for one number, whichever wording it starts from.",
    input: z.object({ brandId: Id }),
    output: z.object({
      brandId: Id,
      soleProprietor: z.boolean().describe("Filed as the carriers' sole proprietor kind, whatever the use case."),
      fromCarrier: z.boolean().describe("Whether the carrier's own list for this brand decided what is offered."),
      vettingItem: z.string().describe("The Wallet item the carriers' vetting is charged as."),
      vettingFee: Money.nullable().describe("About what the carriers' vetting costs, as our price book holds it now; settled at what the carrier billed."),
      useCases: z.array(UseCaseOut),
    }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ brandId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const brand = await load<BrandData>(db, where, 'brand', input.brandId);
      if (!brand) throw notFound();
      const fees = await shown(context);
      const sole = brand.data.type === 'sole-proprietor';
      const ask = deps.carrier.useCases?.bind(deps.carrier);
      const ref = brand.data.ref;
      const account = await carrierAccountOf(db, where, deps);
      const listed = !sole && ask !== undefined && ref !== null && account !== null && brand.data.status === 'approved' ? await context.outside(() => ask(ref, { account }), CARRIER_AGAIN) : null;
      const out = CAMPAIGN_USE_CASES.map((useCase) => {
        const rule = USE_CASES[useCase];
        const why = useCaseRefusal(useCase, listed === null ? null : listed.map((l) => l.useCase), brand.data.type);
        const tier = campaignMonthTier(brand.data.type, useCase);
        const theirs = listed?.find((l) => l.useCase === useCase);
        const review = rule.review === 'non-profit' ? rule.review : theirs === undefined ? rule.review : theirs.postApproval ? 'post-approval' : null;
        return {
          useCase,
          kind: rule.kind,
          offered: why === null,
          why,
          review,
          starter: STARTERS[useCase] !== undefined,
          wording: startingWording(useCase, brand.data.legalName),
          monthTier: tier,
          monthItem: campaignMonthItem(brand.data.type, useCase),
          monthlyFee: fees(campaignMonthItem(brand.data.type, useCase)),
          maxNumbers: numbersAllowed(brand.data.type),
        };
      });
      const never = UNOFFERED_USE_CASES.map((useCase) => ({ useCase, kind: 'special' as const, offered: false, why: UNOFFERED[useCase], review: null, starter: false, wording: null, monthTier: null, monthItem: null, monthlyFee: null, maxNumbers: null }));
      return { brandId: brand.id, soleProprietor: sole, fromCarrier: listed !== null, vettingItem: CAMPAIGN_VETTING_ITEM, vettingFee: fees(CAMPAIGN_VETTING_ITEM), useCases: [...out, ...never] };
    },
  });

  const create = phoneTool({
    name: 'a2p-campaigns.create',
    title: 'Register an A2P campaign',
    description:
      "Registers an A2P campaign for an approved brand: the use case (one a2p-campaigns.use-cases offers the brand), a description, sample messages, how people opt in, the opt-out and help replies, and links to public pages of the business's privacy policy and terms, which every campaign filed needs (a draft may wait for them). A starter such as \"appointment-reminders\" fills in the wording for review. The carriers vet it for the vetting fee; once approved, it costs its monthly fee until it is deleted. Numbers then join it with phone-numbers.link-campaign.",
    input: z.object({
      brandId: Id,
      starter: z.string().optional(),
      useCase: UseCaseName.optional().describe('What the campaign texts about; a starter of the same name fills in the rest.'),
      description: z.string().optional(),
      samples: z.array(z.string()).optional(),
      optIn: z.string().optional(),
      optOutReply: z.string().optional(),
      helpReply: z.string().optional(),
      ...PolicyInput,
      submit: z.boolean().default(true),
    }),
    output: Campaign,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    spends: {
      estimate: () => ({ ...money(vettingEstimate()), description: "The carriers' vetting of the campaign, about their current fee" }),
      reserve: (input) => (input.submit ? VETTING : null),
    },
    examples: [
      { brandId: EXAMPLE_ID, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' },
      { brandId: EXAMPLE_ID, starter: 'customer-care', submit: false },
    ],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const brand = await load<BrandData>(db, where, 'brand', input.brandId);
      if (!brand) throw notFound();
      if (brand.data.status !== 'approved') throw invalid('brandId', `The brand is ${brand.data.status}; it must be approved before a campaign can be submitted.`);
      const fields = { ...textOf(input, null, brand.data.legalName), ...policiesOf(input, null) };
      const draft: CampaignData = { brandId: brand.id, ...fields, status: 'draft', ref: null, rejectionReason: null, rejectedField: null, filings: 0 };
      if (!input.submit) return campaignOut(db, where, await shown(context), await insert<CampaignData>(context, db, where, 'campaign', draft));
      await readyToFile(db, where, brand, fields, null);
      const answer = await file(context, brand, fields, null);
      const after = here(context).db;
      const held = heldReservation(context);
      const hold = vettingHoldOf(held, answer, true);
      const made = await insert<CampaignData>(context, after, where, 'campaign', filed(draft, answer, hold, null));
      if (hold === null) chargeVetting(context, filingKey(made.id, 1), held, answer, true);
      event(context, 'phone.campaign.registered', { campaignId: made.id }, made.id);
      return campaignOut(after, where, await shown(context), made);
    },
  });

  const update = phoneTool({
    name: 'a2p-campaigns.update',
    title: 'Correct an A2P campaign',
    description:
      "Changes a draft or failed campaign's use case, wording, replies, policy links or answers (each given replaces its own) and files it with the carriers again unless submit is false, as a2p-campaigns.create checks it. A failed campaign is filed again in place of the one the carriers failed and vetted again: corrected in place, the carriers charge no new vetting fee and the Wallet needs nothing for it; where the carrier registers a new campaign in its place instead (a changed use case, reply or opt-in keyword, or a carrier that corrects none in place), the vetting fee is charged again, and the Wallet must cover it first. A campaign under review, approved, suspended or expired is not changed here: delete it and register a new one.",
    input: z.object({
      id: Id,
      useCase: UseCaseName.optional(),
      description: z.string().optional(),
      samples: z.array(z.string()).optional(),
      optIn: z.string().optional(),
      optOutReply: z.string().optional(),
      helpReply: z.string().optional(),
      ...PolicyInput,
      submit: z.boolean().default(true),
    }),
    output: Campaign,
    tables: ['phone.objects'],
    actionClass: 'compensatable',
    permission: SETTINGS,
    spends: {
      estimate: () => ({ ...money(vettingEstimate()), description: "The carriers' vetting, about their current fee, if the campaign is registered anew" }),
    },
    examples: [
      { id: EXAMPLE_ID, optIn: 'Customers tick an unticked box on our booking form agreeing to appointment texts from us.', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' },
      { id: EXAMPLE_ID, description: 'Reminders of the appointments customers booked with us.', submit: false },
    ],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const campaign = await load<CampaignData>(db, where, 'campaign', input.id, { lock: true });
      if (!campaign) throw notFound();
      const brand = await load<BrandData>(db, where, 'brand', campaign.data.brandId, { trash: true });
      const fields = { ...textOf(input, campaign.data, brand?.data.legalName ?? ''), ...policiesOf(input, campaign.data) };
      const next: CampaignData = { ...withoutPolicies(campaign.data), ...fields };
      const changed = !sameValue(next, campaign.data);
      const status = campaignStatus(campaign.data);
      if (!changed && (status === 'pending' || status === 'approved' || ((status === 'draft' || status === 'rejected') && !input.submit))) {
        context.activity.keep();
        return campaignOut(db, where, await shown(context), campaign);
      }
      if (status !== 'draft' && status !== 'rejected') {
        throw invalid('id', `This campaign is ${status === 'pending' ? 'under review' : status}, so it is not changed here. Delete it and register a new one${status === 'pending' ? ' once the carriers decide' : ''}.`);
      }
      if (!input.submit) return campaignOut(db, where, await shown(context), await save(context, db, campaign, next));
      if (!brand || brand.deletedAt !== null) throw notFound();
      await readyToFile(db, where, brand, fields, campaign.id);
      const failed = status === 'rejected' ? campaign.data.ref : null;
      const reserved = await context.reserve(VETTING);
      const short = reserved?.status === 'refused' ? reserved : null;
      const held = reserved?.status === 'reserved' ? reserved : null;
      if (short !== null && failed === null) throw new ToolError({ code: 'quota_exceeded', message: `The Wallet cannot cover the carriers' vetting of the campaign. ${short.message}` });
      const answer = await file(context, brand, fields, failed === null ? null : { ref: failed, inPlaceOnly: short !== null });
      if (short !== null && answer.inPlace !== true) {
        throw new ToolError({ code: 'quota_exceeded', message: `The carrier registers this correction as a new campaign in the failed one's place, vetted again, and the Wallet cannot cover its vetting. ${short.message}` });
      }
      const after = here(context).db;
      const now = await load<CampaignData>(after, where, 'campaign', campaign.id, { lock: true });
      if (!now) throw notFound();
      const anew = failed === null || (answer.inPlace !== true && answer.ref !== failed);
      const hold = vettingHoldOf(held, answer, anew);
      const saved = await save(context, after, now, filed({ ...withoutPolicies(now.data), ...fields }, answer, hold, failed));
      const n = filingsOf(saved.data);
      if (hold === null) chargeVetting(context, filingKey(saved.id, n), held, answer, anew);
      event(context, n <= 1 ? 'phone.campaign.registered' : 'phone.campaign.resubmitted', { campaignId: saved.id, filing: n }, saved.id);
      return campaignOut(after, where, await shown(context), saved);
    },
  });

  const remove = phoneTool({
    name: 'a2p-campaigns.delete',
    title: 'Delete an A2P campaign',
    description:
      'Deletes a campaign, at the carriers too once it was filed: its monthly fee stops, and its numbers leave it, so their texts to US numbers stop until they join another approved campaign. It cannot be undone: a campaign registered again is vetted and charged again, and no fee already paid is refunded. The carriers do not let a suspended campaign be deleted: they end it themselves after 30 days unless the suspension is lifted.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, numberIds: z.array(Id).describe('The numbers that left it.') }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'A campaign deleted at the carriers cannot be brought back: register a new one, which is vetted and charged again.' },
    sensitive: { kind: 'permanent' },
    permission: SETTINGS,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const campaign = await load<CampaignData>(db, where, 'campaign', input.id);
      if (!campaign) throw notFound();
      if (campaignStatus(campaign.data) === 'suspended') throw invalid('id', 'The carriers do not let a suspended campaign be deleted. They end it themselves after 30 days unless they lift the suspension.');
      await withdrawCampaign(context, deps, db, where, campaign);
      const after = here(context).db;
      const now = await load<CampaignData>(after, where, 'campaign', campaign.id, { lock: true });
      if (!now) throw notFound();
      return { id: now.id, numberIds: await deleteCampaign(context, deps, after, where, now) };
    },
  });

  const get = phoneTool({
    name: 'a2p-campaigns.get',
    title: 'Read an A2P campaign',
    description:
      "A campaign's status, its numbers, its fees and how many numbers it takes; when the carriers failed it, their reason in plain words with the field to fix and each problem they found; once approved, the carriers' limits on its texts (so many a second, a minute or a day).",
    input: z.object({ id: Id }),
    output: Campaign,
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const campaign = await load<CampaignData>(db, where, 'campaign', input.id);
      if (!campaign) throw notFound();
      return campaignOut(db, where, await shown(context), campaign);
    },
  });

  const listTool = phoneTool({
    name: 'a2p-campaigns.list',
    title: 'List A2P campaigns',
    description: "The Sub-account's A2P campaigns, newest first, or one brand's, each as a2p-campaigns.get answers it. At most 100 a page.",
    input: z.object({ brandId: Id.optional(), ...ListPage }),
    output: z.object({ campaigns: z.array(Campaign), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const page = await newestPage<CampaignData>(db, where, 'campaign', input, input.brandId === undefined ? undefined : { field: 'brandId', value: input.brandId });
      return { campaigns: await campaignsOut(db, where, await shown(context), page.items), cursor: page.cursor };
    },
  });

  return [useCases, create, update, remove, get, listTool];
}

export async function withdrawCampaign(context: ToolContext, deps: Deps, db: ClientBase, where: Where, campaign: Obj<CampaignData>): Promise<void> {
  const ref = campaign.data.ref;
  const withdraw = deps.carrier.withdraw?.bind(deps.carrier);
  const account = await carrierAccountOf(db, where, deps);
  if (withdraw !== undefined && ref !== null && account !== null && FILED.has(campaignStatus(campaign.data))) {
    const done = await context.outside(() => withdraw('a2p-campaign', ref, { account }), CARRIER_AGAIN);
    if (!done.ok) throw invalid('id', `The carrier did not delete the campaign: ${done.reason}`);
  }
}

export async function deleteCampaign(context: ToolContext, deps: Deps, db: ClientBase, where: Where, campaign: Obj<CampaignData>): Promise<string[]> {
  const hold = campaign.data.vettingHold;
  if (hold) charge(context, filingKey(campaign.id, hold.filing), { item: 'a2p.campaign', quantity: 0, reservationId: hold.reservationId });
  const left = await unlinkNumbers(context, db, where, campaign.id);
  await save(context, db, campaign, campaign.data, { deletedAt: new Date(deps.now()).toISOString() });
  event(context, 'phone.campaign.deleted', { campaignId: campaign.id, numberIds: left }, campaign.id);
  return left;
}

export async function unlinkNumbers(context: ToolContext, db: ClientBase, where: Where, campaignId: string): Promise<string[]> {
  const left: string[] = [];
  for (const number of await numbersOf(db, where)) {
    if (number.data.campaignId !== campaignId) continue;
    const locked = await load<NumberData>(db, where, NUMBER, number.id, { lock: true });
    if (!locked || locked.data.campaignId !== campaignId) continue;
    await save(context, db, locked, { ...locked.data, campaignId: null });
    left.push(number.id);
  }
  return left;
}
