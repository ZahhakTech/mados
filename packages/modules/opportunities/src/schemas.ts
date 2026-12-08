// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, IMPORT_COUNTS, Id, ImportOutcome, Tag } from '@mados/record-core';
import { moneyInputAnyCurrency } from '@mados/shared/money-input';
import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate, BoundedMonth } from '@mados/shared/local-time';

export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });
export const MoneyTotal = z.object({ amountMicros: z.number(), currency: Currency });
export const ValueInput = moneyInputAnyCurrency({ currency: Currency, min: 0 }).describe(
  "The value in the Sub-account's currency: amount in dollars, such as 500 or 750.5, or amountMicros in millionths, such as 500000000.",
);

export const Stage = z.object({
  id: Id,
  name: z.string(),
  color: z.string().nullable(),
  probability: z.number().min(0).max(100).nullable(),
  inReports: z.boolean(),
  position: z.number().int(),
});

export const Pipeline = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  position: z.number().int(),
  stages: z.array(Stage).min(1),
  visibleTo: z.array(Id).nullable(),
  ownProbability: z.boolean(),
  deletedAt: Instant.nullable(),
});

export const StageInput = z.object({
  id: Id.optional().describe('Keeps an existing stage (renamed, recoloured, reordered); absent adds a new one.'),
  name: z.string().trim().min(1).max(100),
  color: z.string().trim().min(1).max(40).nullable().optional().describe('A colour name for the stage: blue, green, orange, teal, pink or sand. null clears it; left out keeps it.'),
  probability: z.number().nullable().optional().describe('The win probability the forecast weights by, 0 to 100.'),
  inReports: z.boolean().optional().describe('Whether the stage counts in the conversion report (opportunities_report); false leaves out a stage such as "Archive". Left out keeps it, true for a new stage.'),
});

export const Status = z.enum(['open', 'won', 'lost', 'abandoned']);

export const Source = z.string().trim().min(1).max(300).describe('Where it came from: a referral, an ad, a walk-in.');

export const Probability = z
  .number()
  .int()
  .min(0)
  .max(100)
  .describe("Its own win probability, 0 to 100, which the forecast weights by when its pipeline uses each Opportunity's own win %; otherwise its stage's counts.");

export const AtRiskInput = z
  .object({
    slipsHigh: z.number().int().min(1).max(100).optional().describe('High risk once its expected close date moved later this many times.'),
    daysHigh: z.number().int().min(1).max(3650).optional().describe('High risk once it sat in its stage this many days.'),
    slipsMedium: z.number().int().min(1).max(100).optional().describe('Medium risk once its expected close date moved later this many times.'),
    daysMedium: z.number().int().min(1).max(3650).optional().describe('Medium risk once it sat in its stage this many days.'),
  })
  .describe('When the forecast calls an open Opportunity at risk; low risk is one whose expected close date passed and that meets no other threshold.');

export const AtRisk = z.object({ slipsHigh: z.number().int(), daysHigh: z.number().int(), slipsMedium: z.number().int(), daysMedium: z.number().int() });

export const OwnerSetting = {
  allowDifferentOwners: z
    .boolean()
    .describe("Whether an Opportunity may have another owner than its primary Contact (true until changed). False keeps them in step: setting either owner sets the other, the Contact's open Opportunities or the Opportunity's primary Contact."),
  ownerFollowsContact: z.boolean().describe("Whether an Opportunity's new owner starts following its primary Contact (false until changed)."),
  contactOwnerFollows: z.boolean().describe("Whether a Contact's new owner starts following every Opportunity it is the primary Contact of (false until changed)."),
};

export const SettingsOut = z.object({ severalOpen: z.boolean(), atRisk: AtRisk, ...OwnerSetting });

export const SmartTagChip = z.object({ id: Id, name: z.string(), color: z.string() });

