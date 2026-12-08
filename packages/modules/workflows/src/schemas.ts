// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, Id, PrincipalRef, RecordKind, listParam } from '@mados/record-core';
import * as z from 'zod';
import { toolName } from '@mados/tools';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';

export const FORMAT = 1;
export const FORMATS_READ = [1] as const;

export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });
export const TimeZone = z.string().refine(isNamedTimeZone, 'a named IANA time zone, such as Europe/London');
export const ChannelKind = z.union([
  z.enum(['sms', 'mms', 'email', 'call', 'whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat', 'social-comment']),
  z.string().regex(/^provider:[0-9a-f-]{36}$/),
]);
export const PURPOSE_PATTERN = /^informational:[a-z0-9-]+$/;
export const Purpose = z.union([z.literal('marketing'), z.string().regex(PURPOSE_PATTERN)]);
export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });
export const ItemResult = z.object({ id: Id, ok: z.boolean(), error: z.object({ code: z.string(), message: z.string() }).nullable() });
export const RecordRef = z.object({ kind: RecordKind, id: Id });

export { Filter, Id, PrincipalRef, RecordKind, listParam };

export const Key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const Trigger = z.object({
  id: Key,
  name: z.string().trim().max(100).optional(),
  kind: z.string().min(1),
  options: z.record(z.string(), z.unknown()).default({}),
  filter: Filter.nullable().default(null),
  start: Key.nullable(),
});
export type Trigger = z.output<typeof Trigger>;

const Base = {
  id: Key,
  name: z.string().optional(),
  disabled: z.boolean().default(false),
  next: Key.nullable().optional(),
};

export const Branch = z.looseObject({ id: Key, name: z.string().optional(), next: Key.nullable().optional() });
const branches = <T extends z.ZodRawShape>(extra: T) => z.array(Branch.extend(extra)).min(1);

export const Target = z.union([z.literal('record'), z.object({ linked: z.object({ labelId: Id.optional(), kind: RecordKind.optional() }) })]);

