// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Tag } from './records.ts';
import { Currency, Instant, LocalDate, Money } from './shared-stage3.ts';
import { Filter, Id, Sort, contract, jsonParam, listParam, z } from './shared.ts';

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
  deletedAt: Instant.nullable(),
});

export const StageInput = z.object({
  id: Id.optional(),
  name: z.string().trim().min(1),
  color: z.string().trim().min(1).nullable().optional(),
  probability: z.number().nullable().optional(),
  inReports: z.boolean().optional(),
});

export const PipelineCreate = contract({
  name: 'pipelines.create',
  input: z.object({ name: z.string().trim().min(1), stages: z.array(StageInput) }),
  output: Pipeline,
  errors: {
    forbidden: 'no manage settings in Opportunities',
    invalid_input:
      'fields[].path "stages": no stages (the message says a pipeline needs at least one stage); "stages.<n>.name": two stages of the same name (the message names it); "stages.<n>.probability": outside 0 to 100',
  },
});

export const PipelineUpdate = contract({
  name: 'pipelines.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    position: z.number().int().min(0).optional(),
    stages: z.array(StageInput).optional(),
    moveTo: z.record(z.string(), Id).optional(),
  }),
  output: Pipeline,
  errors: {
    forbidden: 'no manage settings in Opportunities',
    invalid_input:
      'fields[].path "stages": none left (the message says a pipeline needs at least one stage), or a duplicate name; "stages.<n>.probability": outside 0 to 100 (the message gives the range); "moveTo": a removed stage holds Opportunities and has no stage named for them (the message gives how many, as "12 Opportunities"), or names a stage that is not kept; "position": negative; "version": a newer stored version (nothing is moved)',
  },
});

export const PipelineDeleteResult = z.object({
  pipeline: Pipeline,
  opportunities: z.number().int(),
  usedBy: z.array(z.object({ kind: z.string(), id: Id, name: z.string() })),
  deleted: z.boolean(),
});

export const PipelineDelete = contract({
  name: 'pipelines.delete',
  input: z.object({ id: Id, preview: z.boolean().default(false) }),
  output: PipelineDeleteResult,
  errors: {
    forbidden: 'no manage settings in Opportunities',
    invalid_input: 'fields[].path "id": the Account links it as a locked Shared item (the message names the Account)',
    approval_required: 'a Connected assistant deleting a pipeline holding more than 20 Opportunities; approval.id names the request',
  },
});

export const PipelineRestore = contract({
  name: 'pipelines.restore',
  input: z.object({ id: Id }),
  output: Pipeline,
  errors: { forbidden: 'no manage settings in Opportunities', not_found: "not in this Sub-account's trash" },
});

export const PipelineGet = contract({
  name: 'pipelines.get',
  input: z.object({ id: Id }),
  output: Pipeline,
  errors: { not_found: 'missing, deleted, in another Sub-account, or limited to other Users' },
});

export const PipelineList = contract({
  name: 'pipelines.list',
  input: z.object({ trash: z.boolean().optional() }),
  output: z.object({ pipelines: z.array(Pipeline) }),
  errors: {},
});

export const VisibilitySet = contract({
  name: 'pipelines.visibility.set',
  input: z.object({ id: Id, userIds: z.array(Id).nullable() }),
  output: Pipeline,
  errors: {
    forbidden: 'no manage settings in Opportunities',
    invalid_input: 'fields[].path "userIds.<n>": that User cannot work in the Sub-account; the message names them',
  },
});

export const Status = z.enum(['open', 'won', 'lost', 'abandoned']);

export const Opportunity = z.object({
  id: Id,
  version: z.number().int(),
  name: z.string(),
  pipelineId: Id,
  stageId: Id,
  stageEnteredAt: Instant,
  stageHistory: z.array(z.object({ stageId: Id, enteredAt: Instant })),
  status: Status,
  statusChangedAt: Instant.optional(),
  lostReason: z.string().nullable(),
  value: Money,
  ownerId: Id.nullable(),
  followerIds: z.array(Id),
  source: z.string().nullable(),
  contactId: Id.nullable(),
  companyId: Id.nullable(),
  expectedCloseDate: LocalDate.nullable(),
  closedOn: LocalDate.nullable(),
  tags: z.array(Tag),
  fields: z.record(z.string(), z.unknown()),
  createdAt: Instant,
  updatedAt: Instant,
  deletedAt: Instant.nullable(),
});

export const ValueInput = z.object({ amountMicros: z.number().int().nonnegative(), currency: Currency.optional() });

const NewValues = {
  name: z.string().trim().min(1),
  pipelineId: Id,
  stageId: Id,
  value: ValueInput.optional(),
  ownerId: Id.optional(),
  followerIds: z.array(Id).optional(),
  source: z.string().min(1).max(300).optional(),
  contactId: Id.optional(),
  companyId: Id.optional(),
  expectedCloseDate: LocalDate.optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  tags: z.array(z.string()).optional(),
};

