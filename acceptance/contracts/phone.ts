// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ChannelAccount } from './conversations.ts';
import {
  BusinessHours,
  CallType,
  CountryCode,
  Id,
  Instant,
  Money,
  PhoneNumber,
  PostalAddress,
  Purpose,
} from './shared-stage3.ts';
import { contract, z } from './shared.ts';

export { ChannelAccount };

export const Ability = z.enum(['sms', 'mms', 'voice']);
export const NumberType = z.enum(['local', 'mobile', 'toll-free']);

export const ReviewStatus = z.enum(['draft', 'pending', 'approved', 'rejected']);
export const Review = {
  status: ReviewStatus,
  rejectionReason: z.string().nullable(),
  rejectedField: z.string().nullable(),
};

export const Upload = z.object({ fileName: z.string().min(1), contentType: z.string().min(1), contentBase64: z.string() });

export const Target = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: Id }),
  z.object({ kind: z.literal('users'), userIds: z.array(Id).min(1), mode: z.enum(['all-at-once', 'round-robin']) }),
  z.object({ kind: z.literal('voicemail') }),
  z.object({ kind: z.literal('number'), number: z.string() }),
  z.object({ kind: z.literal('menu'), ivrId: Id }),
  z.object({ kind: z.literal('reject') }),
]);

export const Routing = z.object({
  ring: Target,
  ringSeconds: z.number().int().positive(),
  unanswered: Target,
  hours: BusinessHours.nullable(),
  outsideHours: Target.nullable(),
});

export const Forwarding = z.object({ to: z.string(), when: z.enum(['unanswered', 'always']), afterSeconds: z.number().int().positive().nullable() });

export const RecordingSettings = z.object({
  record: z.boolean(),
  transcribe: z.boolean(),
  notice: z.boolean(),
});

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
  monthlyPrice: Money.nullable(),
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
  tollFree: z.object({ status: z.enum(['pending', 'verified', 'rejected']), rejectionReason: z.string().nullable(), rejectedField: z.string().nullable() }).nullable(),
});

export const NumberList = contract({
  name: 'phone-numbers.list',
  input: z.object({ includeReleased: z.boolean().optional() }),
  output: z.object({ numbers: z.array(PhoneNumberRecord) }),
  errors: { forbidden: 'no view in the phone system' },
});

export const NumberSearch = contract({
  name: 'phone-numbers.search',
  input: z.object({
    country: CountryCode,
    areaCode: z.string().optional(),
    locality: z.string().optional(),
    contains: z.string().optional(),
    type: NumberType.optional(),
    abilities: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(Ability)).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
  output: z.object({ numbers: z.array(z.object({ number: PhoneNumber, country: CountryCode, type: NumberType, abilities: z.array(Ability), region: z.string().nullable(), locality: z.string().nullable(), monthlyPrice: Money })) }),
  errors: { forbidden: 'no manage-settings in the phone system' },
});

export const NumberBuy = contract({
  name: 'phone-numbers.buy',
  input: z.object({
    number: PhoneNumber,
    name: z.string().trim().min(1).optional(),
    emergencyAddress: PostalAddress.optional(),
    bundleId: Id.optional(),
  }),
  output: PhoneNumberRecord,
  errors: {
    forbidden: 'no manage-settings in the phone system',
    not_found: 'the bundle is missing or belongs to another Sub-account\'s Sending business',
    invalid_input: 'fields[].path "number": the carrier does not offer it; "bundleId": the country needs an approved regulatory bundle first (the message says so and how to start one)',
    quota_exceeded: 'the Wallet cannot cover the first month (the message says the Wallet is short, with a way to fund it), or a new Account is at its cap on numbers (the message names the cap and how it rises)',
    approval_required: 'an agent above its Grant\'s money cap',
  },
});

export const NumberUpdate = contract({
  name: 'phone-numbers.update',
  input: z.object({
    id: Id,
    name: z.string().trim().min(1).optional(),
    routing: Routing.partial().optional(),
    forwarding: Forwarding.partial({ afterSeconds: true }).nullable().optional(),
    recording: RecordingSettings.partial().optional(),
  }),
  output: PhoneNumberRecord,
  errors: {
    forbidden: 'no manage-settings in the phone system',
    invalid_input:
      'fields[].path "forwarding.to" or "routing.<...>.number": not a valid number, or forwarding that would loop back to one of our numbers (the message says so); "recording.notice": the notice cannot be turned off while recording or transcription is on',
  },
});

export const NumberRelease = contract({
  name: 'phone-numbers.release',
  input: z.object({ id: Id }),
  output: PhoneNumberRecord,
  errors: { forbidden: 'no manage-settings in the phone system' },
});

export const NumberRestore = contract({
  name: 'phone-numbers.restore',
  input: z.object({ id: Id }),
  output: PhoneNumberRecord,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "id": released more than 30 days ago, so it has gone back to the carrier' },
});

export const NumberMove = contract({
  name: 'phone-numbers.move',
  input: z.object({ id: Id, toSubAccountId: Id }),
  output: PhoneNumberRecord,
  errors: {
    forbidden: 'no manage-settings in the phone system',
    not_found: 'the target Sub-account is outside the caller\'s reach or in another Account',
    invalid_input: 'fields[].path "toSubAccountId": registered with the other carrier group (the message says the carrier cannot move numbers between groups)',
  },
});

export const NumberAssign = contract({
  name: 'phone-numbers.assign',
  input: z.object({ id: Id, userIds: z.array(Id).optional(), default: z.boolean().optional() }),
  output: PhoneNumberRecord,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "userIds.<n>": the User does not reach the Sub-account' },
});

export const DisplayNameSet = contract({
  name: 'phone-numbers.display-name.set',
  input: z.object({ id: Id, name: z.string().trim().min(1) }),
  output: PhoneNumberRecord,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "name": longer than 15 characters (the message names the limit)' },
});

export const EmergencyAddressSet = contract({
  name: 'phone-numbers.emergency-address.set',
  input: z.object({ id: Id, address: PostalAddress }),
  output: PhoneNumberRecord,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "address": the carrier cannot validate it (the message gives the carrier\'s reason)' },
});

export const LinkCampaign = contract({
  name: 'phone-numbers.link-campaign',
  input: z.object({ id: Id, campaignId: Id }),
  output: PhoneNumberRecord,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "campaignId": the campaign is not approved' },
});

export const PortOutPin = contract({
  name: 'phone-numbers.port-out-pin',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, pin: z.string().min(4) }),
  errors: { forbidden: 'no manage-settings in the phone system', approval_required: 'an internal agent: the PIN lets the number leave' },
});

