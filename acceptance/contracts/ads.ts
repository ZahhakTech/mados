// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, contract, listParam, z } from './shared.ts';

const Bool = z.boolean();
const Str = z.string();
const Instant = z.iso.datetime({ offset: true });

export const AdAccount = z.object({
  id: Id,
  network: Str,
  networkLabel: Str,
  name: Str,
  currency: Str,
  timeZone: Str,
  pages: z.array(z.object({ ref: Str, name: Str })),
  defaultPageRef: Str.nullable(),
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: Str.nullable(),
  ownCredentials: Bool,
  syncCampaigns: Bool,
  datasetRef: Str.nullable(),
  connectedAt: Instant,
  syncedAt: Instant.nullable(),
});

export const AdAccountConnect = contract({
  name: 'ad-accounts.connect',
  input: z.object({ network: Str, code: Str.optional(), ownCredentials: Bool.optional() }),
  output: z.object({ adAccounts: z.array(AdAccount), adAccount: AdAccount.nullable(), signInUrl: Str.nullable() }),
  errors: { invalid_input: 'an unknown network, or a sign-in that was refused or granted no ad rights (code), naming the right', approval_required: 'an internal agent connecting with a code' },
});

export const AdAccountDisconnect = contract({ name: 'ad-accounts.disconnect', input: z.object({ id: Id }), output: AdAccount, errors: {} });

export const AdAccountUpdate = contract({
  name: 'ad-accounts.update',
  input: z.object({ id: Id, defaultPageRef: Str.nullable().optional(), syncCampaigns: Bool.optional(), datasetRef: Str.nullable().optional() }),
  output: AdAccount,
  errors: { invalid_input: 'a page its sign-in did not offer (defaultPageRef), or a dataset its network does not hold (datasetRef)' },
});

export const AdAccountList = contract({
  name: 'ad-accounts.list',
  input: z.object({ status: z.enum(['connected', 'needs-reconnect', 'disconnected']).optional() }),
  output: z.object({ adAccounts: z.array(AdAccount) }),
  errors: {},
});

export const AdAccountGet = contract({ name: 'ad-accounts.get', input: z.object({ id: Id }), output: AdAccount, errors: { closed_to_surface: 'an outside agent, on a network closed to it' } });

export const AdAccountDatasets = contract({
  name: 'ad-accounts.datasets',
  input: z.object({ id: Id }),
  output: z.object({ datasets: z.array(z.object({ ref: Str, name: Str, kind: Str.nullable() })) }),
  errors: { invalid_input: 'a network that could not list them just now, with its reason (id)' },
});

export const Budget = z.object({ kind: z.enum(['daily', 'lifetime']), amountMicros: z.number() });

export const Creative = z.object({
  headline: Str,
  text: Str,
  mediaUrl: Str.nullable().optional(),
  link: Str.nullable().optional(),
  callToAction: Str.nullable().optional(),
});

export const LeadForm = z.object({ name: Str, questions: z.array(Str), consentWording: Str.nullable().optional() });

export const Delivery = z.enum(['draft', 'in-review', 'active', 'paused', 'rejected', 'ended']);

export const Figures = z.object({
  spendMicros: z.number(),
  impressions: z.number(),
  clicks: z.number(),
  results: z.number(),
  leads: z.number(),
  conversions: z.number(),
  ctr: z.number().nullable(),
  cpcMicros: z.number().nullable(),
  costPerLeadMicros: z.number().nullable(),
  costPerConversionMicros: z.number().nullable(),
  cpmMicros: z.number().nullable(),
});

export const Ad = z.object({
  id: Id,
  name: Str,
  adAccountId: Id,
  adCampaignId: Id.nullable(),
  adSetId: Id.nullable(),
  network: Str,
  currency: Str,
  objective: Str,
  pageRef: Str.nullable(),
  budget: Budget,
  startsAt: Instant.nullable(),
  endsAt: Instant.nullable(),
  creatives: z.record(Str, Creative),
  leadForm: LeadForm.nullable(),
  status: Str,
  delivery: Delivery,
  deliveryReason: Str.nullable(),
  contentVersion: z.number().int(),
  outside: Bool,
  figures: Figures,
  conflict: z.array(z.object({ field: Str, network: z.unknown(), here: z.unknown(), at: Instant })),
  syncedAt: Instant.nullable(),
});

const AdFields = {
  name: Str,
  objective: Str,
  budget: Budget,
  startsAt: Instant,
  endsAt: Instant.nullable().optional(),
  pageRef: Str.nullable().optional(),
  audienceId: Id.nullable().optional(),
  creatives: z.record(Str, Creative).optional(),
  leadForm: LeadForm.nullable().optional(),
  notes: Str.optional(),
};