const SendStep = z.looseObject({
  ...Base,
  kind: z.literal('send'),
  channel: ChannelKind,
  channelAccountId: Id.optional(),
  from: z.string().optional(),
  fromName: z.string().optional(),
  to: Target.optional(),
  address: z.string().optional(),
  body: z.string().optional(),
  subject: z.string().optional(),
  emailTemplateId: Id.optional(),
  templateId: Id.optional(),
  variables: z.record(z.string(), z.string()).optional(),
  attachmentIds: z.array(Id).optional(),
  mediaFileIds: z.array(Id).optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  previewText: z.string().optional(),
});
const WindowCheckStep = z.looseObject({ ...Base, kind: z.literal('channel-window'), channel: ChannelKind, channelAccountId: Id.optional(), branches: branches({}) });
const InteractiveStep = z.looseObject({
  ...Base,
  kind: z.literal('interactive'),
  channel: ChannelKind,
  channelAccountId: Id.optional(),
  body: z.string().min(1),
  choices: z.array(z.string().min(1)).min(1),
  waitMinutes: z.number().int().positive(),
  branches: branches({}),
});
const CommentReplyStep = z.looseObject({ ...Base, kind: z.literal('comment-reply'), publicReply: z.string().optional(), privateMessage: z.string().optional() });
const CallStep = z.looseObject({
  ...Base,
  kind: z.literal('call'),
  channelAccountId: Id,
  ringFirst: z.union([z.literal('owner'), z.object({ userId: Id })]),
  detectVoicemail: z.boolean().default(true),
  branches: branches({}),
});
const AiCallStep = z.looseObject({
  ...Base,
  kind: z.literal('ai-call'),
  agentId: Id,
  channelAccountId: Id.optional(),
  branches: branches({}),
});
const VoicemailDropStep = z.looseObject({ ...Base, kind: z.literal('voicemail-drop'), channelAccountId: Id, recordingId: Id });
const PhoneMenuStep = z.looseObject({ ...Base, kind: z.literal('phone-menu'), transferTo: z.object({ option: z.string() }) });
const NotifyStep = z.looseObject({
  ...Base,
  kind: z.literal('notify'),
  to: z.array(z.union([z.literal('owner'), z.literal('followers'), z.object({ userId: Id })])).min(1),
  title: z.string().min(1),
  body: z.string().optional(),
  sms: z.boolean().optional(),
});
const TaskStep = z.looseObject({
  ...Base,
  kind: z.literal('task'),
  title: z.string().min(1),
  description: z.string().optional(),
  assignee: z.union([z.literal('owner'), z.object({ userId: Id }), z.object({ turns: z.array(Id).min(1) })]),
  dueIn: z.object({ amount: z.number().int().nonnegative(), unit: z.enum(['minutes', 'hours', 'days']) }).optional(),
});
const ManualActionStep = z.looseObject({
  ...Base,
  kind: z.literal('manual-action'),
  action: z.enum(['call', 'sms']),
  message: z.string().optional(),
  assignee: z.union([z.literal('owner'), z.object({ userId: Id }), z.object({ turns: z.array(Id).min(1) })]).optional(),
});
const TagStep = z.looseObject({ ...Base, kind: z.literal('tags'), action: z.enum(['add', 'remove']), tags: z.array(z.string()).min(1), target: Target.optional() });
const CopyContactStep = z.looseObject({ ...Base, kind: z.literal('copy-contact'), toSubAccountId: Id });
const UpdateStep = z.looseObject({
  ...Base,
  kind: z.literal('update'),
  target: Target.optional(),
  changes: z
    .array(z.object({ field: z.string().min(1), op: z.enum(['set', 'clear', 'add', 'copy']), value: z.unknown().optional(), from: z.string().optional() }))
    .min(1),
});
const FindCreateStep = z.looseObject({
  ...Base,
  kind: z.literal('find-create'),
  recordKind: RecordKind,
  by: z.object({ field: z.string(), value: z.string() }),
  create: z.record(z.string(), z.unknown()).optional(),
  link: z.object({ labelId: Id }).optional(),
  branches: branches({}).optional(),
});
const AssignStep = z.looseObject({
  ...Base,
  kind: z.literal('assign'),
  action: z.enum(['owner', 'clear-owner', 'add-followers', 'remove-followers']),
  userIds: z.array(Id).optional(),
  turns: z.boolean().default(false),
  keepExisting: z.boolean().default(false),
});
const NoteStep = z.looseObject({ ...Base, kind: z.literal('note'), body: z.string().min(1), target: Target.optional() });
const DeleteStep = z.looseObject({ ...Base, kind: z.literal('delete'), target: Target.optional() });
const OpportunityStep = z.looseObject({
  ...Base,
  kind: z.literal('opportunity'),
  pipelineId: Id,
  stageId: Id.optional(),
  status: z.enum(['open', 'won', 'lost', 'abandoned']).optional(),
  value: z.object({ amountMicros: z.number().int(), currency: Currency.optional() }).optional(),
  ownerId: Id.optional(),
  opportunityName: z.string().optional(),
  source: z.string().optional(),
  allowSeveral: z.boolean().default(false),
  action: z.enum(['upsert', 'remove']).optional(),
});
const FindOpportunityStep = z.looseObject({
  ...Base,
  kind: z.literal('find-opportunity'),
  pipelineId: Id.optional(),
  stageId: Id.optional(),
  status: z.enum(['any', 'open', 'won', 'lost', 'abandoned']),
  branches: branches({}).optional(),
});
const ConversationStep = z.looseObject({
  ...Base,
  kind: z.literal('conversation'),
  action: z.enum(['mark-read', 'mark-unread', 'close', 'reopen', 'star', 'unstar']),
});
const LogCallStep = z.looseObject({
  ...Base,
  kind: z.literal('log-call'),
  direction: z.enum(['outbound', 'inbound']),
  number: z.string().optional(),
  at: z.string().optional(),
  durationSeconds: z.union([z.number().int().nonnegative(), z.string()]).default(0),
  outcome: z.string().optional(),
  note: z.string().optional(),
});
const BookAppointmentStep = z.looseObject({
  ...Base,
  kind: z.literal('book-appointment'),
  calendarId: Id,
  when: z.enum(['next-open', 'given']).default('next-open'),
  start: z.string().trim().min(1).optional(),
  status: z.string().trim().min(1).optional(),
});
const AppointmentStatusStep = z.looseObject({
  ...Base,
  kind: z.literal('appointment-status'),
  appointment: z.enum(['trigger', 'next']).default('trigger'),
  calendarId: Id.optional(),
  status: z.string().trim().min(1),
});
const ReviewChannel = z.enum(['sms', 'email', 'whatsapp']);
const ReviewRequestFields = {
  kind: z.literal('review-request'),
  channel: ReviewChannel.optional(),
  channels: z.array(ReviewChannel).min(1).max(3).optional(),
  sourceId: Id.optional(),
  collectorId: Id.optional(),
  channelAccountId: Id.optional(),
};