export const Port = z.object({
  id: Id,
  numbers: z.array(PhoneNumber),
  ...Review,
  status: z.enum(['submitted', 'in-progress', 'completed', 'rejected', 'cancelled']),
  channelAccountIds: z.array(Id),
  submittedAt: Instant,
});

export const PortCreate = contract({
  name: 'phone-ports.create',
  input: z.object({
    numbers: z.array(PhoneNumber).min(1),
    carrier: z.string().min(1),
    accountNumber: z.string().min(1),
    accountPin: z.string().optional(),
    authorisedName: z.string().min(1),
    address: PostalAddress,
    authorisation: Upload.optional(),
    replaces: Id.optional(),
  }),
  output: Port,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "authorisation": the signed authorisation is missing (the message names it)' },
});

export const PortGet = contract({ name: 'phone-ports.get', input: z.object({ id: Id }), output: Port, errors: {} });

export const Bundle = z.object({
  id: Id,
  sendingBusinessId: Id,
  country: CountryCode,
  numberType: NumberType,
  ...Review,
  status: z.enum(['draft', 'in-review', 'approved', 'rejected']),
  address: PostalAddress.nullable(),
  documents: z.array(z.object({ id: Id, kind: z.string(), fileName: z.string() })),
});

export const BundleCreate = contract({
  name: 'regulatory-bundles.create',
  input: z.object({
    country: CountryCode,
    numberType: NumberType,
    businessName: z.string().min(1),
    address: PostalAddress.optional(),
    documents: z.array(Upload.extend({ kind: z.string().min(1) })).default([]),
  }),
  output: Bundle,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "address": missing or not in the required place; "documents": a required document is missing (the message names it)' },
});

export const BundleUpdate = contract({
  name: 'regulatory-bundles.update',
  input: z.object({ id: Id, address: PostalAddress.optional(), documents: z.array(Upload.extend({ kind: z.string().min(1) })).optional(), submit: z.boolean().default(true) }),
  output: Bundle,
  errors: { forbidden: 'no manage-settings in the phone system' },
});

export const BundleGet = contract({ name: 'regulatory-bundles.get', input: z.object({ id: Id }), output: Bundle, errors: { not_found: 'missing or another Sub-account\'s' } });

export const EmergencyContactsSet = contract({
  name: 'emergency-contacts.set',
  input: z.object({ userIds: z.array(Id) }),
  output: z.object({ userIds: z.array(Id) }),
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "userIds.<n>": not a User of the Account' },
});

