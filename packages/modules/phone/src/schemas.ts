// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id } from '@mados/record-core';
import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';
import { CAMPAIGN_STATUSES, CAMPAIGN_USE_CASES } from './campaigns.ts';

export { Id };

export const Instant = BoundedInstant;
export const PhoneNumber = z.string().regex(/^\+[1-9]\d{6,14}$/, 'a phone number in E.164, such as +14155550100');
export const CountryCode = z.string().regex(/^[A-Z]{2}$/);
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });
export const PostalAddress = z.object({
  lines: z.array(z.string()).min(1),
  city: z.string(),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: CountryCode,
});

const TimeZone = z.string().refine(isNamedTimeZone, 'a named IANA time zone, such as Europe/London');
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const OpenWindow = z.object({ opens: LocalTime, closes: z.union([LocalTime, z.literal('24:00')]) });
export const BusinessHours = z.object({
  timeZone: TimeZone,
  weekly: z.array(z.object({ day: Weekday, windows: z.array(OpenWindow).min(1) })),
  exceptions: z.array(z.object({ date: BoundedLocalDate, windows: z.array(OpenWindow) })).default([]),
});
export type BusinessHours = z.output<typeof BusinessHours>;

export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);
export const CallType = z.enum(['live', 'autodialled', 'prerecorded', 'ai']);

export const Ability = z.enum(['sms', 'mms', 'voice']);
export type Ability = z.output<typeof Ability>;
export const NumberType = z.enum(['local', 'mobile', 'toll-free']);
export type NumberType = z.output<typeof NumberType>;

export const ReviewStatus = z.enum(['draft', 'pending', 'approved', 'rejected']);
export const Review = { status: ReviewStatus, rejectionReason: z.string().nullable(), rejectedField: z.string().nullable() };

export const Upload = z.object({ fileName: z.string().min(1), contentType: z.string().min(1), contentBase64: z.string() });
export type Upload = z.output<typeof Upload>;

export const Target = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: Id }),
  z.object({ kind: z.literal('users'), userIds: z.array(Id).min(1), mode: z.enum(['all-at-once', 'round-robin']) }),
  z.object({ kind: z.literal('voicemail') }),
  z.object({ kind: z.literal('number'), number: z.string() }),
  z.object({ kind: z.literal('menu'), ivrId: Id }),
  z.object({ kind: z.literal('reject') }),
]);
export type Target = z.output<typeof Target>;

export const Routing = z.object({ ring: Target, ringSeconds: z.number().int().positive(), unanswered: Target, hours: BusinessHours.nullable(), outsideHours: Target.nullable() });
export type Routing = z.output<typeof Routing>;
export const Forwarding = z.object({ to: z.string(), when: z.enum(['unanswered', 'always']), afterSeconds: z.number().int().positive().nullable() });
export type Forwarding = z.output<typeof Forwarding>;
export const RecordingSettings = z.object({ record: z.boolean(), transcribe: z.boolean(), notice: z.boolean() });
export type RecordingSettings = z.output<typeof RecordingSettings>;
export const EmergencyAddress = z.object({ address: PostalAddress, status: ReviewStatus, rejectionReason: z.string().nullable() });

export const PhoneNumberRecord = z.object({
  id: Id,
  number: PhoneNumber,
  name: z.string(),
  country: CountryCode,
  type: NumberType,
  abilities: z.array(Ability),
  source: z.enum(['bought', 'ported', 'own-provider']),
  ownProviderId: Id.nullable(),
  status: z.enum(['active', 'released', 'gone', 'closed']),
  releasedAt: Instant.nullable(),
  monthlyPrice: Money.nullable().describe("Its month as the caller reads prices: none in a Sub-account its Account rebills, but not numbers."),
  emergencyAddress: EmergencyAddress.nullable(),
  canCall: z.boolean(),
  routing: Routing,
  forwarding: Forwarding.nullable(),
  recording: RecordingSettings,
  campaignId: Id.nullable(),
  displayName: z.object({ name: z.string(), status: ReviewStatus }).nullable(),
  userIds: z.array(Id),
  default: z.boolean(),
  usedBy: z.array(z.object({ kind: z.enum(['ivr', 'pool', 'workflow']), id: Id, name: z.string() })),
  serviceLocation: z.object({ country: CountryCode, region: z.string().nullable() }),
  tollFree: z
    .object({ status: z.enum(['pending', 'verified', 'rejected']), rejectionReason: z.string().nullable(), rejectedField: z.string().nullable() })
    .nullable()
    .describe("A toll-free number's verification for texting (toll-free.verify): where it stands, with the carrier's reason when it was rejected; null until it is submitted, and for any other number."),
});