function reviewRequestSchema<T extends z.ZodRawShape>(base: T) {
  return z.looseObject({ ...base, ...ReviewRequestFields })
    .refine((step) => step.channel !== undefined || step.channels !== undefined, { path: ['channels'], message: 'Choose at least one channel for the review request.' })
    .meta({ allOf: [{ anyOf: [{ required: ['channels'] }, { required: ['channel'] }] }] });
}
const ReviewRequestStep = reviewRequestSchema(Base);
const InvoiceStep = z.looseObject({
  ...Base,
  kind: z.literal('invoice'),
  document: z.enum(['invoice', 'estimate', 'recurring-invoice']),
  items: z.array(z.object({ productId: Id.optional(), name: z.string(), unitPrice: Money, quantity: z.number().int().positive() })).min(1),
  dueInDays: z.number().int().nonnegative().optional(),
  channels: z.array(z.enum(['email', 'sms'])).min(1),
});
const ChargeStep = z.looseObject({
  ...Base,
  kind: z.literal('charge'),
  amount: z.union([Money, z.object({ field: z.string(), currency: z.string() })]),
  description: z.string().optional(),
  branches: branches({}),
});
const OfferStep = z.looseObject({ ...Base, kind: z.literal('offer-access'), action: z.enum(['grant', 'revoke']), offerId: Id });
const BadgeStep = z.looseObject({ ...Base, kind: z.literal('badge'), action: z.enum(['award', 'revoke']), badgeId: Id });
const ChannelAccessStep = z.looseObject({ ...Base, kind: z.literal('channel-access'), action: z.enum(['grant', 'revoke']), channelId: Id });
const AffiliateStep = z.looseObject({
  ...Base,
  kind: z.literal('affiliate'),
  action: z.enum(['add', 'update', 'remove', 'refer', 'record-sale']),
  campaignId: Id,
  amount: Money.optional(),
  affiliateId: z.string().min(1).optional(),
  status: z.enum(['active', 'paused']).optional(),
  coupon: z.string().min(1).optional(),
  payoutEmail: z.string().min(1).optional(),
});
const WebhookStep = z.looseObject({
  ...Base,
  kind: z.literal('webhook'),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.unknown().optional(),
  credentialId: Id.optional(),
  safeToRepeat: z.boolean().default(false),
  branches: branches({}).optional(),
});
const WorkflowStep = z.looseObject({
  ...Base,
  kind: z.literal('workflow'),
  action: z.enum(['add', 'remove', 'remove-from-all-others']),
  workflowIds: z.array(Id).optional(),
  target: Target.optional(),
});
const ApprovalStep = z.looseObject({
  ...Base,
  kind: z.literal('approval'),
  approverIds: z.array(Id).min(1),
  subject: z.string().min(1),
  waitHours: z.number().positive(),
  about: z.enum(['run', 'post']).optional(),
  branches: branches({}),
});
const ToolStep = z.looseObject({ ...Base, kind: z.literal('tool'), tool: toolName(z.string().min(1)), input: z.record(z.string(), z.unknown()).default({}) });
const AppActionStep = z.looseObject({ ...Base, kind: z.literal('app-action'), appId: Id, action: z.string(), fields: z.record(z.string(), z.unknown()).default({}) });
const WaitStep = z.looseObject({
  ...Base,
  kind: z.literal('wait'),
  for: z.object({ amount: z.number().int(), unit: z.enum(['seconds', 'minutes', 'hours', 'days']) }).optional(),
  until: z
    .object({
      at: Instant.optional(),
      weekday: Weekday.optional(),
      time: LocalTime.optional(),
      field: z.object({ name: z.string(), offsetDays: z.number().int() }).optional(),
      appointment: z.object({ offsetMinutes: z.number().int() }).optional(),
      recurring: z
        .object({
          every: z.enum(['day', 'week', 'month']),
          days: z.array(Weekday).min(1).optional(),
          dayOfMonth: z.number().int().min(1).max(31).optional(),
          time: LocalTime,
          closes: LocalTime.optional(),
        })
        .optional(),
    })
    .optional(),
  event: z
    .object({
      kind: z.enum(['reply', 'email-open', 'task-completed', 'appointment-booked', 'user-reply', 'link-click']),
      within: z.object({ amount: z.number().int().positive(), unit: z.enum(['minutes', 'hours', 'days']) }),
      linkId: Id.optional(),
    })
    .optional(),
  advanceWindow: z.object({ days: z.array(Weekday).min(1).optional(), opens: LocalTime, closes: LocalTime }).optional(),
  conditions: z
    .object({
      filter: Filter,
      within: z.object({ amount: z.number().int().positive(), unit: z.enum(['minutes', 'hours', 'days']) }).optional(),
    })
    .optional(),
  branches: branches({}).optional(),
});
const IfElseStep = z.looseObject({ ...Base, kind: z.literal('if-else'), branches: branches({ condition: Filter.optional() }) });
const GotoStep = z.looseObject({ ...Base, kind: z.literal('goto'), target: Key });
const SplitStep = z.looseObject({ ...Base, kind: z.literal('split'), branches: branches({ percent: z.number().int().min(0).max(100) }) });
const AbTestStep = z.looseObject({
  ...Base,
  kind: z.literal('ab-test'),
  goal: z.object({ event: z.enum(['reply', 'click', 'booking']), withinDays: z.number().int().positive() }),
  autoEnd: z.boolean().default(false),
  branches: branches({ percent: z.number().int().min(0).max(100) }),
});
const RouterStep = z.looseObject({ ...Base, kind: z.literal('router'), value: z.string().min(1), branches: branches({ values: z.array(z.string()).optional() }) });
const LoopStep = z.looseObject({ ...Base, kind: z.literal('loop'), over: z.string().optional(), times: z.number().int().positive().optional(), body: Key });
const GoalStep = z.looseObject({
  ...Base,
  kind: z.literal('goal'),
  condition: z.object({ tag: z.string().optional(), event: z.enum(['booking', 'click', 'reply']).optional() }),
  whenUnmet: z.enum(['wait', 'continue', 'end']),
});
const DripStep = z.looseObject({
  ...Base,
  kind: z.literal('drip'),
  batchSize: z.number().int().positive().max(100_000),
  every: z.object({ amount: z.number().int().positive(), unit: z.enum(['minutes', 'hours', 'days']) }),
});
const FormatterStep = z.looseObject({
  ...Base,
  kind: z.literal('formatter'),
  op: z.string().min(1),
  inputs: z.array(z.string()).min(1),
  options: z.record(z.string(), z.unknown()).default({}),
  output: z.string().min(1),
  writeTo: z.string().optional(),
});
const CodeStep = z.looseObject({
  ...Base,
  kind: z.literal('code'),
  language: z.literal('javascript'),
  source: z.string().min(1),
  inputs: z.record(z.string(), z.string()).default({}),
  allowHosts: z.array(z.string()).default([]),
  secrets: z.record(z.string(), Id).default({}),
  branches: branches({}).optional(),
});
const AiStep = z.looseObject({
  ...Base,
  kind: z.literal('ai'),
  task: z.enum(['summarise', 'translate', 'classify', 'extract', 'decide', 'write', 'agent', 'media']),
  model: z.string().optional(),
  prompt: z.string().optional(),
  source: z.string().optional(),
  memory: z.boolean().default(false),
  fields: z.array(z.object({ name: z.string(), type: z.enum(['text', 'number', 'date', 'money']), writeTo: z.string().optional() })).optional(),
  agent: z
    .object({
      liveAgentId: Id.optional(),
      tools: z.array(z.string()).default([]),
      mcpServerIds: z.array(Id).default([]),
      webSearch: z.boolean().default(false),
      skillIds: z.array(Id).default([]),
      maxToolCalls: z.number().int().positive().default(20),
    })
    .optional(),
  media: z.object({ mode: z.enum(['image', 'video', 'describe']), seconds: z.number().int().positive().optional() }).optional(),
  writeTo: z.string().optional(),
  spendingCap: Money.refine((m) => m.amountMicros >= 0, 'A spending cap is zero or more.').optional(),
  branches: branches({}).optional(),
});