export const Brand = z.object({
  id: Id,
  sendingBusinessId: Id,
  type: z.enum(['standard', 'low-volume', 'sole-proprietor']),
  legalName: z.string(),
  taxId: z.string().nullable(),
  ...Review,
  status: z.enum(['draft', 'pending', 'in-review', 'awaiting-code', 'approved', 'rejected', 'suspended', 'deleting', 'deleted']),
  carrierGroup: z.enum(['standard', 'light']),
  carrierGroupChangeable: z.literal(false),
  fee: Money.nullable(),
});

const BrandValues = {
  type: z.enum(['standard', 'low-volume', 'sole-proprietor']),
  legalName: z.string().min(1),
  taxId: z.string().optional(),
  entityType: z.enum(['corporation', 'llc', 'partnership', 'co-operative', 'non-profit', 'government', 'sole-proprietorship']).optional(),
  address: PostalAddress.optional(),
  website: z.string().optional(),
  contact: z.object({ name: z.string(), email: z.string(), phone: PhoneNumber }),
};

export const BrandCreate = contract({
  name: 'a2p-brands.create',
  input: z.object({ ...BrandValues, shareFrom: Id.optional() }),
  output: Brand,
  errors: {
    forbidden: 'no manage-settings in the phone system',
    not_found: '"shareFrom" names a brand of a Sending business this Sub-account does not share',
    invalid_input: 'fields[].path "address": missing (the message names it); "taxId": missing for a standard brand',
    quota_exceeded: 'the Wallet cannot cover the fee',
  },
});

export const BrandUpdate = contract({
  name: 'a2p-brands.update',
  input: z.object({
    id: Id,
    legalName: z.string().min(1).optional(),
    taxId: z.string().optional(),
    address: PostalAddress.optional(),
    code: z.string().optional(),
    resubmit: z.boolean().default(false),
  }),
  output: Brand,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "code": wrong' },
});

export const BrandGet = contract({ name: 'a2p-brands.get', input: z.object({ id: Id }), output: Brand, errors: {} });

export const CampaignUseCase = z.enum([
  'appointment-reminders',
  'customer-care',
  'marketing',
  'notifications',
  'delivery-notifications',
  'two-factor',
  'security-alerts',
  'fraud-alerts',
  'higher-education',
  'polling-voting',
  'public-service-announcements',
  'mixed',
  'low-volume-mixed',
  'charity',
  'emergency',
  'k12-education',
  'proxy',
  'social',
  'agents-franchises',
]);

export const CampaignUnoffered = z.enum(['political', 'sweepstakes']);

export const CampaignMonthTier = z.enum(['standard', 'low-volume', 'sole-proprietor', 'charity', 'emergency', 'agents-franchises']);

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
  optInKeywords: z.array(z.string()),
  optInMessage: z.string().nullable(),
  ...Review,
  status: z.enum(['draft', 'pending', 'approved', 'rejected', 'suspended', 'expired']),
  numberIds: z.array(Id),
  numberRegistrations: z.array(z.object({ numberId: Id, status: z.enum(['pending', 'registered', 'failed']), reason: z.string().nullable() })),
  problems: z.array(z.object({ errorCode: z.string().nullable(), description: z.string(), fields: z.array(z.string()) })),
  limits: z.array(z.object({ carrier: z.string(), perSecond: z.number().nullable(), perMinute: z.number().nullable(), perDay: z.number().nullable(), tier: z.string().nullable(), shared: z.boolean() })),
  filings: z.number().int().nonnegative(),
  maxNumbers: z.number().int().positive().nullable(),
  fees: z.object({ vettingItem: z.string(), vetting: Money.nullable(), monthItem: z.string(), month: Money.nullable(), monthTier: CampaignMonthTier }),
});

const CampaignPolicies = {
  privacyPolicyUrl: z.string().optional(),
  termsUrl: z.string().optional(),
  ageGated: z.boolean().optional(),
  directLending: z.boolean().optional(),
  optInKeywords: z.array(z.string()).optional(),
  optInMessage: z.string().optional(),
};