export const AdCreate = contract({
  name: 'ads.create',
  input: z.object({ adAccountId: Id, ...AdFields, tags: z.array(Str).optional() }),
  output: Ad,
  errors: { not_found: "an ad account or audience that is not this Sub-account's (adAccountId, audienceId)" },
});

export const AdInSet = contract({
  name: 'ads.create',
  input: z.object({ adSetId: Id, name: Str, creatives: z.record(Str, Creative).optional(), leadForm: LeadForm.nullable().optional(), leadFormRef: Str.nullable().optional(), notes: Str.optional() }),
  output: Ad,
  errors: { not_found: "an Ad set that is not this Sub-account's (adSetId)" },
});

export const AdDuplicate = contract({
  name: 'ads.duplicate',
  input: z.object({ id: Id, adSetId: Id.optional(), name: Str.optional() }),
  output: Ad,
  errors: { not_found: "an ad or Ad set that is not this Sub-account's", invalid_input: 'an Ad set of another ad account (adSetId)' },
});

export const AdUpdate = contract({
  name: 'ads.update',
  input: z.object({
    id: Id,
    name: Str.optional(),
    objective: Str.optional(),
    budget: Budget.optional(),
    startsAt: Instant.optional(),
    endsAt: Instant.nullable().optional(),
    pageRef: Str.nullable().optional(),
    audienceId: Id.nullable().optional(),
    creatives: z.record(Str, Creative).optional(),
    leadForm: LeadForm.nullable().optional(),
    notes: Str.optional(),
  }),
  output: Ad,
  errors: { invalid_input: "a setting fixed once the ad is at the network, or a change the network's rules refuse (naming the path)", approval_required: "an internal agent's budget rise on a published ad" },
});

export const AdPublish = contract({
  name: 'ads.publish',
  input: z.object({ id: Id }),
  output: Ad,
  errors: { invalid_input: "a check against the network's rules, naming the path (creatives.<placement>, budget.amountMicros, leadForm, ...)", approval_required: "an internal agent's publish, naming its budget and audience" },
});

export const AdPause = contract({
  name: 'ads.pause',
  input: z.object({ id: Id, paused: Bool.optional() }),
  output: Ad,
  errors: { invalid_input: 'an ad not running at its network', approval_required: "an internal agent's resume" },
});

export const AdGet = contract({ name: 'ads.get', input: z.object({ id: Id }), output: Ad, errors: { closed_to_surface: 'an outside agent, on a network closed to it' } });

export const AdList = contract({
  name: 'ads.list',
  input: z.object({ adAccountId: Id.optional(), delivery: Delivery.optional(), limit: z.number().int().optional() }),
  output: z.object({ ads: z.array(Ad), closedNetworks: z.array(Str) }),
  errors: { closed_to_surface: "an outside agent naming an ad account of a network closed to it (adAccountId)" },
});

export const AdSync = contract({
  name: 'ads.sync',
  input: z.object({ adAccountId: Id.optional() }),
  output: z.object({ results: z.array(z.object({ adAccountId: Id, added: z.number().int(), changed: z.number().int(), days: z.number().int(), status: z.enum(['synced', 'needs-reconnect', 'failed']), reason: Str.nullable() })) }),
  errors: {},
});

const DayFigures = Figures.extend({ day: z.iso.date() });
const Conflict = z.array(z.object({ field: Str, network: z.unknown(), here: z.unknown(), at: Instant }));
const Period = { from: z.iso.date().optional(), to: z.iso.date().optional() };
const Targeting = z.object({ countries: z.array(Str).optional(), ageMin: z.number().int().optional(), ageMax: z.number().int().optional(), keywords: z.array(Str).optional() });

export const AdCampaign = z.object({
  id: Id,
  adAccountId: Id,
  network: Str,
  currency: Str,
  name: Str,
  objective: Str,
  budget: Budget,
  delivery: Delivery,
  deliveryReason: Str.nullable(),
  outside: Bool,
  adSets: z.number().int(),
  ads: z.number().int(),
  figures: Figures,
  conflict: Conflict,
  syncedAt: Instant.nullable(),
  updatedAt: Instant.optional(),
});

export const AdSet = z.object({
  id: Id,
  adCampaignId: Id,
  adAccountId: Id,
  network: Str,
  name: Str,
  audienceId: Id.nullable(),
  pageRef: Str.nullable(),
  startsAt: Instant.nullable(),
  endsAt: Instant.nullable(),
  targeting: Targeting,
  delivery: Delivery,
  outside: Bool,
  ads: z.number().int(),
  figures: Figures,
  conflict: Conflict,
  updatedAt: Instant.optional(),
});