const STEP_SCHEMAS = [
  SendStep, WindowCheckStep, InteractiveStep, CommentReplyStep, CallStep, AiCallStep, VoicemailDropStep, PhoneMenuStep, NotifyStep, TaskStep, ManualActionStep, TagStep,
  CopyContactStep, UpdateStep, FindCreateStep, AssignStep, NoteStep, DeleteStep, OpportunityStep, BookAppointmentStep, AppointmentStatusStep, ReviewRequestStep, InvoiceStep, ChargeStep, OfferStep,
  BadgeStep, ChannelAccessStep, AffiliateStep, WebhookStep, WorkflowStep, ApprovalStep, ToolStep, AppActionStep, WaitStep, IfElseStep, GotoStep, SplitStep, AbTestStep,
  RouterStep, LoopStep, GoalStep, FormatterStep, CodeStep, AiStep, FindOpportunityStep, ConversationStep, LogCallStep, DripStep,
] as const;

export const Step = z.discriminatedUnion('kind', STEP_SCHEMAS);
export type Step = z.output<typeof Step>;
export type StepIn = z.input<typeof Step>;

export const STEP_KINDS: readonly string[] = STEP_SCHEMAS.map((schema) => schema.shape.kind.value);
export const STEP_SCHEMA: ReadonlyMap<string, z.ZodType> = new Map(STEP_SCHEMAS.map((schema) => [schema.shape.kind.value, schema]));