export const CampaignUseCases = contract({
  name: 'a2p-campaigns.use-cases',
  input: z.object({ brandId: Id }),
  output: z.object({
    brandId: Id,
    soleProprietor: z.boolean(),
    fromCarrier: z.boolean(),
    vettingItem: z.string(),
    vettingFee: Money.nullable(),
    useCases: z.array(
      z.object({
        useCase: z.union([CampaignUseCase, CampaignUnoffered]),
        kind: z.enum(['standard', 'special']),
        offered: z.boolean(),
        why: z.string().nullable(),
        review: z.enum(['post-approval', 'non-profit']).nullable(),
        starter: z.boolean(),
        wording: z.object({ description: z.string().nullable(), samples: z.array(z.string()), optIn: z.string().nullable(), optOutReply: z.string(), helpReply: z.string() }).nullable(),
        monthTier: CampaignMonthTier.nullable(),
        monthItem: z.string().nullable(),
        monthlyFee: Money.nullable(),
        maxNumbers: z.number().int().positive().nullable(),
      }),
    ),
  }),
  errors: {},
});

export const CampaignCreate = contract({
  name: 'a2p-campaigns.create',
  input: z.object({
    brandId: Id,
    starter: z.string().optional(),
    useCase: CampaignUseCase.optional(),
    description: z.string().optional(),
    samples: z.array(z.string()).optional(),
    optIn: z.string().optional(),
    optOutReply: z.string().optional(),
    helpReply: z.string().optional(),
    ...CampaignPolicies,
    submit: z.boolean().default(true),
  }),
  output: Campaign,
  errors: {
    forbidden: 'no manage-settings in the phone system',
    invalid_input: 'fields[].path "brandId": the brand is not approved yet (the message says so); "useCase": one the brand may not register (the message says why)',
    quota_exceeded: 'the Wallet cannot cover the fee',
  },
});

export const CampaignUpdate = contract({
  name: 'a2p-campaigns.update',
  input: z.object({
    id: Id,
    useCase: CampaignUseCase.optional(),
    description: z.string().optional(),
    samples: z.array(z.string()).optional(),
    optIn: z.string().optional(),
    optOutReply: z.string().optional(),
    helpReply: z.string().optional(),
    ...CampaignPolicies,
    submit: z.boolean().default(true),
  }),
  output: Campaign,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "id": the campaign is under review, approved, suspended or expired (the message says to delete it and register another)', quota_exceeded: 'the Wallet cannot cover the fee' },
});

export const CampaignDelete = contract({
  name: 'a2p-campaigns.delete',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, numberIds: z.array(Id) }),
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "id": a suspended campaign, which the carriers do not let be deleted, or the carrier refused (the message says why)' },
});

export const CampaignGet = contract({ name: 'a2p-campaigns.get', input: z.object({ id: Id }), output: Campaign, errors: {} });

export const TollFreeVerify = contract({
  name: 'toll-free.verify',
  input: z.object({
    id: Id,
    useCase: z.string().min(1),
    samples: z.array(z.string()).min(1),
    optIn: z.string().min(1),
    privacyPolicyUrl: z.string().optional(),
    termsUrl: z.string().optional(),
  }),
  output: z.object({ id: Id, ...Review, status: z.enum(['pending', 'verified', 'rejected']) }),
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "id": not a toll-free number; "business.registrationNumber": none for a business other than a sole proprietor' },
});

export const BlockedReason = z.string();

export const CallStatus = z.enum([
  'blocked',
  'queued',
  'ringing',
  'in-progress',
  'completed',
  'missed',
  'voicemail',
  'forwarded',
  'rejected',
  'failed',
  'busy',
]);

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
  blockedReason: BlockedReason.nullable(),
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
  legs: z.array(z.object({ to: z.string(), userId: Id.nullable(), state: z.string(), kind: z.enum(['original', 'transfer', 'participant', 'forward']) })),
  recording: z.object({ state: z.enum(['off', 'recording', 'stopped', 'expired', 'not-consented']), noticePlayed: z.boolean() }),
  transcription: z.object({ state: z.enum(['off', 'pending', 'ready', 'stopped', 'skipped']), reason: z.string().nullable() }),
  source: z.object({ poolId: Id, source: z.string().nullable(), page: z.string().nullable(), uncertain: z.boolean() }).nullable(),
});

export const CallStart = contract({
  name: 'calls.start',
  input: z.object({
    contactId: Id.optional(),
    to: z.string().optional(),
    channelAccountId: Id.optional(),
    channel: z.enum(['call', 'whatsapp']).default('call'),
    purpose: Purpose.optional(),
    callType: CallType.default('live'),
    requestPermission: z.boolean().optional(),
    verifiedNumberId: Id.optional(),
  }),
  output: Call,
  errors: {
    forbidden: 'no send in Conversations (never for 911), or an agent placing 911',
    not_found: 'the Contact or Channel account is missing or in another Sub-account',
    invalid_input:
      'fields[].path "to": a high-risk destination that is off (the message says an Admin can turn it on); "channelAccountId": the number needs an emergency address first, cannot call, or the WhatsApp user has not allowed calls (the message offers the permission request); "outcomeId": the previous call needs an outcome first',
    approval_required: 'an agent outside its Grant\'s money cap',
  },
});

