// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ChannelKind, ConsentDecision, ConsentRefusal, ConsentState, CountryCode, Destination, Instant, PageInput, PostalAddress, Purpose, TimeZone, ZonedInstant, page } from './shared-stage3.ts';
import { Id, PrincipalRef, contract, jsonParam, z } from './shared.ts';

export { ConsentRefusal, ConsentState };

export const SendingBusiness = z.object({
  id: Id,
  name: z.string(),
  setUp: z.boolean(),
  companyNumber: z.string().nullable(),
  taxId: z.string().nullable(),
  country: CountryCode.nullable(),
  postalAddress: PostalAddress.nullable(),
  subAccountIds: z.array(Id),
  trashedSubAccountIds: z.array(Id),
  version: z.number().int(),
});

const Legal = {
  name: z.string().trim().min(1),
  companyNumber: z.string().trim().min(1).optional(),
  taxId: z.string().trim().min(1).optional(),
  country: CountryCode,
  postalAddress: PostalAddress,
};

export const SendingBusinessCreate = contract({
  name: 'sending-businesses.create',
  input: z.object(Legal),
  output: SendingBusiness,
  errors: {
    forbidden: 'no manage-settings in Conversations',
    invalid_input:
      'fields[].path "companyNumber": neither a company number nor a tax id is given (the message names both); "country", "postalAddress.<field>": missing or not valid; "name": empty; the Sub-account\'s Sending business is already set up (the message says to change it with sending-businesses.update)',
  },
});

export const SendingBusinessUpdate = contract({
  name: 'sending-businesses.update',
  input: z.object({
    id: Id.optional(),
    version: z.number().int().optional(),
    name: Legal.name.optional(),
    companyNumber: z.string().trim().min(1).nullable().optional(),
    taxId: z.string().trim().min(1).nullable().optional(),
    country: CountryCode.optional(),
    postalAddress: PostalAddress.optional(),
  }),
  output: SendingBusiness,
  errors: {
    forbidden: 'no manage-settings in Conversations',
    not_found: 'the Sending business is not one the session\'s Sub-account or Account uses',
    invalid_input:
      'fields[].path "companyNumber": clearing it leaves neither a company number nor a tax id on a set-up Sending business; "version": a conflict; "postalAddress.<field>": not valid',
  },
});

export const SendingBusinessShare = contract({
  name: 'sending-businesses.share',
  input: z.object({ id: Id, subAccountId: Id }),
  output: SendingBusiness,
  errors: {
    forbidden: 'no manage-settings in Conversations at Account scope',
    not_found: 'the Sending business or the Sub-account is not in the Account',
    invalid_input:
      'fields[].path "subAccountId": the Sub-account\'s own Sending business does not hold the same company number or tax id (the message says Sub-accounts share a Sending business only when they are the same legal entity); a Sub-account that already sends under this one is kept: it succeeds and changes nothing',
  },
});

export const SendingBusinessList = contract({
  name: 'sending-businesses.list',
  input: PageInput,
  output: page('sendingBusinesses', SendingBusiness),
  errors: {},
});

export const EntryKind = z.enum([
  'consent',
  'withdrawal',
  'dnd',
  'carrier-block',
  'carrier-unblock',
]);