export const Port = z.object({
  id: Id,
  numbers: z.array(PhoneNumber),
  ...Review,
  status: z.enum(['submitted', 'in-progress', 'completed', 'rejected', 'cancelled']),
  channelAccountIds: z.array(Id),
  submittedAt: Instant,
});

export const Bundle = z.object({
  id: Id,
  sendingBusinessId: Id,
  country: CountryCode,
  numberType: NumberType,
  businessName: z.string(),
  ...Review,
  status: z.enum(['draft', 'in-review', 'approved', 'rejected']),
  address: PostalAddress.nullable().describe('Where the business is, as filed; null to a caller who may not manage phone settings.'),
  documents: z.array(z.object({ id: Id, kind: z.string(), fileName: z.string() })).nullable().describe('The documents filed; null to a caller who may not manage phone settings.'),
  details: z.record(z.string(), z.string()).nullable().describe("The business's details the carrier's rules ask, by their key; null to a caller who may not manage phone settings."),
  carrierRef: z.string().nullable().describe("The carrier's own reference for the bundle (a Twilio bundle SID, BU…), to find it in the carrier's console; null until the carrier holds it."),
});

export const BrandType = z.enum(['standard', 'low-volume', 'sole-proprietor']);
export type BrandType = z.output<typeof BrandType>;

export const BrandStock = z
  .object({
    exchange: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, 'the exchange as the carriers name it, such as NASDAQ, NYSE, LON or B3'),
    ticker: z.string().trim().toUpperCase().regex(/^[A-Z0-9.-]{1,10}$/, 'the ticker, such as ACME'),
  })
  .describe("A public company's stock exchange and ticker: the carriers check them, and confirm the business by Authentication+, an email to the contact to answer within 7 days.");
export const BrandEntityType = z
  .enum(['corporation', 'llc', 'partnership', 'co-operative', 'non-profit', 'government', 'sole-proprietorship'])
  .describe("The business's legal form (a standard brand; LLC when not given). A non-profit is filed in the not-for-profit industry and a government body in the government one, whatever industry is given.");
export const BrandIndustry = z
  .enum([
    'agriculture',
    'automotive',
    'banking',
    'construction',
    'consumer',
    'education',
    'electronics',
    'engineering',
    'energy',
    'fast-moving-consumer-goods',
    'financial',
    'fintech',
    'food-and-beverage',
    'government',
    'healthcare',
    'hospitality',
    'insurance',
    'jewelry',
    'legal',
    'manufacturing',
    'media',
    'not-for-profit',
    'oil-and-gas',
    'online',
    'professional-services',
    'raw-materials',
    'real-estate',
    'religion',
    'retail',
    'technology',
    'telecommunications',
    'transportation',
    'travel',
  ])
  .describe('The industry the carrier files the brand under (professional services when not given).');
export const BrandContact = z.object({
  name: z.string(),
  email: z.string(),
  phone: PhoneNumber,
  title: z.string().trim().min(1).optional().describe("The contact's job title, which the carrier asks of a standard brand's representative."),
});

export const BrandStatus = z.enum(['draft', 'pending', 'in-review', 'awaiting-code', 'approved', 'rejected', 'suspended', 'deleting', 'deleted']);
export type BrandStatus = z.output<typeof BrandStatus>;

export const BrandIdentity = z.enum(['self-declared', 'unverified', 'verified', 'vetted-verified']);

export const BrandFeedback = z.object({
  code: z.enum(['tax-id', 'stock-symbol', 'nonprofit', 'government-entity', 'other']),
  field: z.string().nullable(),
  message: z.string(),
});

export const BrandAppealCategory = z.enum(['tax-id', 'stock-symbol', 'nonprofit', 'government', 'score', 'other']);
export const BrandAction = z.enum(['resubmit', 'confirm-code', 'resend-code', 'upgrade', 'retry-authentication', 'appeal', 'delete']);