export const CallList = contract({
  name: 'calls.list',
  input: z.object({ ringing: z.boolean().optional(), contactId: Id.optional(), direction: z.enum(['inbound', 'outbound']).optional(), cursor: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }),
  output: z.object({ calls: z.array(Call), cursor: z.string().nullable() }),
  errors: {},
});

export const CallAnswer = contract({
  name: 'calls.answer',
  input: z.object({ id: Id }),
  output: Call,
  errors: { invalid_input: 'fields[].path "id": no longer ringing for the caller', forbidden: 'no send in Conversations' },
});

export const CallUpdate = contract({
  name: 'calls.update',
  input: z.object({ id: Id, muted: z.boolean().optional(), onHold: z.boolean().optional(), digits: z.string().optional(), outcomeId: Id.nullable().optional(), notes: z.string().optional() }),
  output: Call,
  errors: { invalid_input: 'fields[].path "outcomeId": no such outcome; "digits": not keypad keys' },
});

export const CallTransfer = contract({
  name: 'calls.transfer',
  input: z.object({
    id: Id,
    to: z.union([z.object({ userId: Id }), z.object({ number: z.string() }), z.object({ ivrId: Id, option: z.string() })]),
    warm: z.boolean().default(false),
  }),
  output: Call,
  errors: { invalid_input: 'fields[].path "to": a User who cannot take the Sub-account\'s calls, or a destination that is off (the message says which)' },
});

export const CallAddParticipant = contract({
  name: 'calls.add-participant',
  input: z.object({ id: Id, number: z.string().optional(), userId: Id.optional() }),
  output: Call,
  errors: { invalid_input: 'fields[].path "number": not valid or a destination that is off' },
});

export const RecordingStop = contract({
  name: 'calls.recording.stop',
  input: z.object({ id: Id }),
  output: Call,
  errors: {},
});

export const RecordingGet = contract({
  name: 'calls.recording.get',
  input: z.object({ callId: Id }),
  output: z.object({
    callId: Id,
    url: z.url(),
    expiresAt: Instant,
    durationSeconds: z.number().int().nonnegative(),
    startsWithNotice: z.boolean(),
    stoppedAtSecond: z.number().int().nonnegative().nullable(),
  }),
  errors: { not_found: 'no recording, expired, or a call the caller may not see' },
});

export const TranscriptGet = contract({
  name: 'calls.transcript.get',
  input: z.object({ callId: Id }),
  output: z.object({
    callId: Id,
    status: z.enum(['pending', 'ready', 'skipped']),
    reason: z.string().nullable(),
    segments: z.array(z.object({ speaker: z.enum(['contact', 'user', 'other']), userId: Id.nullable(), text: z.string(), atSecond: z.number().nonnegative() })),
    summary: z.string().nullable(),
    coversUntilSecond: z.number().nonnegative().nullable(),
  }),
  errors: { not_found: 'no transcript, or a call the caller may not see' },
});

export const CallLog = contract({
  name: 'calls.log',
  input: z.object({
    contactId: Id,
    direction: z.enum(['inbound', 'outbound']),
    number: z.string().optional(),
    at: Instant,
    durationSeconds: z.number().int(),
    outcome: z.string().optional(),
    note: z.string().optional(),
  }),
  output: Call,
  errors: { forbidden: 'no edit in Conversations, or an App without the scope', not_found: 'the Contact is missing or in another Sub-account', invalid_input: 'fields[].path "durationSeconds": negative' },
});

export const Outcome = z.object({ id: Id, name: z.string(), deletedAt: Instant.nullable() });

export const OutcomeCreate = contract({
  name: 'call-outcomes.create',
  input: z.object({ name: z.string().trim().min(1) }),
  output: Outcome,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "name": taken' },
});
export const OutcomeUpdate = contract({
  name: 'call-outcomes.update',
  input: z.object({ id: Id, name: z.string().trim().min(1) }),
  output: Outcome,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "name": taken' },
});
export const OutcomeDelete = contract({ name: 'call-outcomes.delete', input: z.object({ id: Id }), output: Outcome, errors: { forbidden: 'no manage-settings in the phone system' } });

export const PhoneSettings = z.object({
  localPresence: z.boolean(),
  likelySpam: z.enum(['ring', 'voicemail', 'reject']),
  outcomeRequired: z.boolean(),
  automaticLookups: z.boolean(),
  optOutFooter: z.boolean(),
  highRiskCountries: z.array(CountryCode),
  recordingRetentionDays: z.number().int().positive(),
});