export const OpportunityCreate = contract({
  name: 'opportunities.create',
  input: z.object({ ...NewValues, status: z.enum(['open', 'won', 'lost', 'abandoned']).optional(), lostReason: z.string().optional(), severalOpen: z.boolean().optional() }),
  output: Opportunity,
  errors: {
    forbidden: 'no create in Opportunities',
    not_found: 'the Contact, Company or pipeline is missing, in another Sub-account, or hidden',
    invalid_input:
      'fields[].path "contactId": neither a Contact nor a Company (the message says it needs a Contact or a Company), or the Contact has an open Opportunity in the pipeline and several are not allowed (the message names it); "stageId": not a stage of the pipeline (the message names the stage); "value": not money; "lostReason": not one of the lost reasons; "followerIds.<n>": not a staff User who works in the Sub-account',
  },
});

export const OpportunityUpsert = contract({
  name: 'opportunities.upsert',
  input: z.object({ ...NewValues, name: z.string().trim().min(1).optional(), nameIfNew: z.string().trim().min(1).optional(), stageId: Id.optional(), contactId: Id }),
  output: z.object({ result: z.enum(['created', 'updated']), opportunity: Opportunity }),
  errors: { forbidden: 'no create or edit in Opportunities, or an App without the scope', invalid_input: 'as opportunities.create' },
});

export const OpportunityGet = contract({
  name: 'opportunities.get',
  input: z.object({ id: Id }),
  output: Opportunity,
  errors: { not_found: 'missing, in another Sub-account, hidden by "assigned to me only" or a limited pipeline, or in the trash' },
});

export const OpportunityUpdate = contract({
  name: 'opportunities.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    value: z.unknown().optional(),
    ownerId: Id.nullable().optional(),
    followerIds: z.array(Id).optional(),
    source: z.string().min(1).max(300).nullable().optional(),
    contactId: Id.nullable().optional(),
    companyId: Id.nullable().optional(),
    expectedCloseDate: LocalDate.nullable().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  }),
  output: Opportunity,
  errors: {
    forbidden: 'no edit in Opportunities',
    invalid_input:
      'fields[].path "version": a conflict, the message quotes the newer values; "value": not money (the message names the value field); "contactId": it would be for neither a Contact nor a Company; "fields.<key>": unknown, read-only or the wrong type; "followerIds.<n>": not a staff User who works in the Sub-account',
  },
});

export const OpportunityDelete = contract({
  name: 'opportunities.delete',
  input: z.object({ id: Id }),
  output: Opportunity,
  errors: {
    forbidden: 'no delete in Opportunities',
    invalid_input: 'fields[].path "id": already in the trash (the message says so)',
    approval_required: 'a Connected assistant deleting many Opportunities, by the same rule as Contacts',
  },
});

export const OpportunityRestore = contract({
  name: 'opportunities.restore',
  input: z.object({ id: Id }),
  output: Opportunity,
  errors: { forbidden: 'no delete in Opportunities', not_found: "not in this Sub-account's trash" },
});

export const OpportunityMove = contract({
  name: 'opportunities.move',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    pipelineId: Id.optional(),
    stageId: Id.optional(),
  }),
  output: Opportunity,
  errors: {
    forbidden: 'no edit in Opportunities',
    invalid_input:
      'fields[].path "stageId": missing when the pipeline changes (the message says a stage is needed), or not a stage of the pipeline; "version": a conflict, the message names the stage it is really in',
  },
});

export const StatusSet = contract({
  name: 'opportunities.status.set',
  input: z.object({
    id: Id,
    status: Status,
    lostReason: z.string().optional(),
    closedOn: LocalDate.optional(),
  }),
  output: Opportunity,
  errors: {
    forbidden: 'no edit in Opportunities',
    invalid_input: 'fields[].path "lostReason": not one of the lost reasons (the message names it); "closedOn": on an open Opportunity',
  },
});

export const LostReasonsUpdate = contract({
  name: 'opportunities.lost-reasons.update',
  input: z.object({ reasons: z.array(z.string().trim().min(1)) }),
  output: z.object({ reasons: z.array(z.string()) }),
  errors: { forbidden: 'no manage settings in Opportunities' },
});

export const LostReasonsList = contract({
  name: 'opportunities.lost-reasons.list',
  input: z.object({}),
  output: z.object({ reasons: z.array(z.string()) }),
  errors: { forbidden: 'no view in Opportunities' },
});

export const AtRisk = z.object({ slipsHigh: z.number().int(), daysHigh: z.number().int(), slipsMedium: z.number().int(), daysMedium: z.number().int() });

export const SettingsUpdate = contract({
  name: 'opportunities.settings.update',
  input: z.object({
    severalOpen: z.boolean().optional(),
    atRisk: z.object({ slipsHigh: z.number().int().optional(), daysHigh: z.number().int().optional(), slipsMedium: z.number().int().optional(), daysMedium: z.number().int().optional() }).optional(),
    allowDifferentOwners: z.boolean().optional(),
    ownerFollowsContact: z.boolean().optional(),
    contactOwnerFollows: z.boolean().optional(),
  }),
  output: z.object({ severalOpen: z.boolean(), atRisk: AtRisk, allowDifferentOwners: z.boolean(), ownerFollowsContact: z.boolean(), contactOwnerFollows: z.boolean() }),
  errors: {
    forbidden: 'no manage settings in Opportunities',
    invalid_input: 'fields[].path "severalOpen": neither setting given; "atRisk.slipsMedium" or "atRisk.daysMedium": medium above high',
  },
});