export const Brand = z.object({
  id: Id,
  sendingBusinessId: Id,
  type: BrandType,
  legalName: z.string(),
  taxId: z.string().nullable().describe('The tax number filed; null to a caller who may not manage phone settings.'),
  address: PostalAddress.nullable().describe("The business's address as filed; null to a caller who may not manage phone settings."),
  website: z.string().nullable(),
  contact: BrandContact.nullable().describe('Who the carriers contact about the brand; null to a caller who may not manage phone settings.'),
  entityType: BrandEntityType.nullable(),
  industry: BrandIndustry.nullable(),
  stock: BrandStock.nullable(),
  ...Review,
  status: BrandStatus,
  carrierGroup: z.enum(['standard', 'light']),
  carrierGroupChangeable: z.literal(false),
  fee: Money.nullable(),
  identity: BrandIdentity.nullable().describe("What the carriers found about the business's identity, once they checked it."),
  trustScore: z.number().int().min(0).max(100).nullable().describe("The carriers' vetting score, 0 to 100, which sets a standard brand's daily limits; null until vetted."),
  carrierId: z.string().nullable().describe("The Campaign Registry's id for the brand, once registered."),
  feedback: z.array(BrandFeedback).describe('What the carriers asked to fix, each pointing at its field.'),
  limits: z.object({
    perDay: z.number().int().nullable().describe('About how many text segments a day the brand may send to T-Mobile customers, the daily cap the carriers publish; null where none is set yet.'),
    campaigns: z.string().describe('Which campaigns the brand may register, in plain words.'),
  }),
  vetting: z.object({ status: z.enum(['pending', 'vetted', 'failed', 'declined']), requestedAt: Instant.nullable() }).nullable().describe('A secondary vetting asked for after registration (a low-volume brand upgraded), while and once it is done.'),
  authentication: z
    .object({ status: z.enum(['pending', 'verified', 'expired', 'failed']), email: z.string().nullable(), retries: z.number().int() })
    .nullable()
    .describe("A public company's Authentication+: the carriers email its contact, who confirms the business; null for other brands."),
  code: z
    .object({ phone: z.string(), sentAt: Instant.nullable(), expiresAt: Instant.nullable(), resends: z.number().int() })
    .nullable()
    .describe("A sole proprietor's one-time confirmation texted to their mobile, while the brand waits for it."),
  appeal: z
    .object({
      status: z.enum(['requested', 'accepted', 'declined']),
      category: z.string(),
      filedAt: Instant,
      explanation: z.string().describe('Why the business says the finding is wrong, as it gave it, for the carrier’s support team.'),
      newVetting: z.boolean().describe('Asked as a new vetting: the score was older than 45 days, so it is vetted again at the vetting fee.'),
    })
    .nullable()
    .describe("The brand's appeal to the carriers: requested, then accepted once the carriers verify the business or score it again; one they decline leaves the brand as it was."),
  request: z
    .object({ kind: z.enum(['vet', 'appeal', 'delete']), status: z.enum(['with-support', 'done', 'declined']), reason: z.string().nullable(), requestedAt: Instant, decidedAt: Instant.nullable() })
    .nullable()
    .describe("The latest ask the carrier takes only through its support team (a vetting, an appeal, a deletion): with them, done, or declined with their reason. One at a time."),
  actions: z.array(BrandAction).describe('What can be done with the brand now.'),
  appealCategories: z.array(BrandAppealCategory).describe('What an appeal of the brand can ask the carriers to look at again now (a2p-brands.appeal category); empty when nothing can be appealed.'),
  scoreAppealRevets: z.boolean().describe(`Whether an appeal of the score now is a new vetting, its score being older than 45 days: charged the vetting fee rather than the appeal fee.`),
});

export const CampaignProblem = z.object({ errorCode: z.string().nullable(), description: z.string(), fields: z.array(z.string()) });
export const CampaignLimit = z.object({
  carrier: z.string(),
  perSecond: z.number().nonnegative().nullable(),
  perMinute: z.number().nonnegative().nullable(),
  perDay: z.number().nonnegative().nullable(),
  tier: z.string().nullable(),
  shared: z.boolean(),
});
export const MonthTier = z.enum(['standard', 'low-volume', 'sole-proprietor', 'charity', 'emergency', 'agents-franchises']);
export const CampaignUseCase = z.enum(CAMPAIGN_USE_CASES);