export const SettingsUpdate = contract({
  name: 'phone-settings.update',
  input: PhoneSettings.partial(),
  output: PhoneSettings,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "localPresence": the Sub-account has fewer than two voice numbers (the message says so)' },
});

export const UserPhoneSettings = z.object({
  userId: Id,
  forwardCalls: Forwarding.nullable(),
  forwardTextsTo: PhoneNumber.nullable(),
  forwardTextsVerified: z.boolean(),
});

export const UserSettingsUpdate = contract({
  name: 'users.phone-settings.update',
  input: z.object({ userId: Id.optional(), forwardCalls: Forwarding.partial({ afterSeconds: true }).nullable().optional(), forwardTextsTo: z.string().nullable().optional(), forwardTextsCode: z.string().optional(), forwardTextsNewCode: z.boolean().optional() }),
  output: UserPhoneSettings,
  errors: { forbidden: 'another User\'s settings without manage-settings in the phone system', invalid_input: 'fields[].path "forwardTextsTo" or "forwardCalls.to": not a valid number, or no code can be texted there; "forwardTextsCode": wrong (the message says how many tries are left)' },
});

export const Greeting = z.object({ owner: z.object({ kind: z.enum(['number', 'user']), id: Id }), kind: z.enum(['text', 'recording']), text: z.string().nullable(), contentType: z.string().nullable() });

export const GreetingSet = contract({
  name: 'voicemail.greeting.set',
  input: z.object({ numberId: Id.optional(), text: z.string().optional(), audio: Upload.optional() }),
  output: Greeting,
  errors: { forbidden: 'a number\'s greeting without manage-settings in the phone system', invalid_input: 'fields[].path "audio.contentType": not an accepted type (the message names them: MP3 and WAV)' },
});

export const DropRecording = z.object({ id: Id, name: z.string(), script: z.string() });

export const DropRecordingCreate = contract({
  name: 'voicemail-drops.recordings.create',
  input: z.object({ name: z.string().trim().min(1), script: z.string().min(1), audio: Upload.optional() }),
  output: DropRecording,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "script": does not name the Sending business (the message says a drop must)' },
});

export const Drop = z.object({
  id: Id,
  contactId: Id,
  recordingId: Id,
  status: z.enum(['blocked', 'queued', 'delivered', 'failed']),
  statusDetail: z.string().nullable(),
  blockedReason: BlockedReason.nullable(),
  messageId: Id.nullable(),
});

export const DropSend = contract({
  name: 'voicemail-drops.send',
  input: z.object({ contactId: Id, recordingId: Id, channelAccountId: Id.optional(), purpose: Purpose.default('marketing') }),
  output: Drop,
  errors: { forbidden: 'no send in Conversations', not_found: 'the Contact, recording or number is missing or another Sub-account\'s' },
});

export const Block = z.object({ id: Id, number: PhoneNumber, createdAt: Instant });

export const BlockCreate = contract({
  name: 'phone-blocks.create',
  input: z.object({ number: z.string() }),
  output: Block,
  errors: { forbidden: 'no edit in Conversations', invalid_input: 'fields[].path "number": one of the Sub-account\'s own numbers, or not valid' },
});
export const BlockDelete = contract({ name: 'phone-blocks.delete', input: z.object({ id: Id }), output: Block, errors: { forbidden: 'no edit in Conversations' } });

export const Lookup = z.object({
  phone: PhoneNumber,
  lineType: z.enum(['mobile', 'landline', 'voip', 'unknown', 'invalid']),
  carrier: z.string().nullable(),
  checkedAt: Instant,
  cost: Money,
});

export const LookupRun = contract({
  name: 'phone-lookups.run',
  input: z.object({ contactId: Id, phone: z.string().optional() }),
  output: Lookup,
  errors: { forbidden: 'no edit in Contacts', not_found: 'the Contact is missing or out of reach' },
});

export const PhoneOnContact = z.object({ value: z.string(), lookup: Lookup.nullable() });

export const VerifiedNumber = z.object({
  id: Id,
  number: PhoneNumber,
  status: z.enum(['pending', 'verified', 'failed']),
  attemptsLeft: z.number().int().nonnegative(),
  flow: z.enum(['spoken', 'keypad']),
  code: z.string().nullable(),
  reason: z.string().nullable(),
});