export const StepShared = z.object(Base);
const SHARED: { readonly [K in keyof typeof Base]: true } = { id: true, name: true, disabled: true, next: true };
export const STEP_OWN: ReadonlyMap<string, z.ZodType> = new Map(STEP_SCHEMAS.map((schema) => [schema.shape.kind.value, schema === ReviewRequestStep ? reviewRequestSchema({}) : (schema as z.ZodObject).omit(SHARED)]));

export const Settings = z.object({
  reentry: z.boolean().default(false),
  endOnReply: z.boolean().default(false),
  timeZone: z.union([z.literal('contact'), z.literal('sub-account'), TimeZone]).default('contact'),
  senders: z
    .object({
      channelAccountIds: z.record(z.string(), Id).default({}),
      email: z.string().nullable().default(null),
      fromName: z.string().trim().max(200, 'A From name is at most 200 characters.').nullable().default(null),
    })
    .default({ channelAccountIds: {}, email: null, fromName: null }),
  quietDates: z.array(LocalDate).default([]),
  continueOnCancel: z.boolean().default(false),
  markAsRead: z.boolean().default(false),
  allowMultipleOpportunities: z.boolean().default(false),
});
export type Settings = z.output<typeof Settings>;

export const Definition = z.object({
  format: z.number().int().default(FORMAT),
  triggers: z.array(Trigger).default([]),
  steps: z.array(Step).default([]),
  settings: Settings.default(Settings.parse({})),
});
export type Definition = z.output<typeof Definition>;

export const DEFINITION_EXAMPLE = {
  format: 1,
  triggers: [{ id: 't1', kind: 'tag.added', options: { tag: 'new-enquiry' }, filter: null, start: 's1' }],
  steps: [
    { id: 's1', kind: 'wait', for: { amount: 2, unit: 'days' }, next: 's6' },
    { id: 's6', kind: 'drip', batchSize: 50, every: { amount: 1, unit: 'hours' }, next: 's2' },
    { id: 's2', kind: 'find-opportunity', status: 'open', next: 's3' },
    { id: 's3', kind: 'conversation', action: 'mark-read', next: 's4' },
    { id: 's4', kind: 'log-call', direction: 'outbound', durationSeconds: 300, note: 'Called about the enquiry', next: 's5' },
    { id: 's5', kind: 'tags', action: 'add', tags: ['followed-up'], next: null },
  ],
  settings: {},
} satisfies z.input<typeof Definition>;

export const DefinitionInput = z.looseObject({
  format: z.number().int().optional(),
  triggers: z.array(z.record(z.string(), z.unknown())).optional(),
  steps: z.array(z.record(z.string(), z.unknown())).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});

export const STICKY_COLOURS = ['yellow', 'blue', 'green', 'orange', 'teal', 'pink'] as const;
export const StickyColour = z.enum(STICKY_COLOURS);