export const Campaign = z.object({
  id: Id,
  brandId: Id,
  useCase: z.string(),
  description: z.string(),
  samples: z.array(z.string()),
  optIn: z.string(),
  optOutReply: z.string(),
  helpReply: z.string(),
  privacyPolicyUrl: z.string().nullable(),
  termsUrl: z.string().nullable(),
  ageGated: z.boolean(),
  directLending: z.boolean(),
  optInKeywords: z.array(z.string()).describe('Words people text to opt in, filed with optInMessage; empty when none.'),
  optInMessage: z.string().nullable().describe('The reply to someone who texts an opt-in keyword; null when none.'),
  ...Review,
  status: z.enum(CAMPAIGN_STATUSES),
  numberIds: z.array(Id),
  numberRegistrations: z
    .array(z.object({ numberId: Id, status: z.enum(['pending', 'registered', 'failed']), reason: z.string().nullable() }))
    .describe("Where the carriers' registration of each of its numbers stands: a number texts only once registered."),
  problems: z.array(CampaignProblem).describe("Each problem the carrier found when it failed the campaign, in its words with the fields it names; empty otherwise."),
  limits: z.array(CampaignLimit).describe("The carriers' limits on its texts once approved; empty before."),
  filings: z.number().int().nonnegative().describe('How many times it was filed with the carriers; each was vetted again.'),
  maxNumbers: z.number().int().positive().nullable().describe("How many numbers it takes: one for a sole proprietor's; null, as many as the carrier lets it hold (Twilio's pool is 400 unless it approved more, and says when it is full)."),
  fees: z
    .object({ vettingItem: z.string(), vetting: Money.nullable(), monthItem: z.string(), month: Money.nullable(), monthTier: MonthTier })
    .describe("The Wallet items it is charged as, and about what each costs as our price book holds the carrier's fees now: the vetting (once a campaign, and again for one registered in its place) and each month from its approval until it is deleted. What is charged is settled at what the carrier billed."),
});

export const Registration = z.object({
  kind: z.enum(['brand', 'campaign']),
  subAccount: z.object({ id: Id, name: z.string() }),
  brand: Brand.nullable().describe('The brand, when kind is brand.'),
  campaign: Campaign.nullable().describe('The campaign, when kind is campaign.'),
});

export const TollFree =z.object({ id: Id, ...Review, status: z.enum(['pending', 'verified', 'rejected']) });

export const CallStatus = z.enum(['blocked', 'queued', 'ringing', 'in-progress', 'completed', 'missed', 'voicemail', 'forwarded', 'rejected', 'failed', 'busy']);
export type CallStatus = z.output<typeof CallStatus>;
export const LegKind = z.enum(['original', 'transfer', 'participant', 'forward']);

export const Call = z.object({
  id: Id,
  conversationId: Id.nullable(),
  contactId: Id.nullable(),
  channel: z.enum(['call', 'whatsapp']),
  channelAccountId: Id.nullable(),
  direction: z.enum(['inbound', 'outbound']),
  from: z.string(),
  to: z.string(),
  callerId: z.string(),
  status: CallStatus,
  statusDetail: z.string().nullable(),
  blockedReason: z.string().nullable(),
  userId: Id.nullable(),
  answeredBy: Id.nullable(),
  startedAt: Instant,
  answeredAt: Instant.nullable(),
  endedAt: Instant.nullable(),
  durationSeconds: z.number().int().nonnegative().nullable(),
  muted: z.boolean(),
  onHold: z.boolean(),
  emergency: z.boolean(),
  spam: z.boolean(),
  logged: z.boolean(),
  outcomeId: Id.nullable(),
  outcome: z.string().nullable(),
  notes: z.string().nullable(),
  menuOption: z.string().nullable(),
  legs: z.array(z.object({ to: z.string(), userId: Id.nullable(), state: z.string(), kind: LegKind })),
  recording: z.object({ state: z.enum(['off', 'recording', 'stopped', 'expired', 'not-consented', 'failed']), noticePlayed: z.boolean(), unavailable: z.literal(true).optional() }),
  transcription: z.object({ state: z.enum(['off', 'pending', 'ready', 'stopped', 'skipped']), reason: z.string().nullable() }),
  source: z.object({ poolId: Id, source: z.string().nullable(), page: z.string().nullable(), uncertain: z.boolean() }).nullable(),
  byAiAgent: z.boolean(),
  noVoicemail: z.literal(true).optional(),
});
export type Call = z.output<typeof Call>;