export const Opportunity = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  pipelineId: Id,
  stageId: Id,
  stageEnteredAt: Instant,
  stageHistory: z.array(z.object({ stageId: Id, enteredAt: Instant })),
  status: Status,
  statusChangedAt: Instant.optional().describe('When its status last changed (when it was added, if never since); left out for a Role that hides the close date, which it tells.'),
  lostReason: z.string().nullable().optional(),
  value: Money.optional(),
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  contactId: Id.nullable(),
  companyId: Id.nullable(),
  expectedCloseDate: LocalDate.nullable().optional(),
  closedOn: LocalDate.nullable().optional(),
  source: z.string().nullable().optional(),
  probability: z.number().int().min(0).max(100).nullable(),
  forecastProbability: z.number().nullable().describe("The win % the forecast weighs it by: its own where its pipeline uses each Opportunity's own, else its stage's (0 when neither has one)."),
  closeDateSlips: z.number().int().optional().describe('How many times its expected close date moved later; left out for a Role that hides the expected close date.'),
  closeDateSlipDays: z.number().int().optional().describe('By how many days in all its expected close date moved later; left out for a Role that hides the expected close date.'),
  daysSinceStageChange: z.number().int().describe('Whole days since it entered its stage.'),
  daysSinceStatusChange: z.number().int().optional().describe('Whole days since its status last changed; left out for a Role that hides the close date or the last status change.'),
  daysSinceUpdate: z.number().int().describe('Whole days since it last changed.'),
  tags: z.array(Tag),
  smartTags: z
    .array(SmartTagChip)
    .optional()
    .describe('The smart tags it carries now (those whose rule it matches), only when asked for: the column smartTags on opportunities_list, smartTags: true on opportunities_get.'),
  fields: z.record(z.string(), z.unknown()),
  createdAt: Instant,
  updatedAt: Instant.describe('When it last changed: its own fields, owner, followers, tags, custom fields or the trash.'),
  deletedAt: Instant.nullable(),
});

export const NewValues = {
  name: z.string().trim().min(1).max(300),
  pipelineId: Id,
  stageId: Id,
  value: ValueInput.optional(),
  ownerId: Id.optional(),
  contactId: Id.optional().describe('The Contact it is for; give a Contact, a Company, or both.'),
  companyId: Id.optional().describe('The Company it is for.'),
  expectedCloseDate: LocalDate.optional(),
  source: Source.optional(),
  probability: Probability.optional(),
  followerIds: z.array(Id).max(100).optional().describe('Users who follow it: each gets a Notification and hears about changes to it.'),
  fields: z.record(z.string(), z.unknown()).optional().describe('Custom field values by key.'),
  tags: z.array(z.string()).optional(),
};

export const NewContact = z
  .object({
    firstName: z.string().trim().max(200).optional(),
    lastName: z.string().trim().max(200).optional(),
    email: z.string().trim().max(320).optional(),
    phone: z.string().trim().max(40).optional(),
  })
  .refine((c) => Boolean(c.firstName || c.lastName || c.email || c.phone), { message: 'Give the new Contact a name, an email or a phone.' });

export function newContactInput(c: z.infer<typeof NewContact>): Record<string, string> {
  return Object.fromEntries(Object.entries(c).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== ''));
}

export const StageTotal = z.object({ stageId: Id, count: z.number().int(), total: MoneyTotal.optional() });

export const AddPanel = z.object({ pipelineId: Id, fields: z.array(z.object({ key: z.string(), required: z.boolean() })) });

export const ForecastMonth = z.object({ month: BoundedMonth, open: MoneyTotal, weighted: MoneyTotal, won: MoneyTotal });

export const StatusTotal = z.object({ count: z.number().int(), total: MoneyTotal });

export const RiskTier = z.object({
  count: z.number().int(),
  value: MoneyTotal,
  opportunities: z.array(
    z.object({
      id: Id,
      name: z.string(),
      slips: z.number().int().optional(),
      daysInStage: z.number().int(),
      overdue: z.boolean().optional(),
    }),
  ),
});

export const ImportJob = z.object({
  id: Id,
  status: z.enum(['queued', 'running', 'finished', 'cancelled']),
  ...IMPORT_COUNTS,
  contactsAdded: z.number().int(),
  rejectedFileId: Id.nullable(),
  results: z
    .array(
      z.object({
        row: z.number().int(),
        outcome: ImportOutcome,
        opportunityId: Id.nullable(),
        contactId: Id.nullable(),
        reason: z.string().nullable(),
      }),
    )
    .optional(),
});

export const PipelineDeleteResult = z.object({
  pipeline: Pipeline,
  opportunities: z.number().int(),
  usedBy: z.array(z.object({ kind: z.string(), id: Id, name: z.string() })),
  deleted: z.boolean(),
});

export const SmartTag = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  description: z.string(),
  color: z.string().describe('blue, green, orange, teal, pink or sand.'),
  pipelineId: Id.nullable().describe('The one pipeline it applies to; null for every pipeline.'),
  filter: Filter.describe('The rule: the Opportunities matching it carry the smart tag. Money is in millionths, as it is kept.'),
  deletedAt: Instant.nullable(),
});