export const Notes = z.object({
  workflow: z.string().nullable(),
  steps: z.record(z.string(), z.string()),
  sticky: z.array(z.object({ id: Id, text: z.string(), nearStepId: Key.nullable(), color: StickyColour.optional() })),
});
export type Notes = z.output<typeof Notes>;

export const BINDING_KINDS = ['channel-account', 'email-sender', 'calendar', 'user', 'credential', 'workflow', 'payment-account', 'pipeline', 'form', 'template', 'other'] as const;
export const Binding = z.object({
  key: z.string(),
  kind: z.enum(BINDING_KINDS),
  stepId: Key.nullable(),
  triggerId: Key.nullable(),
  label: z.string(),
  value: Id.nullable(),
});
export type Binding = z.output<typeof Binding>;

export const WorkflowStatus = z.enum(['draft', 'published', 'paused', 'unpublished']);
export type WorkflowStatus = z.output<typeof WorkflowStatus>;

export const VersionKind = z.enum(['publish', 'rollback', 'ab-test-end', 'shared-push', 'undo']);
export const VersionSummary = z.object({
  number: z.number().int(),
  publishedAt: Instant,
  publishedBy: PrincipalRef,
  onBehalfOf: Id.nullable(),
  kind: VersionKind,
  copiedFrom: z.number().int().nullable(),
});
export type VersionSummary = z.output<typeof VersionSummary>;

export const Workflow = z.object({
  id: Id,
  name: z.string(),
  type: Purpose,
  subAccountId: Id.nullable(),
  folderId: Id.nullable(),
  folderPath: z.array(z.string()),
  status: WorkflowStatus,
  liveVersion: z.number().int().nullable(),
  hasDraftChanges: z.boolean(),
  revision: z.number().int(),
  draft: Definition,
  bindings: z.array(Binding),
  notes: Notes,
  lastPublished: VersionSummary.nullable(),
  inboundWebhooks: z.array(z.object({ triggerId: Key, url: z.string().nullable() })),
  shared: z.object({ itemId: Id, following: z.boolean(), locked: z.boolean() }).nullable(),
  counts: z.object({ active: z.number().int(), finished: z.number().int() }),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});
export type Workflow = z.output<typeof Workflow>;

export const Problem = z.object({ stepId: Key.nullable(), triggerId: Key.nullable(), path: z.string(), message: z.string() });
export type Problem = z.output<typeof Problem>;

export const WorkflowSummary = Workflow.pick({ id: true, name: true, type: true, status: true, folderId: true, folderPath: true, liveVersion: true, lastPublished: true, counts: true, createdAt: true, deletedAt: true }).extend({
  triggers: z.array(z.object({ id: Key, kind: z.string() })),
  updatedAt: Instant,
  updatedBy: PrincipalRef.nullable(),
  deletedBy: PrincipalRef.nullable(),
});

export const Version = VersionSummary.extend({
  workflowId: Id,
  definition: Definition,
  pins: z.array(z.object({ kind: z.string(), id: Id, version: z.number().int() })),
  contracts: z.record(z.string(), z.number().int()).optional(),
});

export const Folder = z.object({ id: Id, name: z.string(), parentId: Id.nullable(), path: z.array(z.string()) });

export const LogOutcome = z.enum(['started', 'done', 'skipped', 'waiting', 'branched', 'stopped', 'failed', 'switched-off', 'ended', 'paused', 'resumed']);
export const LogEntry = z.object({
  stepId: Key.nullable(),
  at: Instant,
  outcome: LogOutcome,
  branch: Key.nullable(),
  reason: z.string().nullable(),
  input: z.unknown(),
  output: z.unknown(),
  messageId: Id.nullable(),
  contract: z.number().int().nullable().optional(),
  visitorData: z.literal(true).optional(),
  printed: z.array(z.string()).optional(),
});
export type LogEntry = z.output<typeof LogEntry>;

export const LogFilter = z.object({
  workflowId: Id,
  enrollmentId: Id.optional(),
  stepId: Key.optional(),
  outcome: listParam(LogOutcome).optional(),
  recordId: Id.optional(),
  from: Instant.optional(),
  to: Instant.optional(),
});

export const LogRow = LogEntry.extend({ enrollmentId: Id, record: RecordRef.nullable(), recordName: z.string().nullable() });