export const StageTotal = z.object({ stageId: Id, count: z.number().int(), total: Money });

export const OpportunityList = contract({
  name: 'opportunities.list',
  input: z.object({
    pipelineId: Id.optional(),
    stageId: Id.optional(),
    filter: jsonParam(Filter).optional(),
    sort: listParam(jsonParam(Sort)).optional(),
    columns: listParam(z.string()).optional(),
    smartListId: Id.optional(),
    trash: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  output: z.object({
    opportunities: z.array(Opportunity),
    count: z.number().int(),
    cursor: z.string().nullable(),
    stages: z.array(StageTotal).optional(),
    cardFields: z.array(z.string()).optional(),
  }),
  errors: {
    not_found: 'pipelineId names a pipeline that is missing, deleted, in another Sub-account, or limited to other Users',
    invalid_input:
      'fields[].path under "filter", "sort" or "columns": an unknown field, including a hidden one (the message names it); "cursor": not from this list (the message says the cursor is not valid for this list)',
  },
});

export const CardsSet = contract({
  name: 'opportunities.board.cards.set',
  input: z.object({ fields: z.array(z.string()) }),
  output: z.object({ fields: z.array(z.string()), offered: z.array(z.string()) }),
  errors: { invalid_input: 'fields[].path "fields.<n>": an unknown field, including one the Role hides' },
});

export const AddPanel = z.object({
  pipelineId: Id,
  fields: z.array(z.object({ key: z.string(), required: z.boolean() })),
});

export const AddPanelGet = contract({ name: 'opportunities.add-panel.get', input: z.object({ pipelineId: Id }), output: AddPanel, errors: { not_found: 'as pipelines.get' } });

export const AddPanelSet = contract({
  name: 'opportunities.add-panel.set',
  input: z.object({ pipelineId: Id, fields: z.array(z.string()) }),
  output: AddPanel,
  errors: {
    forbidden: 'no manage settings in Opportunities',
    invalid_input: 'fields[].path "fields": a required field is left out (the message says required fields always show and names it); "fields.<n>": an unknown field',
  },
});

export const ForecastMonth = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  open: Money,
  weighted: Money,
  won: Money,
});

export const StatusTotal = z.object({ count: z.number().int(), total: Money });

export const RiskTier = z.object({
  count: z.number().int(),
  value: Money,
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

export const Forecast = contract({
  name: 'opportunities.forecast',
  input: z.object({ pipelineId: Id.optional() }),
  output: z.object({
    pipelineId: Id.nullable(),
    months: z.array(ForecastMonth).optional(),
    undated: z.object({ open: Money, weighted: Money, opportunityIds: z.array(Id) }).optional(),
    statuses: z.object({ open: StatusTotal, won: StatusTotal, lost: StatusTotal, abandoned: StatusTotal }),
    atRisk: z.object({ thresholds: AtRisk, high: RiskTier, medium: RiskTier, low: RiskTier }),
  }),
  errors: { not_found: 'as pipelines.get', forbidden: 'a Role that hides the value' },
});

export const ImportJob = z.object({
  id: Id,
  status: z.enum(['queued', 'running', 'finished', 'cancelled']),
  rows: z.number().int(),
  added: z.number().int(),
  updated: z.number().int(),
  rejected: z.number().int(),
  contactsAdded: z.number().int(),
  rejectedFileId: Id.nullable(),
  results: z
    .array(
      z.object({
        row: z.number().int(),
        outcome: z.enum(['added', 'updated', 'rejected']),
        opportunityId: Id.nullable(),
        contactId: Id.nullable(),
        reason: z.string().nullable(),
      }),
    )
    .optional(),
});

export const ImportStart = contract({
  name: 'opportunities.import.start',
  input: z.object({
    fileName: z.string(),
    contentBase64: z.string(),
    pipelineId: Id,
    mapping: z.record(z.string(), z.string().nullable()),
  }),
  output: ImportJob,
  errors: {
    forbidden: 'no create in Opportunities',
    invalid_input: 'fields[].path "contentBase64": not a CSV, or no rows; "mapping.<column>": an unknown field',
  },
});

export const ImportGet = contract({ name: 'opportunities.import.get', input: z.object({ id: Id, results: z.boolean().optional() }), output: ImportJob, errors: {} });

export const OPPORTUNITIES_CONTRACTS = [
  PipelineCreate, PipelineUpdate, PipelineDelete, PipelineRestore, PipelineGet, PipelineList, VisibilitySet, OpportunityCreate, OpportunityUpsert,
  OpportunityGet, OpportunityUpdate, OpportunityDelete, OpportunityRestore, OpportunityMove, StatusSet, LostReasonsUpdate, SettingsUpdate, OpportunityList, CardsSet,
  AddPanelGet, AddPanelSet, Forecast, ImportStart, ImportGet,
];