export const AdCampaignCreate = contract({
  name: 'ad-campaigns.create',
  input: z.object({ adAccountId: Id, name: Str, objective: Str, budget: Budget, notes: Str.optional() }),
  output: AdCampaign,
  errors: { not_found: "an ad account that is not this Sub-account's", invalid_input: "a goal or budget the network's rules refuse, naming the path" },
});

export const AdCampaignUpdate = contract({
  name: 'ad-campaigns.update',
  input: z.object({ id: Id, name: Str.optional(), objective: Str.optional(), budget: Budget.optional(), notes: Str.optional() }),
  output: AdCampaign,
  errors: { invalid_input: 'a setting fixed at the network (its goal), or a budget the network refuses', approval_required: "an internal agent's budget rise at the network, naming both amounts" },
});

export const AdCampaignPause = contract({
  name: 'ad-campaigns.pause',
  input: z.object({ id: Id, paused: Bool.optional() }),
  output: AdCampaign,
  errors: { invalid_input: 'an Ad campaign not at its network', approval_required: "an internal agent's resume" },
});

export const AdCampaignList = contract({
  name: 'ad-campaigns.list',
  input: z.object({ adAccountId: Id.optional(), networks: listParam(Str).optional(), delivery: Delivery.optional(), outside: Bool.optional(), q: Str.optional(), ...Period, limit: z.number().int().optional() }),
  output: z.object({ adCampaigns: z.array(AdCampaign), closedNetworks: z.array(Str) }),
  errors: {},
});

export const AdCampaignGet = contract({
  name: 'ad-campaigns.get',
  input: z.object({ id: Id, ...Period }),
  output: AdCampaign.extend({ days: z.array(DayFigures) }),
  errors: { closed_to_surface: 'an outside agent, on a network closed to it' },
});

export const AdCampaignDuplicate = contract({ name: 'ad-campaigns.duplicate', input: z.object({ id: Id, name: Str.optional() }), output: AdCampaign, errors: {} });

export const AdSetCreate = contract({
  name: 'ad-sets.create',
  input: z.object({ adCampaignId: Id, name: Str, startsAt: Instant, endsAt: Instant.nullable().optional(), audienceId: Id.nullable().optional(), pageRef: Str.nullable().optional(), instagramRef: Str.nullable().optional(), targeting: Targeting.optional() }),
  output: AdSet,
  errors: { invalid_input: 'an end before its start (endsAt), or targeting its network does not take (targeting.<part>)' },
});

export const AdSetUpdate = contract({
  name: 'ad-sets.update',
  input: z.object({ id: Id, name: Str.optional(), startsAt: Instant.optional(), endsAt: Instant.nullable().optional(), audienceId: Id.nullable().optional(), pageRef: Str.nullable().optional(), targeting: Targeting.optional() }),
  output: AdSet,
  errors: { invalid_input: 'a setting fixed at the network (its audience, page, start or targeting)' },
});

export const AdSetPause = contract({
  name: 'ad-sets.pause',
  input: z.object({ id: Id, paused: Bool.optional() }),
  output: AdSet,
  errors: { invalid_input: 'an Ad set not at its network', approval_required: "an internal agent's resume" },
});

export const AdSetList = contract({
  name: 'ad-sets.list',
  input: z.object({ adCampaignId: Id.optional(), adAccountId: Id.optional(), delivery: Delivery.optional(), ...Period, limit: z.number().int().optional() }),
  output: z.object({ adSets: z.array(AdSet), closedNetworks: z.array(Str) }),
  errors: {},
});

export const AdSetGet = contract({ name: 'ad-sets.get', input: z.object({ id: Id, ...Period }), output: AdSet.extend({ days: z.array(DayFigures) }), errors: {} });

export const AdSetDuplicate = contract({
  name: 'ad-sets.duplicate',
  input: z.object({ id: Id, adCampaignId: Id.optional(), name: Str.optional() }),
  output: AdSet,
  errors: { invalid_input: 'an Ad campaign of another ad account (adCampaignId)' },
});

export const AdRuleMetric = z.enum(['cost-per-lead', 'cost-per-conversion', 'cpc', 'ctr', 'spend', 'leads', 'conversions', 'clicks', 'impressions']);