export const Evidence = z.object({
  pageUrl: z.string().nullable(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  reply: z.string().nullable(),
  recordingFileId: Id.nullable(),
  confirmation: z
    .object({ requestedAt: Instant, requestWording: z.string(), confirmedAt: Instant.nullable(), reply: z.string().nullable() })
    .nullable(),
});

export const LedgerEntry = z.object({
  id: Id,
  kind: EntryKind,
  sendingBusinessId: Id,
  contactId: Id.nullable(),
  destination: Destination.nullable(),
  destinationHash: z.string().min(1),
  channel: ChannelKind.nullable(),
  purpose: Purpose.nullable(),
  dnd: z.enum(['on', 'off']).optional(),
  written: z.boolean(),
  awaitingConfirmation: z.boolean(),
  source: z.string(),
  wording: z.string().nullable(),
  wordingVersion: z.string().nullable(),
  words: z.string().nullable(),
  evidence: Evidence,
  note: z.string().nullable(),
  at: ZonedInstant,
  recordedAt: Instant,
  recordedBy: PrincipalRef,
  erased: z.boolean(),
});

const EvidenceInput = z.object({
  pageUrl: z.string().optional(),
  ipAddress: z.string().optional(),
  userAgent: z.string().optional(),
  reply: z.string().optional(),
  recordingFileId: Id.optional(),
});

export const ConsentRecord = contract({
  name: 'consent.record',
  input: z.object({
    contactId: Id,
    kind: z.enum(['consent', 'carrier-unblock']).default('consent'),
    destination: Destination.optional(),
    channel: ChannelKind.optional(),
    purpose: Purpose.optional(),
    source: z.string().trim().min(1).optional(),
    wording: z.string().trim().min(1).optional(),
    wordingVersion: z.string().optional(),
    words: z.string().optional(),
    evidence: EvidenceInput.optional(),
    note: z.string().optional(),
    at: Instant.optional(),
    timeZone: TimeZone.optional(),
    doubleOptIn: z.boolean().optional(),
  }),
  output: LedgerEntry,
  errors: {
    forbidden:
      'no edit in Contacts; or an agent (Connected assistant, Live AI agent, workflow AI step): agents never record consent for a person; or kind "carrier-unblock" by anyone but an inbound reply\'s handler (the message says only the person\'s START lifts the carrier\'s block)',
    not_found: 'the Contact is missing or in another Sub-account',
    invalid_input:
      'fields[].path "wording": a consent without the wording shown; "source": no source (the message says how it was given is needed), or "staff" for a Purpose the person withdrew (the message says only their own act lifts it); "channel", "purpose": missing on a consent; "destination": not one of the Contact\'s; "at": in the future',
  },
});

export const ConsentWithdraw = contract({
  name: 'consent.withdraw',
  input: z.object({
    contactId: Id.optional(),
    destination: Destination.optional(),
    kind: z.enum(['opt-out', 'carrier-block']).default('opt-out'),
    channel: ChannelKind.optional(),
    purpose: Purpose.optional(),
    method: z.string().trim().min(1).optional(),
    words: z.string().optional(),
    note: z.string().optional(),
    at: Instant.optional(),
    timeZone: TimeZone.optional(),
  }),
  output: z.object({
    entry: LedgerEntry,
    states: z.array(ConsentState),
  }),
  errors: {
    forbidden: 'no edit in Contacts; a visitor calling it directly, or for another Contact, address, kind or method than its unsubscribe or preferences link allows',
    not_found: 'the Contact is missing or in another Sub-account',
    invalid_input: 'fields[].path "method": missing (the message says how the person asked is needed); "contactId": neither a Contact nor a destination; "at": in the future',
  },
});

export const ConsentConfirm = contract({
  name: 'consent.confirm',
  input: z.object({
    contactId: Id.optional(),
    destination: Destination.optional(),
    channel: ChannelKind,
    reply: z.string().trim().min(1),
    at: Instant.optional(),
  }),
  output: LedgerEntry,
  errors: {
    forbidden: 'anyone but an inbound reply\'s handler: Users and agents cannot confirm for the person',
    not_found: 'the Contact is missing or in another Sub-account',
    invalid_input: 'fields[].path "reply": no consent waits for an answer on that destination and Channel (the message says so); "contactId": neither a Contact nor a destination; "at": in the future',
  },
});

export const ConsentList = contract({
  name: 'consent.list',
  input: PageInput.extend({
    contactId: Id.optional(),
    destination: jsonParam(Destination).optional(),
  }),
  output: page('entries', LedgerEntry).extend({ states: z.array(ConsentState) }),
  errors: { forbidden: 'no view in Contacts', not_found: 'the Contact is missing or in another Sub-account', invalid_input: 'fields[].path "contactId": neither a Contact nor a destination' },
});

export const EvidenceExport = contract({
  name: 'consent.evidence.export',
  input: z.object({ contactId: Id }),
  output: z.object({ fileId: Id, entries: z.number().int().nonnegative() }),
  errors: { forbidden: 'no export in Contacts', not_found: 'the Contact is missing or in another Sub-account' },
});

export const EvidenceFile = z.object({
  contactId: Id,
  sendingBusiness: z.object({ id: Id, name: z.string() }),
  entries: z.array(LedgerEntry),
});

export const RuleCode = z.string().regex(/^[a-z0-9-]+$/);

export const Decision = ConsentDecision.extend({
  sendingBusinessId: Id,
  rule: RuleCode.nullable(),
  fix: z.string().nullable(),
  at: Instant,
});

export const ConsentCheck = contract({
  name: 'consent.check',
  input: z.object({
    contactId: Id,
    destination: jsonParam(Destination).optional(),
    channel: ChannelKind,
    purpose: Purpose,
    at: Instant.optional(),
  }),
  output: Decision,
  errors: { forbidden: 'no view in Contacts', not_found: 'the Contact is missing or in another Sub-account' },
});

function setting<T extends z.ZodType>(value: T) {
  return z.object({
    value,
    setBy: z.enum(['default', 'account', 'sub-account']),
    locked: z.boolean(),
  });
}

function settingInput<T extends z.ZodType>(value: T) {
  return z.object({ value, locked: z.boolean().optional() });
}

export const SettingsChannel = z.enum(['sms', 'email', 'whatsapp']);

export const ConsentSettings = z.object({
  id: Id,
  scope: z.enum(['account', 'sub-account']),
  doubleOptIn: z.object({ sms: setting(z.boolean()), email: setting(z.boolean()), whatsapp: setting(z.boolean()) }),
  informationalOptOutsSpanChannels: setting(z.boolean()),
  recordingNotice: setting(z.string()),
  aiDisclosure: setting(z.string()),
  confirmationRequest: setting(z.string()),
  evidenceRetentionYears: setting(z.number().int()),
  floor: z.object({ evidenceRetentionYears: z.number().int(), recordingNoticeCore: z.string(), aiDisclosureCore: z.string() }),
});

export const SettingsGet = contract({
  name: 'consent-settings.get',
  input: z.object({}),
  output: ConsentSettings,
  errors: {},
});

export const SettingsUpdate = contract({
  name: 'consent-settings.update',
  input: z.object({
    doubleOptIn: z.object({ sms: settingInput(z.boolean()), email: settingInput(z.boolean()), whatsapp: settingInput(z.boolean()) }).partial().optional(),
    informationalOptOutsSpanChannels: settingInput(z.boolean()).optional(),
    recordingNotice: settingInput(z.string()).optional(),
    aiDisclosure: settingInput(z.string()).optional(),
    confirmationRequest: settingInput(z.string()).optional(),
    evidenceRetentionYears: settingInput(z.number().int()).optional(),
  }),
  output: ConsentSettings,
  errors: {
    forbidden: 'no manage-settings in Conversations; or, in a Sub-account, a setting the Account locked (the message names the Account that manages it)',
    invalid_input:
      'fields[].path "evidenceRetentionYears": below the floor of 6 years after last use or withdrawal (the message names it); "recordingNotice", "aiDisclosure": longer than 500 characters; "<setting>.locked": in a Sub-account',
  },
});

export const CONSENT_CONTRACTS = [
  SendingBusinessCreate,
  SendingBusinessUpdate,
  SendingBusinessShare,
  SendingBusinessList,
  ConsentRecord,
  ConsentWithdraw,
  ConsentConfirm,
  ConsentList,
  EvidenceExport,
  ConsentCheck,
  SettingsGet,
  SettingsUpdate,
];
