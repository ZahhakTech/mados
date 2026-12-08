// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { IMPORT_COUNTS, Id, ImportOutcome, ImportStatus, Tag } from '@mados/record-core';
import * as z from 'zod';
import { EMAIL_STATUSES } from './verifier.ts';
import { BoundedInstant } from '@mados/shared/local-time';

export const Attribution = z.object({
  source: z.string().nullable(),
  medium: z.string().nullable(),
  campaign: z.string().nullable(),
  term: z.string().nullable(),
  content: z.string().nullable(),
});
export type AttributionValue = z.infer<typeof Attribution>;

export const EmailStatusValue = z.enum(EMAIL_STATUSES);

export const ImportVerification = z.object({
  status: z.enum(['pending', 'waiting', 'finished']),
  waiting: z.string().nullable(),
  total: z.number().int(),
  done: z.number().int(),
  deliverable: z.number().int(),
  undeliverable: z.number().int(),
  risky: z.number().int(),
  unknown: z.number().int(),
});

export const ContactValue = z.object({ value: z.string(), label: z.string().nullable(), primary: z.boolean() });

export const PhoneLookup = z.object({
  phone: z.string(),
  lineType: z.enum(['mobile', 'landline', 'voip', 'unknown', 'invalid']),
  carrier: z.string().nullable(),
  checkedAt: BoundedInstant,
  cost: z.object({ amountMicros: z.number().int(), currency: z.string() }).nullable(),
});

export const PhoneValue = ContactValue.extend({ lookup: PhoneLookup.nullable().optional() });
export const ContactType = z.enum(['lead', 'customer']);

export const PostalAddress = z.object({
  lines: z.array(z.string()).min(1).max(5),
  city: z.string().max(200),
  region: z.string().max(200).nullable(),
  postalCode: z.string().max(40).nullable(),
  country: z.string().describe('Two-letter country code, such as FR.'),
});

export const DND_CHANNELS = ['sms', 'email', 'calls', 'whatsapp', 'social'] as const;

export const Handle = z.object({
  channel: z.string().trim().min(1).max(63).regex(/^[a-z][a-z0-9-]*$/, 'A Channel is lower-case letters, digits and dashes, such as telegram.'),
  value: z.string().trim().min(1).max(320),
});

export const Contact = z.object({
  id: Id,
  version: z.number().int(),
  firstName: z.string().nullable().optional(),
  lastName: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  emails: z.array(ContactValue).optional(),
  phones: z.array(PhoneValue).optional(),
  handles: z.array(Handle).optional(),
  type: ContactType.optional(),
  city: z.string().nullable().optional(),
  companyName: z.string().nullable().optional(),
  dateOfBirth: z.string().nullable().optional(),
  photoFileId: Id.nullable().optional(),
  address: PostalAddress.nullable().optional(),
  timeZone: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  dnd: z.array(z.enum(DND_CHANNELS)).optional(),
  engagementScore: z.number().int().optional(),
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: BoundedInstant,
  deletedAt: BoundedInstant.nullable(),
  lastActivityAt: BoundedInstant.nullable().optional(),
  attribution: Attribution.nullable().optional(),
  emailStatus: EmailStatusValue.nullable().optional(),
  emailCheckedAt: BoundedInstant.nullable().optional(),
});

export const Addresses = z.object({
  id: Id,
  email: z.string().nullable(),
  phone: z.string().nullable(),
  emails: z.array(ContactValue),
  phones: z.array(ContactValue),
  handles: z.array(Handle),
  dnd: z.array(z.enum(DND_CHANNELS)),
  address: PostalAddress.nullable(),
  timeZone: z.string().nullable(),
});

export const Holders = z.object({
  holders: z.array(z.object({ id: Id, dnd: z.array(z.enum(DND_CHANNELS)), seen: z.boolean() })),
  contactId: Id.nullable(),
});

const Text = (max: number) => z.string().max(max);

export const NewValues = {
  firstName: z.string().trim().max(200).optional(),
  lastName: Text(200).trim().optional(),
  email: Text(320)
    .regex(/^\s*$|^\s*[^@\s]+@[^@\s.]+(\.[^@\s.]+)+\s*$/, 'This is not a valid email address.')
    .optional()
    .describe('Lower-cased when stored.'),
  phone: Text(40).optional().describe("Stored in E.164, with the Sub-account's country when it has no country code."),
  type: ContactType.optional(),
  city: Text(200).optional(),
  companyName: Text(200).optional(),
  dateOfBirth: z.string().optional().describe('YYYY-MM-DD'),
  address: PostalAddress.optional(),
  timeZone: z.string().optional().describe('IANA name, such as Europe/Paris.'),
  source: Text(200).optional().describe('Where the Contact came from, such as "webinar" or "facebook-ad": its first and latest source until a visit is recorded.'),
  fields: z.record(z.string(), z.unknown()).optional().describe('Custom field values by key.'),
};

export const ValueInput = z.object({ value: z.string().max(320), label: z.string().max(100).nullable().optional(), primary: z.boolean().optional() });

export const DuplicatePair = z.object({
  id: Id,
  contactIds: z.tuple([Id, Id]),
  shared: z.array(z.object({ field: z.string(), value: z.string() })),
  score: z.number(),
});

export const Layout = z.object({
  folders: z.array(z.object({ id: Id, hidden: z.boolean() })),
  saved: z.boolean(),
});

export const ImportJob = z.object({
  id: Id,
  status: ImportStatus,
  mode: z.enum(['add', 'update', 'add-update']),
  ...IMPORT_COUNTS,
  warned: z.number().int(),
  rejectedFileId: Id.nullable(),
  undone: z.boolean(),
  verification: ImportVerification.nullable().optional(),
  results: z
    .array(
      z.object({
        row: z.number().int(),
        outcome: ImportOutcome,
        contactId: Id.nullable(),
        reason: z.string().nullable(),
        warnings: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

export const ImportListed = ImportJob.omit({ results: true }).extend({
  fileName: z.string(),
  createdBy: z.object({ kind: z.string(), id: z.string() }),
  createdAt: BoundedInstant,
});

export const ExportJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() });