export const AdRule = z.object({
  id: Id,
  adAccountId: Id,
  name: Str,
  level: z.enum(['campaign', 'ad-set', 'ad']),
  targetIds: z.array(Id),
  metric: AdRuleMetric,
  op: z.enum(['above', 'below']),
  value: z.number(),
  days: z.number().int(),
  action: z.enum(['pause', 'notify']),
  active: Bool,
  lastRun: z.object({ at: Instant, matched: z.array(z.object({ id: Id, name: Str, value: z.number().nullable() })), paused: z.array(Id), failed: z.array(z.object({ id: Id, reason: Str })) }).nullable(),
});

const RuleFields = {
  name: Str,
  level: z.enum(['campaign', 'ad-set', 'ad']),
  targetIds: z.array(Id).optional(),
  metric: AdRuleMetric,
  op: z.enum(['above', 'below']),
  value: z.number(),
  days: z.number().int(),
  action: z.enum(['pause', 'notify']).optional(),
  active: Bool.optional(),
};

export const AdRuleCreate = contract({
  name: 'ad-rules.create',
  input: z.object({ adAccountId: Id, ...RuleFields }),
  output: AdRule,
  errors: { invalid_input: "a target not among this ad account's objects of its level (targetIds.<n>)" },
});

export const AdRuleUpdate = contract({
  name: 'ad-rules.update',
  input: z.object({ id: Id, name: Str.optional(), targetIds: z.array(Id).optional(), value: z.number().optional(), days: z.number().int().optional(), action: z.enum(['pause', 'notify']).optional(), active: Bool.optional(), deleted: Bool.optional() }),
  output: AdRule,
  errors: {},
});

export const AdRuleList = contract({ name: 'ad-rules.list', input: z.object({ adAccountId: Id.optional() }), output: z.object({ rules: z.array(AdRule) }), errors: {} });

export const AdCampaignDraft = contract({
  name: 'ad-campaigns.draft',
  input: z.object({
    adAccountId: Id,
    objective: Str,
    budget: Budget,
    startsAt: Instant,
    endsAt: Instant.nullable().optional(),
    audienceId: Id.nullable().optional(),
    offer: Str,
    link: Str,
    tone: Str.optional(),
    picture: Bool.optional(),
    name: Str.optional(),
  }),
  output: Ad,
  errors: { invalid_input: 'a lead goal (its form is drafted with ads.create)', quota_exceeded: 'a Wallet that cannot cover the AI calls' },
});

export const AudienceSource = z.object({ kind: z.enum(['website', 'page', 'lead-form']), ref: Str, days: z.number().int() });

export const AdAudience = z.object({
  id: Id,
  adAccountId: Id,
  name: Str,
  smartListId: Id.nullable(),
  source: AudienceSource.nullable(),
  status: z.enum(['pending', 'ready', 'failed']),
  statusReason: Str.nullable(),
  size: z.number().int(),
  lookalike: z.object({ country: Str, percent: z.number(), ref: Str }).nullable(),
  syncedAt: Instant.nullable(),
});

export const AdAudienceCreate = contract({
  name: 'ad-audiences.create',
  input: z.object({ adAccountId: Id, name: Str, smartListId: Id, lookalike: z.object({ country: Str, percent: z.number().int() }).optional() }),
  output: AdAudience,
  errors: { invalid_input: "fewer people than the network's least (smartListId), naming it", approval_required: "an internal agent's export, naming its count" },
});

export const AdAudienceSync = contract({ name: 'ad-audiences.sync', input: z.object({ id: Id }), output: AdAudience, errors: { approval_required: "an internal agent's export" } });

export const AdAudienceList = contract({ name: 'ad-audiences.list', input: z.object({ adAccountId: Id.optional() }), output: z.object({ audiences: z.array(AdAudience) }), errors: {} });

export const AdAudienceActivityCreate = contract({
  name: 'ad-audiences.activity.create',
  input: z.object({ adAccountId: Id, name: Str, source: AudienceSource }),
  output: AdAudience,
  errors: { invalid_input: 'a network that makes no such audiences (source), days outside 1 to 365 (source.days), or a name another of its audiences holds (name)' },
});

export const ConversionEvent = z.enum(['form-lead', 'booking', 'opportunity-won', 'payment']);

export const Conversion = z.object({
  id: Id,
  adAccountId: Id,
  eventId: Str,
  name: Str,
  contactId: Id.nullable(),
  happenedAt: Instant,
  valueMicros: z.number().nullable(),
  currency: Str.nullable(),
  clickId: Str.nullable(),
  status: z.enum(['sent', 'rejected', 'retrying', 'failed', 'skipped']),
  reason: Str.nullable(),
  attempts: z.number().int(),
});