export const StartedBy = z.object({
  kind: z.enum(['trigger', 'user', 'app', 'workflow', 'live-ai-agent', 'connected-assistant', 'shared-item', 'schedule', 'test']),
  principal: PrincipalRef.nullable(),
  triggerId: Key.nullable(),
  eventId: z.string().nullable(),
  workflowId: Id.nullable(),
});
export type StartedBy = z.output<typeof StartedBy>;

export const WaitingOn = z.object({
  kind: z.enum(['wait', 'event', 'send-window', 'paused', 'problem', 'approval', 'provider']),
  until: Instant.nullable(),
  reason: z.string(),
  requestId: Id.nullable(),
});
export type WaitingOn = z.output<typeof WaitingOn>;

export const EnrollmentStatus = z.enum(['active', 'finished', 'ended']);
export const Enrollment = z.object({
  id: Id,
  workflowId: Id,
  workflowName: z.string(),
  version: z.number().int(),
  record: RecordRef.nullable(),
  status: EnrollmentStatus,
  currentStepId: Key.nullable(),
  waitingOn: WaitingOn.nullable(),
  startedBy: StartedBy,
  startedAt: Instant,
  endedAt: Instant.nullable(),
  endReason: z.string().nullable(),
  endedBy: PrincipalRef.nullable(),
  test: z.boolean(),
});
export type Enrollment = z.output<typeof Enrollment>;
export const EnrollmentDetail = Enrollment.extend({ log: z.array(LogEntry) });
export const EnrollmentListed = Enrollment.extend({ nextRunAt: Instant.nullable() });

export const MessageStats = z.object({
  workflowId: Id,
  email: z
    .object({ sent: z.number().int(), delivered: z.number().int(), opened: z.number().int().nullable(), clicked: z.number().int().nullable(), replied: z.number().int(), bounced: z.number().int(), failed: z.number().int() })
    .nullable(),
  sms: z.object({ sent: z.number().int(), delivered: z.number().int(), clicked: z.number().int().nullable(), failed: z.number().int() }).nullable(),
});

export const WorkflowProblem = z.object({
  id: Id,
  workflowId: Id,
  stepId: Key.nullable(),
  message: z.string(),
  fix: z.string(),
  waiting: z.number().int(),
  wallet: z.boolean(),
  lastAt: Instant.nullable(),
});

export const TestStepResult = z.object({
  stepId: Key,
  outcome: LogOutcome,
  branch: Key.nullable(),
  reason: z.string().nullable(),
  reads: z.unknown(),
  changes: z.array(z.object({ tool: z.string(), input: z.unknown() })),
  sends: z.array(z.object({ channel: ChannelKind, to: z.string(), body: z.string() })),
  output: z.unknown(),
});
export type TestStepResult = z.output<typeof TestStepResult>;

export const TestRun = z.object({
  id: Id,
  workflowId: Id,
  recordId: Id,
  real: z.boolean(),
  status: z.enum(['running', 'finished', 'waiting']),
  steps: z.array(TestStepResult),
});

export const TriggerKind = z.object({
  kind: z.string(),
  module: z.string(),
  description: z.string(),
  facts: z.array(z.object({ name: z.string(), type: z.string() })),
  options: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean() })),
  noRecord: z.boolean(),
});

export const TriggerListed = TriggerKind.partial({ module: true, facts: true, options: true, noRecord: true });

export const SendWindow = z.object({
  purpose: Purpose,
  window: z.object({ opens: LocalTime, closes: LocalTime }).nullable(),
  capPerDay: z.number().int().positive().nullable(),
  lockedByAccount: z.boolean(),
});

export const ApprovalRequest = z.object({
  id: Id,
  workflowId: Id,
  enrollmentId: Id,
  status: z.enum(['waiting', 'approved', 'rejected', 'expired']),
  approverIds: z.array(Id),
  subject: z.string(),
  decidedBy: PrincipalRef.nullable(),
  comment: z.string().nullable(),
});

export const SIGNATURE_HEADER = 'x-mados-signature';

export const Use = z.object({ workflowId: Id, workflowName: z.string(), stepId: Key.nullable(), triggerId: Key.nullable() });
export const UseKind = z.enum(['tag', 'form', 'calendar', 'template', 'field', 'smart-list', 'workflow', 'channel-account', 'connection', 'custom-value', 'pipeline', 'record-kind']);
