// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, PrincipalRef, jsonParam } from '@mados/record-core';
import { isEmail, normaliseEmail } from '@mados/shared';
import * as z from 'zod';
import { ChannelKind } from './channels.ts';
import { BoundedInstant, isNamedTimeZone } from '@mados/shared/local-time';

export { Id, PrincipalRef, jsonParam };

export const Instant = BoundedInstant;

export const TimeZone = z.string().refine(isNamedTimeZone, 'a named IANA time zone, such as Europe/London');

export const ZonedInstant = z.object({ at: Instant, timeZone: TimeZone });

export const PhoneNumber = z.string().regex(/^\+[1-9]\d{6,14}$/, 'a phone number in E.164, such as +14155550100');
export const EmailAddress = z
  .string()
  .refine(isEmail, 'an email address, such as name@example.com')
  .transform((value) => normaliseEmail(value) ?? value);
export const Handle = z.object({ channel: ChannelKind, value: z.string().trim().min(1).max(320) });
export const Destination = z.union([z.object({ phone: PhoneNumber }), z.object({ email: EmailAddress }), z.object({ handle: Handle })]);
export type Destination = { phone: string } | { email: string } | { handle: { channel: string; value: string } };
export const CountryCode = z.string().regex(/^[A-Z]{2}$/);
export const PostalAddress = z.object({
  lines: z.array(z.string()).min(1),
  city: z.string(),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: CountryCode,
});
export type PostalAddress = z.infer<typeof PostalAddress>;

export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

export { ChannelKind };
export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);
export const ConsentStatus = z.enum(['granted', 'not-given', 'withdrawn']);
export const ConsentState = z.object({
  contactId: Id.nullable(),
  destination: Destination.nullable(),
  channel: ChannelKind,
  purpose: Purpose,
  sendingBusinessId: Id,
  status: ConsentStatus,
  since: Instant,
  source: z.string(),
});
export type ConsentState = z.infer<typeof ConsentState>;

export const ConsentRefusal = z.enum(['dnd', 'withdrawn', 'no-destination']);
export type ConsentRefusal = z.infer<typeof ConsentRefusal>;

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
export type SendingBusiness = z.infer<typeof SendingBusiness>;

export const EntryKind = z.enum(['consent', 'withdrawal', 'carrier-block', 'carrier-unblock', 'dnd']);
export type EntryKind = z.infer<typeof EntryKind>;

export const Confirmation = z.object({ requestedAt: Instant, requestWording: z.string(), confirmedAt: Instant.nullable(), reply: z.string().nullable() });

export const Evidence = z.object({
  pageUrl: z.string().nullable(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  reply: z.string().nullable(),
  recordingFileId: Id.nullable(),
  confirmation: Confirmation.nullable(),
});
export type Evidence = z.infer<typeof Evidence>;

export const LedgerEntry = z.object({
  id: Id,
  kind: EntryKind,
  sendingBusinessId: Id,
  contactId: Id.nullable(),
  destination: Destination.nullable(),
  destinationHash: z.string().min(1),
  channel: ChannelKind.nullable(),
  purpose: Purpose.nullable(),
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
  dnd: z.enum(['on', 'off']).optional(),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;

export const EvidenceInput = z.object({
  pageUrl: z.string().optional(),
  ipAddress: z.string().optional(),
  userAgent: z.string().optional(),
  reply: z.string().optional(),
  recordingFileId: Id.optional(),
});

export const Decision = z.object({
  allowed: z.boolean(),
  refusal: ConsentRefusal.nullable(),
  message: z.string(),
  sendingBusinessId: Id,
  rule: z.string().regex(/^[a-z0-9-]+$/).nullable(),
  fix: z.string().nullable(),
  at: Instant,
});
export type Decision = z.infer<typeof Decision>;

function setting<T extends z.ZodType>(value: T) {
  return z.object({ value, setBy: z.enum(['default', 'account', 'sub-account']), locked: z.boolean() });
}

export function settingInput<T extends z.ZodType>(value: T) {
  return z.object({ value, locked: z.boolean().optional() });
}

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
export type ConsentSettings = z.infer<typeof ConsentSettings>;