export const ConversionConfigure = contract({
  name: 'ad-conversions.configure',
  input: z.object({ adAccountId: Id, events: z.array(ConversionEvent) }),
  output: z.object({ adAccountId: Id, events: z.array(ConversionEvent) }),
  errors: {},
});

export const ConversionSend = contract({
  name: 'ad-conversions.send',
  input: z.object({ adAccountId: Id, contactId: Id, name: Str, valueMicros: z.number().int().optional(), currency: Str.optional(), eventId: Str.optional(), clickId: Str.optional() }),
  output: Conversion,
  errors: { not_found: "a Contact or ad account that is not this Sub-account's" },
});

export const ConversionList = contract({
  name: 'ad-conversions.list',
  input: z.object({ adAccountId: Id.optional(), contactId: Id.optional(), limit: z.number().int().optional() }),
  output: z.object({ conversions: z.array(Conversion) }),
  errors: {},
});

export const AdLeadForm = z.object({ id: Id, adAccountId: Id, adId: Id.nullable(), name: Str, mapping: z.record(Str, Str), consentWording: Str.nullable(), readAt: Instant.nullable() });

export const AdLeadFormList = contract({
  name: 'ad-leads.forms.list',
  input: z.object({ adAccountId: Id, pageRef: Str.optional() }),
  output: z.object({ forms: z.array(z.object({ ref: Str, name: Str, status: Str })) }),
  errors: {},
});

export const LeadMappingUpdate = contract({ name: 'ad-leads.mapping.update', input: z.object({ adId: Id, mapping: z.record(Str, Str) }), output: AdLeadForm, errors: {} });

export const LeadSync = contract({
  name: 'ad-leads.sync',
  input: z.object({ adAccountId: Id.optional() }),
  output: z.object({ added: z.number().int(), rejected: z.number().int(), forms: z.number().int() }),
  errors: {},
});

export const LeadRejectedList = contract({
  name: 'ad-leads.rejected.list',
  input: z.object({ adId: Id }),
  output: z.object({ form: AdLeadForm.nullable(), rejected: z.array(z.object({ id: Id, answeredAt: Instant, reason: Str, answers: z.record(Str, Str) })) }),
  errors: {},
});

export const AdTemplate = z.object({
  id: Id,
  name: Str,
  network: Str,
  objective: Str,
  category: Str.nullable(),
  tags: z.array(Str),
  favorite: Bool,
  uses: z.number().int(),
  adSets: z.number().int(),
  ads: z.number().int(),
  definition: z.unknown(),
  createdAt: Instant,
});

export const AdTemplateCreate = contract({
  name: 'ad-templates.create',
  input: z.object({ adCampaignId: Id, name: Str, category: Str.optional(), tags: z.array(Str).optional() }),
  output: AdTemplate,
  errors: { not_found: "an Ad campaign that is not this Sub-account's" },
});

export const AdTemplateUpdate = contract({
  name: 'ad-templates.update',
  input: z.object({ id: Id, name: Str.optional(), category: Str.nullable().optional(), tags: z.array(Str).optional(), favorite: Bool.optional(), deleted: Bool.optional() }),
  output: AdTemplate,
  errors: { not_found: 'a template that is not here or was deleted' },
});

export const AdTemplateList = contract({
  name: 'ad-templates.list',
  input: z.object({ network: Str.optional(), objective: Str.optional(), category: Str.optional(), favorite: Bool.optional(), query: Str.optional() }),
  output: z.object({ templates: z.array(AdTemplate), categories: z.array(z.object({ name: Str, count: z.number().int() })) }),
  errors: {},
});

export const AdTemplateUse = contract({
  name: 'ad-templates.use',
  input: z.object({ id: Id, adAccountId: Id, name: Str.optional() }),
  output: z.object({ adCampaignId: Id, adSetIds: z.array(Id), adIds: z.array(Id) }),
  errors: { not_found: 'a template that is not here or was deleted', invalid_input: "a goal the ad account's network does not take (adAccountId)" },
});

export const ScorePart = z.object({
  part: z.enum(['audience', 'budget', 'creative']),
  score: z.number().int(),
  reason: Str,
  impact: z.enum(['high', 'medium', 'low']),
  fix: z.object({ label: Str, tool: Str, input: z.record(Str, z.unknown()) }).nullable(),
});

export const AdCampaignScore = contract({
  name: 'ad-campaigns.score',
  input: z.object({ id: Id }),
  output: z.object({ score: z.number().int(), parts: z.array(ScorePart), toFix: z.array(ScorePart) }),
  errors: { closed_to_surface: 'an outside agent, on a network closed to it' },
});