export const VerifiedCreate = contract({
  name: 'verified-numbers.create',
  input: z.object({ number: PhoneNumber }),
  output: VerifiedNumber,
  errors: { invalid_input: 'fields[].path "number": one of our numbers already' },
});

export const VerifiedVerify = contract({
  name: 'verified-numbers.verify',
  input: z.object({ id: Id, code: z.string() }),
  output: VerifiedNumber,
  errors: { invalid_input: 'fields[].path "code": wrong (the message says how many tries are left, or that a new code is needed)' },
});

export const VerifiedList = contract({
  name: 'verified-numbers.list',
  input: z.object({ cursor: z.string().optional(), limit: z.number().int().positive().optional() }),
  output: z.object({ verifiedNumbers: z.array(VerifiedNumber), cursor: z.string().nullable() }),
  errors: { forbidden: 'no view in the phone system' },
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

export const Ivr = z.object({
  id: Id,
  numberId: Id,
  name: z.string(),
  draft: Menu,
  liveVersion: z.number().int().positive().nullable(),
  versions: z.array(z.object({ version: z.number().int().positive(), publishedAt: Instant })),
});

export const IvrCreate = contract({
  name: 'ivr.create',
  input: z.object({ numberId: Id, name: z.string().trim().min(1), menu: Menu.partial().optional() }),
  output: Ivr,
  errors: { forbidden: 'no manage-settings in the phone system' },
});
export const IvrUpdate = contract({
  name: 'ivr.update',
  input: z.object({ id: Id, menu: Menu.partial() }),
  output: Ivr,
  errors: { forbidden: 'no manage-settings in the phone system' },
});
export const IvrPublish = contract({
  name: 'ivr.publish',
  input: z.object({ id: Id }),
  output: Ivr,
  errors: { forbidden: 'no manage-settings in the phone system', invalid_input: 'fields[].path "menu.options.<n>": a target that no longer exists, such as a User who has left (the message names the option)' },
});
export const IvrRestore = contract({
  name: 'ivr.versions.restore',
  input: z.object({ id: Id, version: z.number().int().positive() }),
  output: Ivr,
  errors: { forbidden: 'no manage-settings in the phone system' },
});

export const Pool = z.object({ id: Id, name: z.string(), numberIds: z.array(Id), ring: Target, script: z.string() });

export const PoolCreate = contract({
  name: 'number-pools.create',
  input: z.object({ name: z.string().trim().min(1), size: z.number().int().min(1).max(50), areaCode: z.string().optional(), ring: Target }),
  output: Pool,
  errors: { forbidden: 'no manage-settings in the phone system', quota_exceeded: 'the Wallet cannot cover the numbers (the message says the Wallet is short)' },
});
export const PoolUpdate = contract({
  name: 'number-pools.update',
  input: z.object({ id: Id, name: z.string().optional(), size: z.number().int().min(1).max(50).optional(), ring: Target.optional() }),
  output: Pool,
  errors: { forbidden: 'no manage-settings in the phone system', quota_exceeded: 'the Wallet cannot cover the added numbers' },
});
export const PoolGet = contract({ name: 'number-pools.get', input: z.object({ id: Id }), output: Pool, errors: { not_found: 'missing or another Sub-account\'s' } });
export const PoolShow = contract({
  name: 'number-pools.show',
  input: z.object({ poolId: Id, source: z.string().max(500).optional(), page: z.string().max(2000).optional(), visitor: z.string().min(8).max(200).optional() }),
  output: z.object({ numberId: Id, number: z.string(), uncertain: z.boolean() }),
  errors: { not_found: "from a session, a pool id no Sub-account has or another Sub-account's", unauthenticated: 'with no session, an id that names no pool (the token names nothing), answered alike for every such id', invalid_input: 'fields[].path "poolId": the pool has no number in service' },
});

export const SmsEstimate = contract({
  name: 'phone.sms.estimate',
  input: z.object({ body: z.string(), contactId: Id.optional(), channelAccountId: Id.optional() }),
  output: z.object({
    segments: z.number().int().nonnegative(),
    encoding: z.enum(['gsm-7', 'ucs-2']),
    cost: Money,
    footer: z.string().nullable(),
  }),
  errors: {},
});

export const TrackingSource = z.object({ id: Id, name: z.string(), numberId: Id.nullable(), createdAt: Instant });

export const SourceAssign = contract({
  name: 'call-tracking.sources.assign',
  input: z.object({ numberId: Id, source: z.string().trim().min(1) }),
  output: TrackingSource,
  errors: {
    forbidden: 'no manage-settings in Reporting',
    not_found: 'the number is missing or another Sub-account\'s',
    invalid_input: 'fields[].path "numberId": the number is in a number pool (the message says so), or already serves another source',
  },
});

export const SourceUpdate = contract({
  name: 'call-tracking.sources.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), numberId: Id.nullable().optional() }),
  output: TrackingSource,
  errors: { forbidden: 'no manage-settings in Reporting', not_found: 'missing or another Sub-account\'s' },
});

export const EventsReceive = contract({
  name: 'phone.events.receive',
  input: z.object({
    provider: z.string().min(1),
    connection: z.string().min(1),
    payload: z.string().min(2),
    signature: z.string().min(1),
  }),
  output: z.object({
    eventId: z.string(),
    type: z.enum(['call', 'review']),
    applied: z.boolean(),
    callId: Id.nullable(),
    review: z.object({ kind: z.string(), id: Id }).nullable(),
    instructions: z.string().nullable(),
  }),
  errors: {
    unauthenticated: 'a missing or bad signature, a connection that is not live, input that does not parse, or any principal but the provider: nothing is recorded',
  },
});

export const CallStatusReport = contract({
  name: 'calls.status.report',
  input: z.object({
    callId: Id.optional(),
    carrierCallId: z.string().min(1),
    leg: z.string().optional(),
    event: z.enum(['ringing', 'answered', 'completed', 'no-answer', 'busy', 'failed', 'digits', 'speech', 'voicemail', 'recording', 'drop-delivered', 'drop-failed']),
    from: z.string().optional(),
    to: z.string().optional(),
    channel: z.enum(['call', 'whatsapp']).optional(),
    spam: z.boolean().optional(),
    digits: z.string().optional(),
    words: z.string().optional(),
    recording: z.object({ contentType: z.string(), contentBase64: z.string(), seconds: z.number().int().nonnegative() }).optional(),
    durationSeconds: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
    at: Instant.optional(),
  }),
  output: Call,
  errors: {
    not_found: 'no call of the reporting connection with that id, or in another Sub-account',
    invalid_input: 'fields[].path "from": missing for a call ringing in; "to": not one of the Sub-account\'s numbers',
  },
});

export const ReviewKind = z.enum(['regulatory-bundle', 'a2p-brand', 'a2p-campaign', 'toll-free', 'port', 'display-name', 'emergency-address']);

export const ReviewReport = contract({
  name: 'registrations.review.report',
  input: z.object({
    kind: ReviewKind,
    carrierId: z.string().min(1),
    outcome: z.enum(['approved', 'rejected', 'suspended', 'expired']),
    reason: z.string().trim().min(1).optional(),
    field: z.string().optional(),
  }),
  output: z.object({ kind: ReviewKind, id: Id, ...Review, status: z.enum(['draft', 'pending', 'approved', 'rejected', 'suspended', 'expired']) }),
  errors: {
    not_found: 'nothing of that kind and carrier id under the reporting connection, or in another Sub-account',
    invalid_input: 'fields[].path "reason": missing for rejected',
  },
});

export const PHONE_CONTRACTS = [
  SourceAssign,
  SourceUpdate,
  NumberList,
  NumberSearch,
  NumberBuy,
  NumberUpdate,
  NumberRelease,
  NumberRestore,
  NumberMove,
  NumberAssign,
  DisplayNameSet,
  EmergencyAddressSet,
  LinkCampaign,
  PortOutPin,
  PortCreate,
  PortGet,
  BundleCreate,
  BundleUpdate,
  BundleGet,
  EmergencyContactsSet,
  BrandCreate,
  BrandUpdate,
  BrandGet,
  CampaignUseCases,
  CampaignCreate,
  CampaignGet,
  CampaignUpdate,
  CampaignDelete,
  TollFreeVerify,
  CallStart,
  CallAnswer,
  CallUpdate,
  CallTransfer,
  CallAddParticipant,
  RecordingStop,
  RecordingGet,
  TranscriptGet,
  CallLog,
  OutcomeCreate,
  OutcomeUpdate,
  OutcomeDelete,
  SettingsUpdate,
  UserSettingsUpdate,
  GreetingSet,
  DropRecordingCreate,
  DropSend,
  BlockCreate,
  BlockDelete,
  LookupRun,
  VerifiedCreate,
  VerifiedVerify,
  VerifiedList,
  IvrCreate,
  IvrUpdate,
  IvrPublish,
  IvrRestore,
  PoolCreate,
  PoolUpdate,
  PoolGet,
  PoolShow,
  SmsEstimate,
  EventsReceive,
  CallStatusReport,
  ReviewReport,
] as const;