export const RecordingOut = z.object({
  callId: Id,
  url: z.url(),
  expiresAt: Instant,
  ready: z.boolean().default(false),
  durationSeconds: z.number().int().nonnegative(),
  startsWithNotice: z.boolean(),
  stoppedAtSecond: z.number().int().nonnegative().nullable(),
});

export const TranscriptOut = z.object({
  callId: Id,
  status: z.enum(['pending', 'ready', 'skipped']),
  reason: z.string().nullable(),
  segments: z.array(z.object({ speaker: z.enum(['contact', 'user', 'other']), userId: Id.nullable(), text: z.string(), atSecond: z.number().nonnegative() })),
  summary: z.string().nullable(),
  coversUntilSecond: z.number().nonnegative().nullable(),
});

export const Outcome = z.object({ id: Id, name: z.string(), deletedAt: Instant.nullable() });

export const PhoneSettings = z.object({
  localPresence: z.boolean(),
  likelySpam: z.enum(['ring', 'voicemail', 'reject']),
  outcomeRequired: z.boolean(),
  automaticLookups: z.boolean(),
  optOutFooter: z.boolean(),
  highRiskCountries: z.array(CountryCode),
  callCountries: z.array(CountryCode),
  recordingRetentionDays: z.number().int().positive(),
});
export type PhoneSettings = z.output<typeof PhoneSettings>;

export const UserPhoneSettings = z.object({ userId: Id, forwardCalls: Forwarding.nullable(), forwardTextsTo: PhoneNumber.nullable(), forwardTextsVerified: z.boolean() });

export const Greeting = z.object({
  owner: z.object({ kind: z.enum(['number', 'user']), id: Id }),
  kind: z.enum(['text', 'recording']),
  text: z.string().nullable(),
  contentType: z.string().nullable(),
});

export const DropRecording = z.object({ id: Id, name: z.string(), script: z.string() });
export const Drop = z.object({
  id: Id,
  contactId: Id,
  recordingId: Id,
  status: z.enum(['blocked', 'queued', 'delivered', 'failed']),
  statusDetail: z.string().nullable(),
  blockedReason: z.string().nullable(),
  messageId: Id.nullable(),
  awaitingReport: z.boolean(),
});

export const Block = z.object({ id: Id, number: PhoneNumber, createdAt: Instant });

export const ListPage = { cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).optional() };

export const Lookup = z.object({
  phone: PhoneNumber,
  lineType: z.enum(['mobile', 'landline', 'voip', 'unknown', 'invalid']),
  carrier: z.string().nullable(),
  checkedAt: Instant,
  cost: Money.nullable(),
});

export const VerifiedNumber = z.object({
  id: Id,
  number: PhoneNumber,
  status: z.enum(['pending', 'verified', 'failed']),
  attemptsLeft: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
  flow: z.enum(['spoken', 'keypad']),
  code: z.string().nullable(),
  reason: z.string().nullable(),
});

export const MenuOption = z.object({ key: z.string().regex(/^[0-9*#]$/), target: Target });
export const Menu = z.object({
  greeting: z.object({ text: z.string().optional(), audio: Upload.optional() }),
  options: z.array(MenuOption),
  holdMusic: z.boolean(),
  retries: z.number().int().nonnegative(),
  noInput: Target,
  hours: BusinessHours.nullable(),
  outsideHours: Target.nullable(),
});
export type Menu = z.output<typeof Menu>;

export const Ivr = z.object({
  id: Id,
  numberId: Id,
  name: z.string(),
  draft: Menu,
  live: Menu.nullable(),
  liveVersion: z.number().int().positive().nullable(),
  versions: z.array(z.object({ version: z.number().int().positive(), publishedAt: Instant })),
});

export const Pool = z.object({ id: Id, name: z.string(), numberIds: z.array(Id), ring: Target, script: z.string() });

export const TrackingSource = z.object({ id: Id, name: z.string(), numberId: Id.nullable(), createdAt: Instant });
