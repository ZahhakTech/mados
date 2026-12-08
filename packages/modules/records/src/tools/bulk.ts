// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { TenantAccessError, type TenantDatabase, apart, databaseNow } from '@mados/db';
import { unsettledSends } from '@mados/engine';
import { appendAction, type BusinessEventInput, type ChangeLine } from '@mados/outbox';
import {
  rightInWords,
  canonicalJson,
  isInternalAgent,
  NeedsPerson,
  notByAPerson,
  queryBoolean,
  ToolError,
  uuidv7,
  type AnyTool,
  type BatchCall,
  type CallResult,
  type CostEstimate,
  type PermissionCheck,
  type PermissionRequest,
  type Runtime,
  type Surface,
  type TenantContext,
  type ToolContext,
} from '@mados/tools';
import { own, textCharge, withFooter } from '@mados/shared';
import pg, { type ClientBase, type Pool, type PoolConfig } from 'pg';
import * as z from 'zod';
import {
  actingUser,
  AGENT_BULK_LIMIT,
  changed,
  checkValue,
  dbOf,
  ensureTags,
  EXAMPLE_ID,
  type FieldDef,
  checkOperators,
  type Filter,
  filterEnv,
  findRecords,
  forbidden,
  hiddenKeys,
  hooksOf,
  Id,
  invalid,
  isAdmin,
  iso,
  jsonParam,
  kept,
  loadFields,
  mayDo,
  notFound,
  one,
  type Place,
  placeOf,
  queryRecords,
  RecordKind,
  recordTool,
  requireStaff,
  resolveKind,
  listViewer,
  resolveSmartList,
  roleAllows,
  rows,
  saveStates,
  type SharedState,
  sightOf,
  stateOf,
  tagNames,
  tagsByName,
  askedSelection,
  keepAskedSelection,
  unseenIds,
  followSummaries,
  lockOwnerChange,
  tallyFollowOns,
  type FollowTally,
} from '@mados/record-core';
import { BulkAction, BulkJob, BulkResult, Selection } from '../schemas.ts';
import type { Records } from '../types.ts';
import { KIND_TOOL_NAMES } from './kind-names.ts';
import { BoundedOffsetInstant, isTimeZone, shutUntil } from '@mados/shared/local-time';

type Action = z.infer<typeof BulkAction>;
type SendAction = Extract<Action, { type: 'send' }>;
type SelectionShape = z.infer<typeof Selection>;
type Status = 'scheduled' | 'queued' | 'running' | 'waiting' | 'finished' | 'cancelled';
type WaitingKind = 'schedule' | 'batch' | 'wallet' | 'cap' | 'approval';

const SendWindow = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7).describe('The weekdays it may send on: 0 Sunday to 6 Saturday.'),
    opens: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time of day written HH:MM.'),
    closes: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time of day written HH:MM.'),
    timeZone: z.string().min(1).max(64).describe("The IANA time zone its hours are read in (the Sub-account's, as the caller names it)."),
  })
  .describe('A send goes only inside these hours on these weekdays; a batch due outside waits for the next opening.');
type SendWindowShape = z.infer<typeof SendWindow>;
interface KeptWindow {
  window: SendWindowShape | null;
  zoned: boolean;
  zone: string;
}

export const KindBulkInput = z.object({
  selection: Selection,
  action: BulkAction,
  batch: z.object({ size: z.number().int().min(1).max(100_000), everyMinutes: z.number().int().min(1).max(366 * 24 * 60) }).optional(),
  startAt: BoundedOffsetInstant.optional(),
  window: SendWindow.optional(),
  zones: z.array(z.object({ zone: z.string().min(1).max(64), at: BoundedOffsetInstant.optional(), ids: z.array(Id).min(1).max(100_000) })).max(500).optional(),
});

function keptWindow(window: SendWindowShape | undefined, zones: readonly { zone: string }[] | undefined, send: boolean): KeptWindow | null {
  if (window === undefined && zones === undefined) return null;
  if (!send) throw invalid(window === undefined ? 'zones' : 'window', 'Only a send keeps to a send window or its recipients\' time zones.');
  if (window !== undefined) {
    if (!isTimeZone(window.timeZone)) throw invalid('window.timeZone', `${window.timeZone} is not a time zone: name one such as Europe/London.`);
    if (window.opens >= window.closes) throw invalid('window.closes', 'The window closes after it opens, on the same day.');
  }
  for (const [i, group] of (zones ?? []).entries()) if (!isTimeZone(group.zone)) throw invalid(`zones.${i}.zone`, `${group.zone} is not a time zone: name one such as Europe/London.`);
  const days = window === undefined ? null : [...new Set(window.days)].sort((a, b) => a - b);
  return { window: window === undefined || days === null ? null : { ...window, days }, zoned: (zones?.length ?? 0) > 0, zone: window?.timeZone ?? zones?.[0]?.zone ?? 'UTC' };
}

const STALE_DAYS = 3;
const DAY_MS = 86_400_000;

const OPEN: readonly Status[] = ['scheduled', 'queued', 'running', 'waiting'];
const ROUND = 250;
const IN_FLIGHT = 1000;
const DRAIN_MS = 3_000;
const LANES = 6;
const LANE_MIN = 25;
const IN_FLIGHT_WINDOW = 2 * IN_FLIGHT;
const RECHECK_MS = 60_000;
const LOCK_CONNECTIONS = 2;
const JOB_STOPPED = 'The bulk send was cancelled before this message was queued.';
const WALLET_ATTENTION = 'records.bulk-send.wallet';

function rightFor(action: Action): 'edit' | 'delete' {
  return action.type === 'delete' ? 'delete' : 'edit';
}

function actionWords(action: Action, count: number, words: { one: string; many: string }, workflow?: string): string {
  const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  const n = `${count} ${upper(count === 1 ? words.one : words.many)}`;
  const tags = (list: readonly string[]) => (list.length === 1 ? 'a tag' : `${list.length} tags`);
  switch (action.type) {
    case 'delete':
      return `Delete ${n}`;
    case 'tags.add':
      return `Add ${tags(action.tags)} to ${n}`;
    case 'tags.remove':
      return `Remove ${tags(action.tags)} from ${n}`;
    case 'update':
      return action.value === null ? `Clear a field on ${n}` : `Change a field on ${n}`;
    case 'enrol':
      return `Enrol ${n} in the workflow ${workflow ?? 'chosen'}`;
    case 'send':
      return `Send ${action.channel === 'sms' ? 'an SMS' : 'an email'} to ${n}`;
    case 'review-request':
      return `Ask ${n} for a review`;
  }
}

export function destructive(action: Action): boolean {
  return action.type === 'delete' || action.type === 'tags.remove' || (action.type === 'update' && action.value === null);
}

async function checkAction(context: ToolContext, place: Place, kind: string, action: Action): Promise<FieldDef | null> {
  const db = dbOf(context);
  switch (action.type) {
    case 'tags.add':
    case 'tags.remove':
      tagNames(action.tags, 'action.tags');
      return null;
    case 'delete':
      return null;
    case 'enrol':
      return null;
    case 'review-request':
      return null;
    case 'send': {
      if (action.channel === 'sms' && (action.emailTemplateId !== undefined || action.fromName !== undefined)) throw invalid(action.emailTemplateId !== undefined ? 'action.emailTemplateId' : 'action.fromName', 'Only an email takes an email template or a sender name.');
      if (action.channel === 'sms' && action.variables !== undefined) throw invalid('action.variables', 'Only an email takes shared merge values.');
      if (action.channel === 'sms' && action.replyTo !== undefined) throw invalid('action.replyTo', 'Only an email takes a reply-to address.');
      if (action.emailTemplateVersion !== undefined && action.emailTemplateId === undefined) throw invalid('action.emailTemplateVersion', 'Name the email template whose version to send.');
      if (action.previewText !== undefined && (action.channel !== 'email' || action.emailTemplateId === undefined)) throw invalid('action.previewText', 'Only an email sent from a template takes preview text.');
      const templated = action.channel === 'email' && action.emailTemplateId !== undefined;
      if (!templated && action.body.trim() === '') throw invalid('action.body', 'Write the message to send.');
      if (!templated && action.channel === 'email' && (action.subject ?? '').trim() === '') throw invalid('action.subject', 'An email needs a subject.');
      if (action.channel === 'sms' && action.from !== undefined) throw invalid('action.from', 'A text goes from a number: name it in channelAccountId.');
      if (action.channel === 'email' && action.channelAccountId !== undefined) throw invalid('action.channelAccountId', 'An email goes from a sender address: name it in from.');
      return null;
    }
    case 'update': {
      if (action.field === 'ownerId') {
        if (action.value !== null) {
          if (typeof action.value !== 'string' || !/^[0-9a-f-]{36}$/i.test(action.value)) throw invalid('action.value', 'Give the id of a User.');
          await requireStaff(db, place, action.value, 'action.value');
        }
        return null;
      }
      const own = hooksOf(kind)?.bulk;
      if (own?.fields.includes(action.field)) {
        if (context.visibility.hiddenFields.includes(action.field)) throw invalid('action.field', `There is no field "${action.field}" that can be set in bulk.`);
        await own.check(context, place, action.field, action.value);
        return null;
      }
      const defs = await loadFields(db, place, kind);
      const hidden = hiddenKeys(defs, context.visibility);
      const def = defs.find((d) => d.key === action.field);
      if (!def || hidden.has(def.key)) throw invalid('action.field', `There is no field "${action.field}" that can be set in bulk.`);
      checkValue(def, action.value, 'action.value');
      return def;
    }
  }
}

async function resolve(context: ToolContext, place: Place, kind: string, selection: SelectionShape, allowEmpty = false): Promise<string[]> {
  const db = dbOf(context);
  if ('ids' in selection && selection.ids.length === 0) throw invalid('selection', 'No Records are selected.');
  let filter: Filter | null = null;
  let path = 'selection.filter';
  if ('smartListId' in selection) {
    const opened = await resolveSmartList(db, place, selection.smartListId, listViewer(context.tenant), context.visibility);
    if (!opened) throw notFound();
    if (opened.list.kind !== kind) throw invalid('selection.smartListId', `That smart list is of ${opened.list.kind} Records, not ${kind}.`);
    if (opened.broken.length) throw invalid('selection.smartListId', `The smart list names deleted fields: ${opened.broken.join(', ')}.`);
    filter = opened.list.filter;
    path = 'selection.smartListId';
  } else if ('filter' in selection) {
    filter = selection.filter;
  }
  const env = await filterEnv(db, place, kind, context);
  if ('filter' in selection) checkOperators(env, filter, path);
  const sight = await sightOf(context, place, kind);
  const found = await queryRecords(db, env, context.visibility, { ...sight, ...('ids' in selection ? { ids: selection.ids } : filter === null ? {} : { filter, path }) });
  if (found.broken.length) throw invalid(path, `The filter names deleted fields: ${found.broken.join(', ')}.`);
  if (found.ids.length === 0 && !allowEmpty) throw invalid('selection', 'No Records are selected: none matches.');
  return [...new Set(found.ids)];
}

function askHash(input: { kind: string; selection: unknown; action: unknown; batch?: unknown; startAt?: string | undefined }): string {
  return createHash('sha256')
    .update(canonicalJson({ kind: input.kind, selection: input.selection, action: input.action, batch: input.batch ?? null, startAt: input.startAt ?? null }))
    .digest('hex');
}

async function enrolCheck(context: ToolContext, workflowId: string): Promise<{ name: string; sends: boolean }> {
  const result = await context.tools.call('workflows.enrol.check', { workflowId });
  if (!result.ok) {
    if (result.error.code === 'not_found') throw invalid('action.workflowId', 'There is no such workflow here.');
    if (result.error.code === 'unknown_tool') throw invalid('action.workflowId', 'Workflows are not set up here.');
    throw new ToolError(result.error);
  }
  const answer = result.data as { name: string; enrols: boolean; reason: string | null; sends: boolean };
  if (!answer.enrols) throw invalid('action.workflowId', answer.reason ?? 'This workflow does not take Records now.');
  return { name: answer.name, sends: answer.sends };
}

const SMS_ESTIMATE = 'phone.sms.estimate';
const PHONE_LOOKUP = 'phone-lookups.run';

async function messageCost(
  runtime: Runtime,
  tenant: TenantContext,
  action: SendAction,
  contactId: string | undefined,
  read: (tool: string, input: Record<string, unknown>) => Promise<CallResult> = (tool, input) => runtime.run(tool, input, { tenant, surface: surfaceOf(tenant), ourPrices: true }),
): Promise<CostEstimate | null> {
  const sample = { contactId: EXAMPLE_ID, channel: action.channel, body: action.body };
  const one = (await runtime.quote?.('conversations.send', sample, tenant)) ?? runtime.estimate('conversations.send', sample);
  if (!one || action.channel !== 'sms' || contactId === undefined) return one;
  type Estimate = { segments?: number; cost?: { amountMicros: number; currency: string } | null; footer?: string | null; lookup?: string | null; refuse?: string | null; from?: { channelAccountId?: string } | null };
  const estimate = async (input: Record<string, unknown>): Promise<Estimate | null> => {
    const answer = await read(SMS_ESTIMATE, { body: action.body, contactId, ...input });
    return answer.ok ? (answer.data as Estimate) : null;
  };
  const first = await estimate({});
  if (first === null) return one;
  const numberId = first.from?.channelAccountId;
  const plain = numberId === undefined ? first : ((await estimate({ channelAccountId: numberId })) ?? first);
  const footed = typeof plain.footer === 'string' && plain.footer !== '' ? await estimate({ body: withFooter(action.body, plain.footer), ...(numberId === undefined ? {} : { channelAccountId: numberId }) }) : null;
  const segments = Math.max(1, plain.segments ?? 1, footed?.segments ?? 1);
  const lookupSample = { contactId, phone: '+12025550100' };
  const lookup = plain.lookup === 'needed' ? ((await runtime.quote?.(PHONE_LOOKUP, lookupSample, tenant)) ?? runtime.estimate(PHONE_LOOKUP, lookupSample)) : null;
  const priced = footed?.cost ?? plain.cost ?? undefined;
  const pricedSegments = footed === null ? (plain.segments ?? 0) : (footed.segments ?? 0);
  const us = one.amountMicros / textCharge(action.body).units;
  const contact = priced !== undefined && priced.currency === one.currency && pricedSegments > 0 ? priced.amountMicros / pricedSegments : 0;
  const segment = Math.max(us, contact);
  const amountMicros = Math.round(segment * segments) + (lookup?.currency === one.currency ? lookup.amountMicros : 0);
  return amountMicros === one.amountMicros ? one : { ...one, amountMicros, description: `${one.description} (${segments} segment${segments === 1 ? '' : 's'}${lookup ? ', with its lookup' : ''})` };
}

async function sendCost(records: Records, context: ToolContext, action: SendAction, ids: readonly string[]): Promise<CostEstimate | null> {
  const runtime = records.runtime?.();
  if (!runtime) return null;
  const one = await messageCost(runtime, context.tenant, action, ids[0], (tool, input) => context.tools.call(tool, input, { ourPrices: true }));
  if (!one) return null;
  const n = ids.length;
  return { amountMicros: one.amountMicros * n, currency: one.currency, description: `${n} ${action.channel === 'email' ? 'emails' : 'texts'} at most, ${one.description.toLowerCase()} each` };
}

async function countedOnGrant(db: ClientBase, place: Place, jobId: string): Promise<number> {
  const sum = await one<{ n: string }>(db, 'SELECT coalesce(sum(grant_micros), 0)::text AS n FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3', [place.subAccountId, place.accountId, jobId]);
  return Number(sum?.n ?? 0);
}

interface JobRow {
  sub_account_id: string;
  account_id: string;
  id: string;
  kind: string;
  action: Action;
  status: Status;
  total: number;
  batch_size: number | null;
  every_minutes: number | null;
  next_batch_at: Date | null;
  start_at: Date | null;
  batch_at: Date | null;
  batch_left: number | null;
  waiting_kind: WaitingKind | null;
  waiting_detail: string | null;
  approval_id: string | null;
  approval_ask: Ask | null;
  spend_approved: boolean;
  spend_raise: SpendRaise | null;
  created_at: Date;
  finished_at: Date | null;
  source: { module: string; id: string } | null;
  sender_tool: string | null;
  started_with: string | null;
  paused_at: Date | null;
  send_window: KeptWindow | null;
  held_at: Date | null;
  principal_kind: string;
  principal_id: string;
  on_behalf_of: string | null;
  permission_version: string;
  version: string;
  done: string;
  skipped: string;
  failed: string;
  not_started: string;
}

type Ask = { type: 'spend'; request: Pick<PermissionRequest, 'surface' | 'tool' | 'input' | 'costEstimate'>; counted?: number } | { type: 'send'; position: number };

interface SpendRaise {
  approvalId: string;
  before: number;
}

const JOB_COLUMNS = `j.sub_account_id, j.account_id, j.id, j.kind, j.action, j.status, j.total, j.batch_size, j.every_minutes, j.next_batch_at, j.start_at, j.batch_at,
    j.batch_left, j.waiting_kind, j.waiting_detail, j.approval_id, j.approval_ask, j.spend_approved, j.spend_raise, j.principal_kind, j.principal_id, j.on_behalf_of,
    j.permission_version, j.version, j.source, j.sender_tool, j.started_with, j.created_at, j.finished_at, j.paused_at, j.send_window, j.held_at`;
const JOB = `SELECT ${JOB_COLUMNS},
    count(*) FILTER (WHERE i.outcome = 'done') AS done, count(*) FILTER (WHERE i.outcome = 'skipped') AS skipped,
    count(*) FILTER (WHERE i.outcome IN ('failed', 'conflict')) AS failed, count(*) FILTER (WHERE i.outcome = 'not-started') AS not_started
  FROM bulk_jobs j LEFT JOIN bulk_job_items i ON i.sub_account_id = j.sub_account_id AND i.account_id = j.account_id AND i.job_id = j.id`;
const GROUP = 'GROUP BY j.sub_account_id, j.account_id, j.id';
const JOB_ALONE = `SELECT ${JOB_COLUMNS}, 0 AS done, 0 AS skipped, 0 AS failed, 0 AS not_started FROM bulk_jobs j`;

interface Report {
  done: number;
  skipped: number;
  failed: number;
  notStarted?: number;
  replied: number;
  messages?: { id: string; contactId: string; outcome: 'done' | 'skipped' | 'failed' | 'not-started'; reason: string | null; replied: boolean }[];
}

function waitingOf(row: JobRow): { kind: WaitingKind | 'paused'; detail: string } | null {
  if (row.paused_at !== null && OPEN.includes(row.status)) return { kind: 'paused', detail: `Paused since ${row.paused_at.toISOString()}: nothing more goes until it is resumed.` };
  if (row.status === 'scheduled') return { kind: 'schedule', detail: `It starts at ${iso(row.start_at) ?? 'the time set'}.` };
  if (row.status !== 'waiting' || row.waiting_kind === null) return null;
  return { kind: row.waiting_kind, detail: row.waiting_detail ?? '' };
}

function jobOut(row: JobRow, report: Report | null = null) {
  const done = report ? report.done : Number(row.done);
  const skipped = Number(row.skipped) + (report?.skipped ?? 0);
  const failed = Number(row.failed) + (report?.failed ?? 0);
  const notStarted = Number(row.not_started) + (report?.notStarted ?? 0);
  const progress = row.total === 0 ? 100 : row.status === 'finished' ? 100 : Math.min(100, Math.floor(((done + skipped + failed) / row.total) * 1000) / 10);
  return {
    id: row.id,
    kind: row.kind,
    action: row.action,
    status: row.status,
    total: row.total,
    done,
    skipped,
    failed,
    notStarted,
    progress,
    createdBy: { kind: row.principal_kind, id: row.principal_id },
    source: row.source ?? null,
    startAt: iso(row.start_at),
    batch: row.batch_size === null || row.every_minutes === null ? null : { size: row.batch_size, everyMinutes: row.every_minutes },
    createdAt: row.created_at.toISOString(),
    finishedAt: iso(row.finished_at),
    waitingFor: waitingOf(row),
    ...(row.action.type === 'send' ? { replied: report?.replied ?? 0 } : {}),
  };
}

const jobUser = (row: JobRow) => (row.principal_kind === 'user' ? row.principal_id : row.on_behalf_of);

async function visibleJob(context: ToolContext, place: Place, id: string, lock = false): Promise<JobRow> {
  const db = dbOf(context);
  if (lock) await db.query('SELECT 1 FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
  const row = await one<JobRow>(db, `${JOB} WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.id = $3 ${GROUP}`, [place.subAccountId, place.accountId, id]);
  if (!row) throw notFound();
  if (jobUser(row) !== actingUser(context.tenant) && !(await isAdmin(context, place))) throw notFound();
  return row;
}

async function reportOf(context: ToolContext, row: JobRow, messages = false): Promise<Report | null> {
  if (row.action.type !== 'send') return null;
  const result = await context.tools.call('conversations.bulk.report', { jobId: row.id, by: { kind: row.principal_kind, id: row.principal_id }, ...(messages ? { messages: true } : {}) });
  return result.ok ? (result.data as Report) : null;
}

function logJob(context: ToolContext, before: JobRow | null, after: JobRow): void {
  const value = (r: JobRow) => ({ id: r.id, kind: r.kind, action: r.action, status: r.status, total: r.total, waitingFor: r.waiting_kind, paused: r.paused_at !== null });
  changed(context, 'bulk-job', after.id, before && { value: value(before), version: Number(before.version) }, { value: value(after), version: Number(after.version) });
}

async function walletWaits(db: ClientBase, place: Place): Promise<boolean> {
  const found = await one(db, `SELECT 1 FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND status = 'waiting' AND waiting_kind = 'wallet' LIMIT 1`, [
    place.subAccountId,
    place.accountId,
  ]);
  return found !== undefined;
}

export function bulkTools(records: Records): AnyTool[] {
  const preview = recordTool({
    name: 'records.bulk.preview',
    title: 'Preview a bulk action',
    description:
      'How many Records a bulk action would touch: those chosen, all matching a filter, or all in a smart list, that the caller may see. With withIds, also which ones, so a preview (the assistant\'s card) can act on exactly those. selection is exactly one of {"ids":["<record id>"]}, {"filter":{"field":"tags","op":"is","value":"vip"}} (one condition as the list tools take it, or {"all":[...]} / {"any":[...]} of them) or {"smartListId":"<smart list id>"}. action, when given, is what records.bulk.start would do, such as {"type":"tags.add","tags":["invited"]}.',
    input: z.object({ kind: RecordKind.default('contact'), selection: jsonParam(Selection), action: jsonParam(BulkAction).optional(), withIds: queryBoolean().optional(), allowEmpty: queryBoolean().optional().describe('Return zero when a valid selection has no matches.') }),
    output: z.object({ count: z.number().int(), recordIds: z.array(z.uuid()).optional() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ kind: 'contact', selection: { filter: { field: 'tags', op: 'is', value: 'vip' } }, action: { type: 'tags.add', tags: ['webinar'] } }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const ids = await resolve(context, place, input.kind, input.selection, input.allowEmpty);
      return input.withIds === true ? { count: ids.length, recordIds: ids } : { count: ids.length };
    },
  });

  const start = recordTool({
    name: 'records.bulk.start',
    title: 'Start a bulk action',
    description:
      'Tags, untags, sets one field on, deletes, enrols in a workflow, sends one SMS or email to, or asks for a review (review-request; with a batch of N every 1440 minutes, N a day) many Records (chosen, matching a filter, or a smart list) in a background job, all at once, in batches, or from a set time (startAt). The selection is fixed when it starts. A send fills merge fields such as {{contact.first_name|there}} from each Contact (merge-fields.list offers them; merge-fields.check names any nothing knows, which go out empty or as their fallback) and checks consent for each one as its message goes; it reserves the Wallet a little at a time and waits, saying why, when the Wallet, a spending cap or a Grant cap stops it. selection is exactly one of {"ids":["<record id>"]}, {"filter":{"field":"tags","op":"is","value":"vip"}} or {"smartListId":"<smart list id>"}; action is one of {"type":"tags.add","tags":["invited"]}, {"type":"tags.remove","tags":[...]}, {"type":"update","field":"<field key>","value":...}, {"type":"delete"}, {"type":"enrol","workflowId":"<id>"}, {"type":"send","channel":"sms"|"email","body":"..."} or {"type":"review-request",...}. Follow it with records.bulk.get; undo a change through its Activity log entry. Sends cannot be undone. For agents, a send to more than 20 Contacts needs a person\'s approval, which fixes its recipients. For Opportunities, use opportunities.bulk.start.',
    input: z.object({
      kind: RecordKind.default('contact'),
      ...KindBulkInput.shape,
      source: z.object({ module: z.string().regex(/^[a-z-]+$/), id: Id }).optional(),
      sender: Sender.optional(),
    }),
    output: BulkJob,
    tables: ['bulk_jobs', 'bulk_job_items', 'asked_selections'],
    actionClass: 'compensatable',
    permission: { module: 'contacts', action: 'edit' },
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => destructive(input.action) && 'ids' in input.selection && input.selection.ids.length > AGENT_BULK_LIMIT, agentsAtRunTime: true },
    examples: [{ kind: 'contact', selection: { ids: [EXAMPLE_ID] }, action: { type: 'tags.add', tags: ['webinar'] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = records.now();
      const { tenant } = context;
      const send = input.action.type === 'send';
      const enrol = input.action.type === 'enrol';
      const review = input.action.type === 'review-request';
      const sender = input.sender ?? null;
      if (sender !== null) {
        if (tenant.principal.kind !== 'system') throw forbidden("Only the platform's own jobs say whom a bulk send goes out for.");
        if (!send && !review) throw invalid('sender', 'Only a send or review requests go out for someone.');
        const refused = await senderRefusalIn(context, records, place, sender);
        if (refused !== null) throw forbidden(refused);
      }
      const spec = await resolveKind(db, place, input.kind);
      const module = spec.module;
      const outer = context.via?.at(-1);
      const startedWith = outer !== undefined && KIND_TOOL_NAMES.has(outer) ? outer : null;
      if (enrol && !(await mayDo(context, place, 'workflows', 'edit'))) throw forbidden(`Your Role does not allow you to ${rightInWords('workflows', 'edit')}.`);
      if (enrol && !records.runtime) throw invalid('action.type', 'Bulk enrolments are not set up here.');
      if (send) {
        if (input.kind !== 'contact') throw invalid('kind', 'Messages go to Contacts: choose Contacts to send to.');
        if (sender === null && !(await mayDo(context, place, 'conversations', 'send'))) throw forbidden(`Your Role does not allow you to ${rightInWords('conversations', 'send')}.`);
        if (!records.runtime) throw invalid('action.type', 'Bulk sends are not set up here.');
      } else if (review) {
        if (input.kind !== 'contact') throw invalid('kind', 'Review requests go to Contacts: choose Contacts to ask.');
        if (sender === null && !(await mayDo(context, place, 'reputation', 'send'))) throw forbidden(`Your Role does not allow you to ${rightInWords('reputation', 'send')}.`);
        if (!records.runtime) throw invalid('action.type', 'Bulk review requests are not set up here.');
      } else {
        const right = rightFor(input.action);
        if ((module !== 'contacts' || right !== 'edit') && !(await mayDo(context, place, module, right))) {
          throw forbidden(`Your Role does not allow you to ${rightInWords(module, right)}.`);
        }
      }
      if ('ids' in input.selection && input.selection.ids.length === 0) throw invalid('selection', 'No Records are selected.');
      const kept = keptWindow(input.window, input.zones, send);
      const startAt = input.startAt === undefined ? null : new Date(input.startAt);
      if (startAt !== null && startAt.getTime() <= now) throw invalid('startAt', 'That time has already passed: choose a time in the future to start.');
      await checkAction(context, place, input.kind, input.action);
      const flow = input.action.type === 'enrol' ? await enrolCheck(context, input.action.workflowId) : null;
      const agent = notByAPerson(context);
      const ownGrant = send && sender === null && agent && context.throughCode === undefined && context.grantId === undefined;
      const ask = (send || review || flow?.sends === true || destructive(input.action)) && agent ? askHash(input) : null;
      const outerInput: Record<string, unknown> = { ...input };
      delete outerInput['kind'];
      const keptAs = startedWith === null ? { tool: 'records.bulk.start', input } : { tool: startedWith, input: outerInput };
      const asked = ask !== null ? await askedSelection(db, place, context, { tool: keptAs.tool, ask }) : null;
      const ids = asked ?? (await resolve(context, place, input.kind, input.selection));
      const found = new Set(ids);
      const missing = asked === null && 'ids' in input.selection ? [...new Set(input.selection.ids)].filter((recordId) => !found.has(recordId)) : [];
      const words = actionWords(input.action, ids.length, { one: spec.word, many: spec.words }, flow?.name);
      if (destructive(input.action) && ids.length > AGENT_BULK_LIMIT && agent && context.approved !== true) {
        if (asked === null && ask !== null) keepAskedSelection(context, place, { ...keptAs, ask, ids, action: words });
        throw new NeedsPerson('bulk-delete', `This changes ${ids.length} Records, more than ${AGENT_BULK_LIMIT}, so a person must approve it.`, ids.length);
      }
      if (enrol && agent && ask !== null && ids.length > 1 && context.approved !== true) {
        if (asked === null) keepAskedSelection(context, place, { ...keptAs, ask, ids, action: words });
        throw new NeedsPerson('bulk-send', `Enrolling ${ids.length} Records in ${flow?.name ?? 'a workflow'}, which sends messages, is a bulk send, so a person must approve it.`, ids.length);
      }
      if (send && context.approved !== true) {
        if (agent && ask !== null && ids.length > AGENT_BULK_LIMIT) {
          if (asked === null) keepAskedSelection(context, place, { ...keptAs, ask, ids, action: words });
          const cost = await sendCost(records, context, input.action as SendAction, ids);
          throw new NeedsPerson('bulk-send', `This sends to ${ids.length} Contacts, more than ${AGENT_BULK_LIMIT}, so a person must approve it.`, ids.length, cost ?? undefined, ownGrant);
        }
        if (tenant.principal.kind === 'app') throw new NeedsPerson('bulk-send', 'An App sends to many Contacts only with its bulk send scope.');
      }
      if (review && context.approved !== true) {
        if (agent && ask !== null && ids.length > AGENT_BULK_LIMIT) {
          if (asked === null) keepAskedSelection(context, place, { ...keptAs, ask, ids, action: words });
          throw new NeedsPerson('bulk-send', `This asks ${ids.length} Contacts for a review, more than ${AGENT_BULK_LIMIT}, so a person must approve it.`, ids.length);
        }
        if (tenant.principal.kind === 'app') throw new NeedsPerson('bulk-send', 'An App sends to many Contacts only with its bulk send scope.');
      }
      const id = uuidv7();
      const starter = sender === null ? tenant.principal : senderPrincipal(sender);
      const version = sender === null ? tenant.permissionVersion : await userVersion(db, tenant.accountId, starter);
      await db.query(
        `INSERT INTO bulk_jobs (sub_account_id, account_id, id, kind, action, status, total, batch_size, every_minutes, principal_kind, principal_id,
           on_behalf_of, permission_version, next_batch_at, start_at, batch_at, batch_left, waiting_kind, spend_approved, source, sender_tool, started_with, send_window, spend_raise)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23::jsonb)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.kind,
          JSON.stringify(input.action),
          startAt === null ? 'queued' : 'scheduled',
          ids.length + missing.length,
          input.batch?.size ?? null,
          input.batch?.everyMinutes ?? null,
          starter.kind,
          starter.id,
          starter.onBehalfOf ?? null,
          version,
          startAt,
          startAt ?? new Date(now),
          input.batch?.size ?? null,
          startAt === null ? null : 'schedule',
          agent && context.approved === true,
          input.source === undefined ? null : JSON.stringify(input.source),
          sender?.tool ?? null,
          startedWith,
          kept === null ? null : JSON.stringify(kept),
          ownGrant && context.approved === true && context.approvalId !== undefined ? JSON.stringify({ approvalId: context.approvalId, before: 0 } satisfies SpendRaise) : null,
        ],
      );
      await db.query(
        `INSERT INTO bulk_job_items (sub_account_id, account_id, job_id, position, record_id)
         SELECT $1, $2, $3, x.n - 1, x.id FROM unnest($4::uuid[]) WITH ORDINALITY AS x(id, n)`,
        [place.subAccountId, place.accountId, id, ids],
      );
      if (input.zones !== undefined && input.zones.length > 0) {
        const flat = input.zones.flatMap((group) => group.ids.map((recordId) => ({ recordId, zone: group.zone, at: group.at ?? null })));
        await db.query(
          `UPDATE bulk_job_items i SET zone = z.zone, not_before = z.at
             FROM unnest($4::uuid[], $5::text[], $6::timestamptz[]) AS z(record_id, zone, at)
            WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.job_id = $3 AND i.record_id = z.record_id`,
          [place.subAccountId, place.accountId, id, flat.map((f) => f.recordId), flat.map((f) => f.zone), flat.map((f) => f.at)],
        );
      }
      if (missing.length > 0) {
        await db.query(
          `INSERT INTO bulk_job_items (sub_account_id, account_id, job_id, position, record_id, outcome, reason)
           SELECT $1, $2, $3, $5 + x.n - 1, x.id, 'skipped', $6 FROM unnest($4::uuid[]) WITH ORDINALITY AS x(id, n)`,
          [place.subAccountId, place.accountId, id, missing, ids.length, 'Not found, so it was skipped: it was deleted, or it is not one you can see.'],
        );
      }
      const job = await visibleJob(context, place, id);
      logJob(context, null, job);
      records.wake();
      return jobOut(job);
    },
  });

  const status = recordTool({
    name: 'records.bulk.status',
    title: "Read whether bulk jobs still have work to do",
    description:
      "For a module that started bulk jobs (an email Campaign's sends), inside its own read of what is still to go or how the Campaign stands: each job's status alone (scheduled, queued, running, waiting, finished or cancelled), whoever started it. It names no Record and no count, and is never called on its own; a job that is not in the Sub-account is left out.",
    input: z.object({ ids: z.array(Id).min(1).max(1000) }),
    output: z.object({
      jobs: z.array(
        z.object({
          id: Id,
          status: z.enum(['scheduled', 'queued', 'running', 'waiting', 'finished', 'cancelled']),
          paused: z.boolean().describe('A person paused it, and it has more to do.'),
          batch: z.object({ size: z.number().int(), everyMinutes: z.number().int() }).nullable().describe('The batches it goes in; null: all at once.'),
          zoned: z.boolean().describe("It goes in each recipient's own time zone."),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    nestedIn: ['email-campaigns.usage.find', 'email-campaigns.get', 'email-campaigns.cancel', 'email-campaigns.delete', 'email-campaigns.list', 'email-campaigns.pause', 'email-campaigns.resume', 'email-campaigns.ab-test.decide', 'campaigns.list', 'campaigns.get'],
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<{ id: string; status: Status; paused_at: Date | null; batch_size: number | null; every_minutes: number | null; send_window: KeptWindow | null }>(
        dbOf(context),
        'SELECT id, status, paused_at, batch_size, every_minutes, send_window FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id',
        [place.subAccountId, place.accountId, input.ids],
      );
      return {
        jobs: found.map((j) => ({
          id: j.id,
          status: j.status,
          paused: j.paused_at !== null && OPEN.includes(j.status),
          batch: j.batch_size === null || j.every_minutes === null ? null : { size: j.batch_size, everyMinutes: j.every_minutes },
          zoned: j.send_window?.zoned === true,
        })),
      };
    },
  });

  const sending = recordTool({
    name: 'records.bulk.sending',
    title: "Read when a bulk send's message may go",
    description:
      "For a bulk send's own messages only (a text moved to a later day, an email as it leaves): whether its job still sends (its status, null for none here) and the weekdays (0 Sunday to 6 Saturday) and hours it sends in, with the zone they are read in for this recipient (theirs when the send goes in each recipient's zone, else its window's); hours null when it sends at any time, zone null when it names none. It names no Record and no count.",
    input: z.object({ jobId: Id, recordId: Id }),
    output: z.object({
      status: z.enum(['scheduled', 'queued', 'running', 'waiting', 'finished', 'cancelled']).nullable(),
      zone: z.string().nullable(),
      hours: z.object({ opens: z.string(), closes: z.string(), days: z.array(z.number().int().min(0).max(6)) }).nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    nestedIn: ['conversations.send', 'conversations.messages.retry', 'email.dispatch.prepare'],
    examples: [{ jobId: EXAMPLE_ID, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const job = await one<{ status: Status; send_window: KeptWindow | null; zone: string | null }>(
        dbOf(context),
        `SELECT j.status, j.send_window, i.zone FROM bulk_jobs j
           LEFT JOIN bulk_job_items i ON i.sub_account_id = j.sub_account_id AND i.account_id = j.account_id AND i.job_id = j.id AND i.record_id = $4
          WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.id = $3 LIMIT 1`,
        [place.subAccountId, place.accountId, input.jobId, input.recordId],
      );
      if (!job) return { status: null, zone: null, hours: null };
      const kept = job.send_window;
      const zone = kept === null ? null : kept.zoned && job.zone !== null && isTimeZone(job.zone) ? job.zone : kept.zone;
      const hours = kept?.window ? { opens: kept.window.opens, closes: kept.window.closes, days: kept.window.days } : null;
      return { status: job.status, zone, hours };
    },
  });

  const get = recordTool({
    name: 'records.bulk.get',
    title: 'Read a bulk job',
    description:
      "A bulk job's progress, and with results=true what happened to each Record your Role shows. A send counts its messages as they stand now: sent, skipped (with the consent or other reason), failed (with the provider's or carrier's reason, even one reported later) and replied.",
    input: z.object({ id: Id, results: z.boolean().optional() }),
    output: BulkJob.extend({ results: z.array(BulkResult).optional() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID, results: true }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const job = await visibleJob(context, place, input.id);
      const report = await reportOf(context, job, input.results === true);
      if (!input.results) return jobOut(job, report);
      const items = await rows<{ record_id: string; outcome: z.infer<typeof BulkResult>['outcome']; reason: string | null; message_id: string | null }>(
        dbOf(context),
        'SELECT record_id, outcome, reason, message_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 ORDER BY position',
        [place.subAccountId, place.accountId, job.id],
      );
      const messages = new Map((report?.messages ?? []).map((m) => [m.id, m]));
      const hidden = await unseenIds(context, place, items.map((r) => r.record_id));
      return {
        ...jobOut(job, report),
        results: items.filter((r) => !hidden.has(r.record_id)).map((r) => {
          const message = r.message_id === null ? undefined : messages.get(r.message_id);
          return message ? { recordId: r.record_id, outcome: message.outcome, reason: message.reason } : { recordId: r.record_id, outcome: r.outcome, reason: r.reason };
        }),
      };
    },
  });

  const list = recordTool({
    name: 'records.bulk.list',
    title: 'List bulk jobs',
    description: "The caller's bulk jobs, newest first; an Admin sees everyone's.",
    input: z.object({}),
    output: z.object({ jobs: z.array(BulkJob) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const admin = await isAdmin(context, place);
      const me = actingUser(context.tenant);
      const found = await rows<JobRow>(
        dbOf(context),
        `${JOB} WHERE j.sub_account_id = $1 AND j.account_id = $2
           AND ($3 OR (j.principal_kind = 'user' AND j.principal_id = $4) OR (j.principal_kind <> 'user' AND j.on_behalf_of = $4))
         ${GROUP} ORDER BY j.created_at DESC LIMIT 200`,
        [place.subAccountId, place.accountId, admin, me ?? ''],
      );
      const jobs = [];
      for (const row of found) jobs.push(jobOut(row, await reportOf(context, row)));
      return { jobs };
    },
  });

  const cancel = recordTool({
    name: 'records.bulk.cancel',
    title: 'Cancel a bulk job',
    description:
      'Stops a bulk job between batches, or a scheduled one before it starts. Records already changed keep the change and messages already sent stay sent; the rest stay untouched and are listed as not started.',
    input: z.object({ id: Id }),
    output: BulkJob,
    tables: ['bulk_jobs'],
    actionClass: 'compensatable',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await visibleJob(context, place, input.id, true);
      let stopped = 0;
      if ((before.action.type === 'send' || before.action.type === 'review-request') && before.status !== 'cancelled') {
        const result = await context.tools.call('conversations.bulk.cancel', { jobId: before.id, by: { kind: before.principal_kind, id: before.principal_id } });
        if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError(result.error);
        if (result.ok) stopped = (result.data as { cancelled: number }).cancelled;
      }
      if (!OPEN.includes(before.status) && stopped === 0) return kept(context, jobOut(before, await reportOf(context, before)));
      await db.query(
        `UPDATE bulk_jobs SET status = 'cancelled', next_batch_at = NULL, waiting_kind = NULL, waiting_detail = NULL, finished_at = now(), version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, before.id],
      );
      const after = await visibleJob(context, place, input.id);
      logJob(context, before, after);
      for (const event of await followedSoFar(db, place, before.id, [], true)) context.activity.event(event);
      if (before.waiting_kind === 'wallet' && !(await walletWaits(db, place))) {
        context.activity.event({ type: 'records.bulk.cancelled', schemaVersion: 1, data: { jobId: before.id, attentionResolved: WALLET_ATTENTION } });
      }
      return jobOut(after, await reportOf(context, after));
    },
  });

  const pause = recordTool({
    name: 'records.bulk.pause',
    title: 'Pause a bulk job',
    description:
      'Pauses a bulk job that has more to do (scheduled, in batches, running or waiting): no further round of it runs until records.bulk.resume, whatever it waited on. A round already handing its messages over (a few hundred at most) finishes; messages already queued go. Only its starter or an Admin may pause it.',
    input: z.object({ id: Id }),
    output: BulkJob,
    tables: ['bulk_jobs'],
    actionClass: 'compensatable',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await visibleJob(context, place, input.id, true);
      if (before.paused_at !== null) return kept(context, jobOut(before, await reportOf(context, before)));
      if (!OPEN.includes(before.status)) throw invalid('id', `This bulk job ${before.status === 'cancelled' ? 'was cancelled' : 'finished'}; there is nothing left to pause.`);
      await db.query('UPDATE bulk_jobs SET paused_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id]);
      const after = await visibleJob(context, place, input.id);
      logJob(context, before, after);
      return jobOut(after, await reportOf(context, after));
    },
  });

  const resume = recordTool({
    name: 'records.bulk.resume',
    title: 'Resume a paused bulk job, or bulk sends waiting for money',
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    description:
      `Carries on a bulk job a person paused (by its id), or a bulk send that stopped because the Wallet or a spending cap could not cover its next message, from the first Contact not yet sent to; without an id, every send here waiting for money that you may see, but those that last went more than ${STALE_DAYS} days ago, which stay waiting (skipped counts them): resume one by its id if it should still go, or cancel it. Top up the Wallet first: one that still cannot cover a message stops again. Nobody gets a message twice.`,
    input: z.object({ id: Id.optional() }),
    output: z.object({ jobs: z.array(BulkJob), skipped: z.number().int().describe(`Sends waiting for money left as they are: they last went more than ${STALE_DAYS} days ago.`) }),
    tables: ['bulk_jobs'],
    actionClass: 'compensatable',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{}, { id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let waiting: JobRow[];
      if (input.id !== undefined) {
        waiting = [await visibleJob(context, place, input.id, true)];
      } else {
        const admin = await isAdmin(context, place);
        const me = actingUser(context.tenant);
        waiting = await rows<JobRow>(
          db,
          `${JOB} WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.status = 'waiting' AND j.waiting_kind IN ('wallet', 'cap')
             AND ($3 OR (j.principal_kind = 'user' AND j.principal_id = $4) OR (j.principal_kind <> 'user' AND j.on_behalf_of = $4))
           ${GROUP} ORDER BY j.created_at`,
          [place.subAccountId, place.accountId, admin, me ?? ''],
        );
      }
      const paused = input.id === undefined ? [] : waiting.filter((j) => j.paused_at !== null && OPEN.includes(j.status));
      if (paused.length > 0 && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `Resuming a paused bulk job of ${paused[0]?.total ?? 0} Records sets it going again, so a person must approve it.`, paused[0]?.total);
      }
      if (paused.length > 0) {
        await db.query('UPDATE bulk_jobs SET paused_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
          place.subAccountId,
          place.accountId,
          paused.map((j) => j.id),
        ]);
      }
      const short = waiting.filter((j) => j.status === 'waiting' && (j.waiting_kind === 'wallet' || j.waiting_kind === 'cap'));
      const staleBefore = records.now() - STALE_DAYS * DAY_MS;
      const stale = input.id === undefined ? short.filter((j) => (j.held_at ?? j.batch_at ?? j.start_at ?? j.created_at).getTime() < staleBefore) : [];
      const stopped = short.filter((j) => !stale.includes(j));
      const skipped = stale.length;
      if (stopped.length === 0) {
        if (paused.length === 0) return kept(context, { jobs: waiting.filter((j) => !stale.includes(j)).map((j) => jobOut(j)), skipped });
        const jobs = [];
        for (const before of paused) {
          const after = await visibleJob(context, place, before.id);
          logJob(context, before, after);
          jobs.push(jobOut(after, await reportOf(context, after)));
        }
        records.wake();
        return { jobs, skipped };
      }
      await db.query(
        `UPDATE bulk_jobs SET status = 'running', next_batch_at = NULL, waiting_kind = NULL, waiting_detail = NULL, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])`,
        [place.subAccountId, place.accountId, stopped.map((j) => j.id)],
      );
      const jobs = [];
      for (const before of stopped) {
        const after = await visibleJob(context, place, before.id);
        logJob(context, before, after);
        jobs.push(jobOut(after, await reportOf(context, after)));
      }
      if (!(await walletWaits(db, place))) {
        context.activity.event({ type: 'records.bulk.resumed', schemaVersion: 1, data: { jobIds: stopped.map((j) => j.id), attentionResolved: WALLET_ATTENTION } });
      }
      records.wake();
      return { jobs, skipped };
    },
  });

  return [preview, start, get, status, sending, list, cancel, pause, resume];
}

const NO_QUIET: ReadonlySet<string> = new Set();

async function openZones(tx: ClientBase, place: Place, jobId: string, kept: KeptWindow, at: number): Promise<{ zones: string[]; held: { until: Date; detail: string } }> {
  const groups = await rows<{ zone: string; soonest: Date | null; due: boolean }>(
    tx,
    `SELECT coalesce(zone, $4) AS zone, min(not_before) AS soonest, bool_or(not_before IS NULL OR not_before <= $5) AS due
       FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started' GROUP BY 1`,
    [place.subAccountId, place.accountId, jobId, kept.zone, new Date(at)],
  );
  const days = kept.window === null ? undefined : new Set(kept.window.days);
  const hours = kept.window === null ? null : { opens: kept.window.opens, closes: kept.window.closes };
  const zones: string[] = [];
  let until = Number.POSITIVE_INFINITY;
  for (const group of groups) {
    const zone = isTimeZone(group.zone) ? group.zone : kept.zone;
    const shut = hours === null ? null : shutUntil(hours, NO_QUIET, zone, at, days);
    if (shut === null && group.due) {
      zones.push(group.zone);
      continue;
    }
    until = Math.min(until, Math.max(shut ?? at, group.due ? at : (group.soonest?.getTime() ?? at)));
  }
  const when = new Date(Number.isFinite(until) ? Math.max(until, at + 1000) : at + RECHECK_MS);
  const detail = hours === null ? `It waits for its recipients' local time: the next go at ${when.toISOString()}.` : `Outside its send window: the next batch goes at ${when.toISOString()}.`;
  return { zones, held: { until: when, detail } };
}

export interface BulkRunnerOptions {
  db: TenantDatabase;
  scanner: Pool;
  records: () => Records;
  now?: () => number;
  runtime?: () => Runtime;
  pollMs?: number;
  locks?: Pool;
  permissions?: PermissionCheck;
  onError?: (error: unknown) => void;
}

export interface BulkRunner {
  wake(): void;
  stop(): void;
  drain(): Promise<void>;
}

/** @outside */
export function createBulkRunner(options: BulkRunnerOptions): BulkRunner {
  let stopped = false;
  let running: Promise<void> | null = null;
  const pending = new Set<ReturnType<typeof setTimeout>>();
  const now = options.now ?? Date.now;
  const settings: PoolConfig | undefined = (options.scanner as Partial<Pick<Pool, 'options'>>).options;
  const ownLocks = options.locks === undefined && settings !== undefined ? new pg.Pool({ ...settings, max: LOCK_CONNECTIONS }) : null;
  ownLocks?.on('error', () => undefined);
  const locks = options.locks ?? ownLocks ?? options.scanner;

  async function due(skip: readonly string[]): Promise<JobRow[]> {
    const { rows: found } = await options.scanner.query<JobRow>(
      `${JOB_ALONE} WHERE j.status IN ('scheduled', 'queued', 'running', 'waiting') AND j.waiting_kind IS DISTINCT FROM 'wallet' AND j.paused_at IS NULL
         AND (j.next_batch_at IS NULL OR j.next_batch_at <= $1) AND NOT (j.id = ANY ($2::uuid[]))
       ORDER BY j.created_at LIMIT 20`,
      [new Date(now()), [...skip]],
    );
    return found;
  }

  async function loop(until = Number.POSITIVE_INFINITY): Promise<void> {
    const skip = new Set<string>();
    await settleEndedRaises().catch((error: unknown) => {
      if (error instanceof Error && /after calling end|Connection terminated/.test(error.message)) throw error;
      options.onError?.(error);
    });
    for (;;) {
      if (stopped || performance.now() >= until) return;
      const jobs = (await due([...skip])).sort((a, b) => Number(a.total) - Number(b.total));
      if (jobs.length === 0) return;
      for (const job of jobs) {
        try {
          const moved =
            job.action.type === 'send' || job.action.type === 'enrol' || job.action.type === 'review-request'
              ? await round(job)
              : await runBatch(options.db, options.records(), job, now, options.permissions);
          if (!moved) skip.add(job.id);
        } catch (error) {
          if (error instanceof TenantAccessError) {
            await settle(options.scanner, job, 'The User who started this job can no longer work in this Sub-account.');
            continue;
          }
          skip.add(job.id);
          if (error instanceof Error && /after calling end|Connection terminated/.test(error.message)) throw error;
          options.onError?.(error);
        }
      }
    }
  }

  async function round(scanned: JobRow): Promise<boolean> {
    const runtime = options.runtime?.();
    if (!runtime) {
      await settle(options.scanner, scanned, `Not done: bulk ${scanned.action.type === 'send' ? 'sends' : 'enrolments'} are not set up here.`);
      return true;
    }
    const client = await locks.connect();
    let broken = false;
    try {
      const locked = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 7041)) AS ok', [scanned.id]);
      if (locked.rows[0]?.ok !== true) return false;
      try {
        if (scanned.sender_tool !== null) {
          const refused = await senderRefusal(options.records().tools, options.permissions, scanned, { ...senderOf(scanned), tool: scanned.sender_tool });
          if (refused !== null) {
            await settleOn(client, scanned, `Stopped: ${refused}`);
            return true;
          }
        }
        return scanned.action.type === 'send' ? await sendLocked(runtime, client, scanned) : await callLocked(runtime, client, scanned);
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 7041))', [scanned.id]).catch(() => {
          broken = true;
        });
      }
    } finally {
      client.release(broken);
    }
  }

  async function settleRaise(tx: ClientBase, tenant: TenantContext, job: Pick<JobRow, 'sub_account_id' | 'account_id' | 'id'>, raise: SpendRaise): Promise<void> {
    const place: Place = { subAccountId: job.sub_account_id, accountId: job.account_id };
    await tx.query('SAVEPOINT bulk_raise_settled');
    try {
      const countedMicros = Math.max(0, (await countedOnGrant(tx, place, job.id)) - raise.before);
      await options.permissions?.spends?.settleRaise?.({ tenant, db: tx, grantId: tenant.principal.id, approvalId: raise.approvalId, countedMicros });
      await tx.query('UPDATE bulk_jobs SET spend_raise = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, job.id]);
      await tx.query('RELEASE SAVEPOINT bulk_raise_settled');
    } catch (error) {
      await tx.query('ROLLBACK TO SAVEPOINT bulk_raise_settled').catch(() => undefined);
      options.onError?.(error);
    }
  }

  async function settleEndedRaises(): Promise<void> {
    const { rows: ended } = await options.scanner.query<JobRow>(`${JOB_ALONE} WHERE j.spend_raise IS NOT NULL AND j.status IN ('finished', 'cancelled') ORDER BY j.created_at LIMIT 20`);
    for (const job of ended) {
      const raise = job.spend_raise;
      if (raise === null) continue;
      let starter: TenantContext | null = null;
      try {
        const reader = await options.scanner.connect();
        const tenant = await starterOf(reader, job).finally(() => reader.release());
        starter = tenant;
        await options.db.withTenantClient(tenant, (tx) => settleRaise(tx, tenant, job, raise));
      } catch (error) {
        if (error instanceof Error && /after calling end|Connection terminated/.test(error.message)) throw error;
        if (error instanceof TenantAccessError && starter !== null) await settleRaiseAway(starter, job, raise);
        else options.onError?.(error);
      }
    }
  }

  async function settleRaiseAway(starter: TenantContext, job: JobRow, raise: SpendRaise): Promise<void> {
    const place: Place = { subAccountId: job.sub_account_id, accountId: job.account_id };
    const spends = options.permissions?.spends;
    try {
      const reader = await options.scanner.connect();
      const counted = await countedOnGrant(reader, place, job.id).finally(() => reader.release());
      const countedMicros = Math.max(0, counted - raise.before);
      const atAccount: TenantContext = { ...starter, subAccountId: null };
      try {
        await options.db.withTenantClient(atAccount, (tx) => spends?.settleRaise?.({ tenant: atAccount, db: tx, grantId: starter.principal.id, approvalId: raise.approvalId, countedMicros }) ?? Promise.resolve());
      } catch (error) {
        if (!(error instanceof TenantAccessError)) throw error;
        await spends?.settleRaiseEnded?.({ accountId: job.account_id, grantId: starter.principal.id, approvalId: raise.approvalId, countedMicros });
      }
    } catch (error) {
      if (error instanceof Error && /after calling end|Connection terminated/.test(error.message)) throw error;
      options.onError?.(error);
      return;
    }
    await options.scanner.query('UPDATE bulk_jobs SET spend_raise = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [job.sub_account_id, job.account_id, job.id]).catch((e: unknown) => options.onError?.(e));
  }

  async function starterOf(reader: ClientBase, job: JobRow): Promise<TenantContext> {
    const principal: TenantContext['principal'] = {
      kind: job.principal_kind as TenantContext['principal']['kind'],
      id: job.principal_id,
      ...(job.on_behalf_of === null ? {} : { onBehalfOf: job.on_behalf_of }),
    };
    let permissionVersion = Number(job.permission_version);
    const userId = principal.kind === 'user' ? principal.id : (principal.onBehalfOf ?? null);
    if (userId !== null) {
      const { rows: found } = await reader.query<{ permission_version: string }>('SELECT permission_version FROM users WHERE account_id = $1 AND id = $2', [
        job.account_id,
        userId,
      ]);
      if (found[0]) permissionVersion = Number(found[0].permission_version);
    }
    return { accountId: job.account_id, subAccountId: job.sub_account_id, principal, permissionVersion };
  }

  async function callLocked(runtime: Runtime, reader: ClientBase, scanned: JobRow): Promise<boolean> {
    const at = now();
    const { rows: fresh } = await reader.query<JobRow>(`${JOB_ALONE} WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.id = $3`, [
      scanned.sub_account_id,
      scanned.account_id,
      scanned.id,
    ]);
    const job = fresh[0];
    if (!job || !OPEN.includes(job.status) || job.paused_at !== null || (job.next_batch_at !== null && job.next_batch_at.getTime() > at)) return false;
    const action = job.action as Extract<Action, { type: 'enrol' | 'review-request' }>;
    const tenant = await starterOf(reader, job);
    const place: Place = { subAccountId: job.sub_account_id, accountId: job.account_id };
    const surface = surfaceOf(tenant);
    const agent = isInternalAgent(job.principal_kind);
    const plan = await options.db.withTenantClient(tenant, async (tx) => {
      const fresh = job.status === 'scheduled' || (job.status === 'waiting' && job.waiting_kind === 'batch');
      const batchAt = fresh ? (job.next_batch_at ?? new Date(at)) : (job.batch_at ?? new Date(at));
      const batchLeft = job.batch_size === null ? null : fresh ? job.batch_size : (job.batch_left ?? job.batch_size);
      const items = await rows<{ position: number; record_id: string }>(
        tx,
        `SELECT position, record_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started' ORDER BY position LIMIT $4`,
        [place.subAccountId, place.accountId, job.id, Math.min(ROUND, batchLeft ?? ROUND)],
      );
      const live = new Map(
        (await rows<{ id: string; deleted_at: Date | null }>(tx, 'SELECT id, deleted_at FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
          place.subAccountId,
          place.accountId,
          items.map((i) => i.record_id),
        ])).map((r) => [r.id, r.deleted_at === null]),
      );
      return { items, live, batchAt, batchLeft };
    });
    if (plan.items.length === 0) {
      await recordRound(job, tenant, { status: 'finished' });
      return true;
    }
    const outcomes: Outcome[] = plan.items
      .filter((i) => plan.live.get(i.record_id) !== true)
      .map((i) => ({ position: i.position, recordId: i.record_id, outcome: 'skipped', reason: 'Skipped: the Record was deleted.', messageId: null }));
    const going = plan.items.filter((i) => plan.live.get(i.record_id) === true);
    const review = action.type === 'review-request';
    const groups = agent || review ? going.map((i) => [i]) : going.length ? [going] : [];
    const tool = review ? 'review-requests.send' : 'workflows.enrol';
    const inputOf = (group: { record_id: string }[]): Record<string, unknown> =>
      action.type === 'review-request'
        ? {
            contactId: group[0]?.record_id,
            ...(action.channel === undefined ? {} : { channel: action.channel }),
            ...(action.message === undefined ? {} : { message: action.message }),
            ...(action.override === undefined ? {} : { override: action.override }),
            bulkJobId: job.id,
          }
        : { workflowId: action.workflowId, recordIds: group.map((i) => i.record_id) };
    const marksOf = (group: { record_id: string }[], data: unknown): { record_id: string; outcome: 'done' | 'skipped'; reason: string | null }[] => {
      if (review) {
        const answer = data as { status?: string; statusDetail?: string | null } | null;
        const unsent = answer?.status === 'skipped' || answer?.status === 'blocked';
        const why = (answer?.statusDetail ?? '').trim().replace(/[.!]+$/, '') || (answer?.status === 'blocked' ? 'not sent' : 'not asked');
        return group.map((i) => (unsent ? { record_id: i.record_id, outcome: 'skipped', reason: `Skipped: ${why}.` } : { record_id: i.record_id, outcome: 'done', reason: null }));
      }
      const answer = data as { enrolled?: string[]; skipped?: { recordId: string; reason: string }[] } | null;
      return [
        ...(answer?.enrolled ?? []).map((recordId) => ({ record_id: recordId, outcome: 'done' as const, reason: null })),
        ...(answer?.skipped ?? []).map((s) => ({ record_id: s.recordId, outcome: 'skipped' as const, reason: `Skipped: ${s.reason}.` })),
      ];
    };
    const calls: BatchCall[] = groups.map((group) => ({
      name: tool,
      input: inputOf(group),
      operationId: `bulk.${job.id}.${createHash('sha256').update(group.map((i) => i.record_id).join(',')).digest('hex').slice(0, 40)}`,
      beforeRelease: async (tx, data) => {
        const live = await one<{ status: Status }>(tx, 'SELECT status FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR SHARE', [
          place.subAccountId,
          place.accountId,
          job.id,
        ]);
        if (!live || !OPEN.includes(live.status)) throw new ToolError({ code: 'invalid_input', message: JOB_STOPPED });
        const marks = marksOf(group, data);
        await tx.query(
          `UPDATE bulk_job_items i SET outcome = x.outcome, reason = x.reason FROM jsonb_to_recordset($4::jsonb) AS x(record_id uuid, outcome text, reason text)
           WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.job_id = $3 AND i.record_id = x.record_id AND i.outcome = 'not-started'`,
          [place.subAccountId, place.accountId, job.id, JSON.stringify(marks)],
        );
      },
    }));
    const results = calls.length ? await runtime.runBatch(calls, { tenant, surface }) : [];
    let lost: string | null = null;
    let later = false;
    let stop: { kind: 'wallet' | 'cap'; detail: string; retryMs?: number } | null = null;
    groups.forEach((group, i) => {
      const result = results[i];
      if (result === undefined) return;
      if (result.ok) {
        const marks = marksOf(group, result.data);
        for (const item of group) {
          const mark = marks.find((m) => m.record_id === item.record_id);
          outcomes.push({ position: item.position, recordId: item.record_id, outcome: mark?.outcome === 'skipped' ? 'skipped' : 'done', reason: mark?.reason ?? null, messageId: null });
        }
        return;
      }
      const { error } = result;
      if (error.code === 'invalid_input' && error.message === JOB_STOPPED) return;
      if (review && error.code === 'quota_exceeded') {
        stop ??= error.retryAfterSeconds === undefined ? { kind: 'wallet', detail: `Waiting for money: ${error.message}` } : { kind: 'cap', detail: `Waiting for the spending cap: ${error.message}`, retryMs: error.retryAfterSeconds * 1000 };
        return;
      }
      if (review && error.code === 'invalid_input') {
        for (const item of group) outcomes.push({ position: item.position, recordId: item.record_id, outcome: 'skipped', reason: `Skipped: ${error.message}`, messageId: null });
        return;
      }
      if (error.code === 'forbidden' || error.code === 'invalid_input' || error.code === 'approval_required') lost ??= error.message;
      else if (error.code === 'not_found') {
        for (const item of group) outcomes.push({ position: item.position, recordId: item.record_id, outcome: 'skipped', reason: 'Skipped: the Record was deleted or is out of reach.', messageId: null });
      } else {
        later = true;
        options.onError?.(new Error(`bulk ${action.type} ${job.id}: ${tool} failed (${error.code}): ${error.message}`));
      }
    });
    await recordRound(job, tenant, { outcomes, lost, stop, later, batchAt: plan.batchAt, batchLeft: plan.batchLeft });
    return outcomes.length > 0 || lost !== null || stop !== null;
  }

  async function sendLocked(runtime: Runtime, reader: ClientBase, scanned: JobRow): Promise<boolean> {
    const at = now();
    const { rows: fresh } = await reader.query<JobRow>(`${JOB_ALONE} WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.id = $3`, [
      scanned.sub_account_id,
      scanned.account_id,
      scanned.id,
    ]);
    const job = fresh[0];
    if (!job || !OPEN.includes(job.status) || job.paused_at !== null || job.waiting_kind === 'wallet' || (job.next_batch_at !== null && job.next_batch_at.getTime() > at)) return false;
    const tenant = await starterOf(reader, job);
    const place: Place = { subAccountId: job.sub_account_id, accountId: job.account_id };
    const action = job.action as SendAction;
    const surface = surfaceOf(tenant);
    const agent = isInternalAgent(job.principal_kind);

    const spendAsked = job.status === 'waiting' && job.waiting_kind === 'approval' && job.approval_id !== null && job.approval_ask?.type === 'spend';
    let priced: CostEstimate | null = null;
    if (agent && !job.spend_approved && !spendAsked && options.permissions) {
      const first = await reader.query<{ record_id: string }>(
        `SELECT i.record_id FROM bulk_job_items i
           JOIN records r ON r.sub_account_id = i.sub_account_id AND r.account_id = i.account_id AND r.id = i.record_id AND r.deleted_at IS NULL
         WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.job_id = $3 AND i.outcome = 'not-started' ORDER BY i.position LIMIT 1`,
        [place.subAccountId, place.accountId, job.id],
      );
      const contactId = first.rows[0]?.record_id;
      if (contactId !== undefined) priced = await messageCost(runtime, tenant, action, contactId);
    }

    const plan = await options.db.withTenantClient(tenant, async (tx) => {
      let spendApproved = job.spend_approved;
      let spendRaise = job.spend_raise;
      let approval: { id: string; position: number } | null = null;
      if (job.status === 'waiting' && job.waiting_kind === 'approval' && job.approval_id !== null && job.approval_ask !== null) {
        const asked = job.approval_ask;
        if (asked.type === 'spend') {
          const decision = options.permissions
            ? await options.permissions.check({ ...asked.request, tenant, sensitive: false, approvalId: job.approval_id, operationId: `bulk.${job.id}.spend.${job.approval_id}`, db: tx })
            : { outcome: 'allow' as const };
          if (decision.outcome === 'approval-required') return { wait: true as const };
          if (decision.outcome === 'deny') return { declined: decision.reason };
          spendApproved = true;
          spendRaise = { approvalId: job.approval_id, before: asked.counted ?? 0 };
        } else {
          approval = { id: job.approval_id, position: asked.position };
        }
      }
      const fresh = job.status === 'scheduled' || (job.status === 'waiting' && job.waiting_kind === 'batch');
      const batchAt = fresh ? (job.next_batch_at ?? new Date(at)) : (job.batch_at ?? new Date(at));
      const batchLeft = job.batch_size === null ? null : fresh ? job.batch_size : (job.batch_left ?? job.batch_size);
      const first = await one<{ position: number }>(
        tx,
        `SELECT position FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started' ORDER BY position LIMIT 1`,
        [place.subAccountId, place.accountId, job.id],
      );
      if (!first) return { finished: true as const, batchAt, batchLeft, spendApproved, spendRaise };
      const recent = await rows<{ message_id: string }>(
        tx,
        `SELECT message_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND position >= $4 AND position < $5 AND message_id IS NOT NULL`,
        [place.subAccountId, place.accountId, job.id, Math.max(0, first.position - IN_FLIGHT_WINDOW), first.position],
      );
      const room = IN_FLIGHT - (await unsettledSends(tx, recent.map((r) => r.message_id)));
      if (room <= 0) return { full: true as const };
      const size = Math.min(ROUND, room, batchLeft ?? ROUND);
      const open = job.send_window === null ? null : await openZones(tx, place, job.id, job.send_window, at);
      if (open !== null && open.zones.length === 0) return { held: open.held, spendApproved, spendRaise };
      const items = await rows<{ position: number; record_id: string }>(
        tx,
        open === null
          ? `SELECT position, record_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started' ORDER BY position LIMIT $4`
          : `SELECT position, record_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'
               AND coalesce(zone, $5) = ANY ($6::text[]) AND (not_before IS NULL OR not_before <= $7) ORDER BY position LIMIT $4`,
        open === null ? [place.subAccountId, place.accountId, job.id, size] : [place.subAccountId, place.accountId, job.id, size, job.send_window?.zone ?? 'UTC', open.zones, new Date(at)],
      );
      const live = new Map(
        (await rows<{ id: string; deleted_at: Date | null }>(tx, 'SELECT id, deleted_at FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
          place.subAccountId,
          place.accountId,
          items.map((i) => i.record_id),
        ])).map((r) => [r.id, r.deleted_at === null]),
      );
      const gone = items.filter((i) => live.get(i.record_id) !== true);
      let going = items.filter((i) => live.get(i.record_id) === true);
      let ask: { id: string; ask: Ask } | null = null;
      const unit = agent && !spendApproved && going.length > 0 ? priced : null;
      if (agent && !spendApproved && options.permissions && unit !== null && unit.amountMicros > 0 && going.length > 0) {
        const check = options.permissions;
        const spend = (n: number) => ({ amountMicros: n * unit.amountMicros, currency: unit.currency, description: `${n} more messages of a bulk send` });
        const request = (n: number, input: unknown) => ({
          tenant,
          surface,
          tool: { name: 'records.bulk.start', permission: { module: 'conversations', action: 'send' as const }, actionClass: 'irreversible' as const },
          input,
          sensitive: false,
          costEstimate: spend(n),
          approvalId: null,
          operationId: null,
        });
        const fits = async (n: number): Promise<'allow' | 'over' | 'deny'> => {
          await tx.query('SAVEPOINT bulk_spend');
          try {
            const decision = await check.check({ ...request(n, { id: job.id }), db: tx });
            return decision.outcome === 'allow' ? 'allow' : decision.outcome === 'approval-required' ? 'over' : 'deny';
          } finally {
            await tx.query('ROLLBACK TO SAVEPOINT bulk_spend');
            await tx.query('RELEASE SAVEPOINT bulk_spend');
          }
        };
        if ((await fits(going.length)) !== 'allow') {
          let lo = 0;
          let hi = going.length - 1;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if ((await fits(mid)) === 'allow') lo = mid;
            else hi = mid - 1;
          }
          const allowed = lo;
          going = going.slice(0, allowed);
          const rest = await rows<{ record_id: string }>(
            tx,
            `SELECT record_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started' ORDER BY position OFFSET $4`,
            [place.subAccountId, place.accountId, job.id, gone.length + allowed],
          );
          const input = { id: job.id, recordIds: rest.map((r) => r.record_id) };
          const filed = await check.check({ ...request(allowed + rest.length, input), db: tx });
          if (filed.outcome === 'approval-required') {
            const asked = request(allowed + rest.length, input);
            ask = { id: filed.approvalId, ask: { type: 'spend', request: { surface: asked.surface, tool: asked.tool, input: asked.input, costEstimate: asked.costEstimate }, counted: await countedOnGrant(tx, place, job.id) } };
          }
        }
      }
      return { items: going, gone, batchAt, batchLeft, spendApproved, spendRaise, approval, ask };
    });

    if ('wait' in plan) {
      await recordRound(job, tenant, { status: 'waiting', next: new Date(at + RECHECK_MS) });
      return false;
    }
    if ('declined' in plan) {
      await recordRound(job, tenant, { status: 'cancelled', detail: `Stopped: a person did not approve spending past the Grant's cap (${plan.declined})` });
      return true;
    }
    if ('full' in plan) return false;
    if ('held' in plan) {
      await recordRound(job, tenant, { held: plan.held, spendApproved: plan.spendApproved, spendRaise: plan.spendRaise });
      return false;
    }
    if ('finished' in plan) {
      await recordRound(job, tenant, { status: 'finished', spendApproved: plan.spendApproved, spendRaise: plan.spendRaise });
      return true;
    }

    const calls: { call: BatchCall; position: number; recordId: string }[] = plan.items.map((item) => ({
      position: item.position,
      recordId: item.record_id,
      call: {
        name: 'conversations.send',
        input: {
          contactId: item.record_id,
          channel: action.channel,
          body: action.body,
          bulkJobId: job.id,
          purpose: action.purpose ?? 'marketing',
          ...(action.channel === 'email'
            ? {
                ...(action.subject === undefined && action.emailTemplateId !== undefined ? {} : { subject: action.subject ?? '' }),
                ...(action.from === undefined ? {} : { from: action.from }),
                ...(action.fromName === undefined ? {} : { fromName: action.fromName }),
                ...(action.replyTo === undefined ? {} : { replyTo: action.replyTo }),
                ...(action.emailTemplateId === undefined ? {} : { emailTemplateId: action.emailTemplateId }),
                ...(action.emailTemplateVersion === undefined ? {} : { emailTemplateVersion: action.emailTemplateVersion }),
                ...(action.previewText === undefined ? {} : { previewText: action.previewText }),
                ...(action.variables === undefined ? {} : { variables: action.variables }),
              }
            : {}),
          ...(action.channelAccountId === undefined ? {} : { channelAccountId: action.channelAccountId }),
        },
        operationId: `bulk.${job.id}.${item.record_id}`,
        ...(plan.approval !== null && plan.approval.position === item.position ? { approvalId: plan.approval.id } : {}),
        ...(plan.spendRaise === null || plan.spendRaise === undefined ? {} : { forApproval: plan.spendRaise.approvalId }),
        beforeRelease: async (tx, data, counted) => {
          const live = await one<{ status: Status }>(tx, 'SELECT status FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR SHARE', [
            place.subAccountId,
            place.accountId,
            job.id,
          ]);
          if (!live || !OPEN.includes(live.status)) throw new ToolError({ code: 'invalid_input', message: JOB_STOPPED });
          const messageId = (data as { id?: unknown } | null)?.id;
          await tx.query(
            `UPDATE bulk_job_items SET outcome = 'done', reason = NULL, message_id = $5, grant_micros = $6 WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND position = $4`,
            [place.subAccountId, place.accountId, job.id, item.position, typeof messageId === 'string' ? messageId : null, agent ? (counted?.get(job.principal_id) ?? 0) : null],
          );
        },
      },
    }));
    const resultOf = new Map<(typeof calls)[number], CallResult>();
    const groups = agent && calls.length > 1 ? [calls.slice(0, 1), calls.slice(1)] : [calls];
    for (const group of groups) {
      if (group.length === 0) continue;
      const ordered = [...group].sort((a, b) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0));
      const lanes = Math.min(LANES, Math.ceil(ordered.length / LANE_MIN));
      const size = Math.ceil(ordered.length / lanes);
      const parts = Array.from({ length: lanes }, (_, n) => ordered.slice(n * size, (n + 1) * size));
      const got = await Promise.all(
        parts.map(async (part) => {
          const answered = await runtime.runBatch(part.map((c) => c.call), { tenant, surface });
          part.forEach((c, i) => {
            const result = answered[i];
            if (result !== undefined) resultOf.set(c, result);
          });
          return answered;
        }),
      );
      if (got.flat().some((r) => !r.ok && (r.error.code === 'approval_required' || r.error.code === 'quota_exceeded' || r.error.code === 'forbidden'))) break;
    }
    const results = calls.map((c) => resultOf.get(c));

    const outcomes: Outcome[] = plan.gone.map((g) => ({ position: g.position, recordId: g.record_id, outcome: 'skipped', reason: 'Skipped: the Contact was deleted.', messageId: null }));
    let stop: { kind: 'wallet' | 'cap' | 'approval'; detail: string; retryMs?: number; approval?: { id: string; ask: Ask } } | null = null;
    let lost: string | null = null;
    let later = false;
    calls.forEach((c, i) => {
      const result = results[i];
      if (result === undefined) return;
      if (result.ok) {
        const data = result.data as { id?: string; status?: string; statusDetail?: string | null };
        outcomes.push({ position: c.position, recordId: c.recordId, outcome: 'done', reason: data.status === 'blocked' ? (data.statusDetail ?? null) : null, messageId: data.id ?? null });
        return;
      }
      const { error } = result;
      switch (error.code) {
        case 'quota_exceeded':
          stop ??=
            error.retryAfterSeconds === undefined
              ? { kind: 'wallet', detail: `Waiting for money: ${error.message}` }
              : { kind: 'cap', detail: `Waiting for the spending cap: ${error.message}`, retryMs: error.retryAfterSeconds * 1000 };
          return;
        case 'approval_required':
          stop ??= {
            kind: 'approval',
            detail: `Waiting for a person to approve a message: ${error.message}`,
            ...(error.approval ? { approval: { id: error.approval.id, ask: { type: 'send', position: c.position } } } : {}),
          };
          return;
        case 'forbidden':
          if (plan.approval?.position === c.position) outcomes.push({ position: c.position, recordId: c.recordId, outcome: 'skipped', reason: `Skipped: ${error.message}`, messageId: null });
          else lost ??= error.message;
          return;
        case 'not_found':
          outcomes.push({ position: c.position, recordId: c.recordId, outcome: 'skipped', reason: 'Skipped: the Contact was deleted or is out of reach.', messageId: null });
          return;
        case 'invalid_input':
          if (error.message === JOB_STOPPED) return;
          outcomes.push({ position: c.position, recordId: c.recordId, outcome: 'skipped', reason: `Skipped: ${error.message}`, messageId: null });
          return;
        default:
          later = true;
          options.onError?.(new Error(`bulk send ${job.id}: conversations.send for ${c.recordId} failed (${error.code}): ${error.message}`));
      }
    });
    if (plan.ask !== null) stop ??= { kind: 'approval', detail: "Waiting for a person to approve spending past the Grant's cap.", approval: plan.ask };
    await recordRound(job, tenant, {
      outcomes,
      lost,
      stop,
      later,
      batchAt: plan.batchAt,
      batchLeft: plan.batchLeft,
      spendApproved: plan.spendApproved,
      spendRaise: plan.spendRaise,
      ...(plan.approval !== null && stop === null ? { approvalUsed: true } : {}),
    });
    return outcomes.length > 0 || stop !== null || lost !== null;
  }

  interface Outcome {
    position: number;
    recordId: string;
    outcome: 'done' | 'skipped' | 'failed';
    reason: string | null;
    messageId: string | null;
  }

  async function recordRound(
    scanned: JobRow,
    tenant: TenantContext,
    round: {
      status?: 'waiting' | 'cancelled' | 'finished';
      detail?: string;
      next?: Date;
      outcomes?: Outcome[];
      lost?: string | null;
      stop?: { kind: 'wallet' | 'cap' | 'approval'; detail: string; retryMs?: number; approval?: { id: string; ask: Ask } } | null;
      held?: { until: Date; detail: string };
      later?: boolean;
      batchAt?: Date;
      batchLeft?: number | null;
      spendApproved?: boolean;
      spendRaise?: SpendRaise | null;
      approvalUsed?: boolean;
    },
  ): Promise<void> {
    const place: Place = { subAccountId: scanned.sub_account_id, accountId: scanned.account_id };
    await options.db.withTenantClient(tenant, async (tx) => {
      const job = await one<JobRow>(tx, `${JOB_ALONE} WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, scanned.id]);
      if (!job) return;
      const outcomes = round.outcomes ?? [];
      const settled = outcomes.filter((o) => o.outcome !== 'done');
      if (settled.length) {
        await tx.query(
          `UPDATE bulk_job_items i SET outcome = x.outcome, reason = x.reason FROM jsonb_to_recordset($4::jsonb) AS x(position int, outcome text, reason text)
           WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.job_id = $3 AND i.position = x.position AND i.outcome = 'not-started'`,
          [place.subAccountId, place.accountId, job.id, JSON.stringify(settled.map((o) => ({ position: o.position, outcome: o.outcome, reason: o.reason })))],
        );
      }
      if (round.lost) {
        await tx.query(
          `UPDATE bulk_job_items SET outcome = 'failed', reason = $4 WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'`,
          [place.subAccountId, place.accountId, job.id, job.action.type === 'send' ? `Not sent: whoever started this send may no longer send it. ${round.lost}` : `Not done: the job could not go on. ${round.lost}`],
        );
      }
      const left = Number(
        (await one<{ n: string }>(tx, `SELECT count(*) AS n FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'`, [
          place.subAccountId,
          place.accountId,
          job.id,
        ]))?.n ?? 0,
      );
      const at = now();
      const handled = outcomes.length;
      const batchLeft = round.batchLeft === undefined ? job.batch_left : round.batchLeft === null ? null : Math.max(0, round.batchLeft - handled);
      const batchAt = round.batchAt ?? job.batch_at;
      let status: Status;
      let waiting: WaitingKind | null = null;
      let detail: string | null = null;
      let next: Date | null = null;
      let approval: { id: string; ask: Ask } | null = null;
      const events: BusinessEventInput[] = [];
      if (!OPEN.includes(job.status)) {
        status = job.status;
      } else if (round.status === 'cancelled') {
        status = 'cancelled';
      } else if (round.status === 'finished' || round.lost || left === 0) {
        status = 'finished';
      } else if (round.status === 'waiting') {
        status = 'waiting';
        waiting = job.waiting_kind;
        detail = job.waiting_detail;
        next = round.next ?? null;
        approval = job.approval_id !== null && job.approval_ask !== null ? { id: job.approval_id, ask: job.approval_ask } : null;
      } else if (round.stop) {
        status = 'waiting';
        waiting = round.stop.kind;
        detail = round.stop.detail;
        next = round.stop.kind === 'wallet' ? null : new Date(at + (round.stop.retryMs ?? RECHECK_MS));
        approval = round.stop.approval ?? null;
        if (round.stop.kind === 'wallet') events.push(walletAttention(job.id, round.stop.detail));
      } else if (round.held) {
        status = 'waiting';
        waiting = 'batch';
        next = round.held.until;
        detail = round.held.detail;
      } else if (round.later) {
        status = 'running';
        next = new Date(at + RECHECK_MS);
      } else if (job.batch_size !== null && job.every_minutes !== null && batchLeft === 0) {
        status = 'waiting';
        waiting = 'batch';
        next = new Date((batchAt?.getTime() ?? at) + job.every_minutes * 60_000);
        detail = `The next batch of ${job.batch_size} goes at ${next.toISOString()}.`;
      } else {
        status = 'running';
      }
      if (round.detail !== undefined) detail = round.detail;
      const raise = round.spendRaise === undefined ? job.spend_raise : round.spendRaise;
      await tx.query(
        `UPDATE bulk_jobs SET status = $4, next_batch_at = $5, waiting_kind = $6, waiting_detail = $7, batch_at = $8, batch_left = $9, approval_id = $10, approval_ask = $11::jsonb,
           spend_approved = $12, spend_raise = $13::jsonb, finished_at = CASE WHEN $4 IN ('finished', 'cancelled') THEN coalesce(finished_at, now()) END,
           held_at = coalesce($14, held_at), version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [
          place.subAccountId,
          place.accountId,
          job.id,
          status,
          next,
          waiting,
          status === 'finished' || status === 'cancelled' ? null : detail,
          batchAt,
          batchLeft,
          approval?.id ?? null,
          approval === null ? null : JSON.stringify(approval.ask),
          round.spendApproved ?? job.spend_approved,
          raise === null ? null : JSON.stringify(raise),
          waiting === 'wallet' || waiting === 'cap' ? new Date(at) : null,
        ],
      );
      if (raise !== null && (status === 'finished' || status === 'cancelled')) await settleRaise(tx, tenant, job, raise);
      const lines: ChangeLine[] = outcomes.map((o) => ({
        recordKind: `bulk-${job.action.type}`,
        recordId: o.recordId,
        before: null,
        after: { jobId: job.id, outcome: o.outcome, reason: o.reason, messageId: o.messageId },
        versionBefore: null,
        versionAfter: 1,
      }));
      if (lines.length === 0 && events.length === 0) return;
      const counts = { sent: outcomes.filter((o) => o.outcome === 'done').length, skipped: outcomes.filter((o) => o.outcome === 'skipped').length, failed: outcomes.filter((o) => o.outcome === 'failed').length };
      await appendAction(tx, tenant, {
        action: 'records.bulk.start',
        actionClass: 'irreversible',
        lines,
        events: [...events, { type: 'records.bulk.batch', schemaVersion: 1, data: { jobId: job.id, ...counts, records: outcomes.length } }],
      });
    });
  }

  function tick(): void {
    if (stopped || running) return;
    running = loop()
      .catch((error: unknown) => {
        if (error instanceof Error && /after calling end|Connection terminated/.test(error.message)) stopped = true;
        if (!stopped) options.onError?.(error);
      })
      .finally(() => {
        running = null;
      });
  }

  const interval = setInterval(tick, options.pollMs ?? 250);
  interval.unref();

  return {
    wake() {
      apart(() => {
        for (const ms of [10, 50, 200]) {
          const timer = setTimeout(() => {
            pending.delete(timer);
            tick();
          }, ms);
          timer.unref();
          pending.add(timer);
        }
      });
    },
    stop() {
      stopped = true;
      clearInterval(interval);
      for (const timer of pending) clearTimeout(timer);
      void ownLocks?.end().catch(() => undefined);
    },
    async drain() {
      while (running) await running;
      if (stopped) return;
      await loop(performance.now() + DRAIN_MS);
    },
  };
}

function surfaceOf(tenant: TenantContext): Surface {
  switch (tenant.principal.kind) {
    case 'user':
    case 'app':
      return 'rest';
    case 'workflow':
    case 'workflow-ai-step':
      return 'workflow';
    case 'in-app-assistant':
    case 'routine':
      return 'in-app-assistant';
    default:
      return 'mcp';
  }
}

function walletAttention(jobId: string, detail: string): BusinessEventInput {
  return {
    type: 'records.bulk.waiting',
    schemaVersion: 1,
    data: {
      jobId,
      attention: {
        key: WALLET_ATTENTION,
        kind: 'bulk-send-waiting',
        title: 'A bulk send is paused: the Wallet is empty',
        detail: `A bulk send stopped before its next message. ${detail.replace(/^Waiting for money: /, '')} Nothing went unpaid and nobody was left out: resume it once the Wallet can pay, and it carries on from the first Contact not yet sent to.`,
        about: { kind: 'bulk-job', id: jobId },
        fix: { label: 'Resume the waiting sends', tool: 'records.bulk.resume', input: {}, url: null },
        deadline: null,
        right: { module: 'contacts', action: 'edit' },
      },
    },
  };
}

async function settle(scanner: Pool, job: JobRow, reason: string): Promise<void> {
  const client = await scanner.connect();
  try {
    await settleOn(client, job, reason);
  } finally {
    client.release();
  }
}

async function settleOn(client: ClientBase, job: JobRow, reason: string): Promise<void> {
  try {
    await client.query('BEGIN');
    const locked = await client.query(
      `SELECT 1 FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status IN ('scheduled', 'queued', 'running', 'waiting') FOR UPDATE SKIP LOCKED`,
      [job.sub_account_id, job.account_id, job.id],
    );
    if (locked.rowCount === 1) {
      await client.query(
        `UPDATE bulk_job_items SET outcome = 'failed', reason = $4 WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'`,
        [job.sub_account_id, job.account_id, job.id, reason],
      );
      await client.query(
        `UPDATE bulk_jobs SET status = 'finished', next_batch_at = NULL, waiting_kind = NULL, waiting_detail = NULL, finished_at = now(), version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [job.sub_account_id, job.account_id, job.id],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

const Sender = z.object({
  kind: z.enum(['user', 'connected-assistant', 'in-app-assistant', 'routine']),
  id: z.string().min(1),
  onBehalfOf: z.string().min(1).optional(),
  tool: z.string().min(1),
});
type Sender = z.infer<typeof Sender>;

function senderPrincipal(sender: Omit<Sender, 'tool'>): TenantContext['principal'] {
  return { kind: sender.kind, id: sender.id, ...(sender.onBehalfOf === undefined ? {} : { onBehalfOf: sender.onBehalfOf }) };
}

function senderOf(job: JobRow): Omit<Sender, 'tool'> {
  return { kind: job.principal_kind as Sender['kind'], id: job.principal_id, ...(job.on_behalf_of === null ? {} : { onBehalfOf: job.on_behalf_of }) };
}

async function userVersion(db: ClientBase, accountId: string, principal: TenantContext['principal']): Promise<number> {
  const userId = principal.kind === 'user' ? principal.id : (principal.onBehalfOf ?? null);
  if (userId === null) return 1;
  const found = await one<{ permission_version: string }>(db, 'SELECT permission_version FROM users WHERE account_id = $1 AND id = $2', [accountId, userId]);
  return found ? Number(found.permission_version) : 1;
}

async function senderRefusal(tools: Readonly<Record<string, AnyTool>>, permissions: PermissionCheck | undefined, place: Place | Pick<JobRow, 'sub_account_id' | 'account_id'>, sender: Sender): Promise<string | null> {
  const tool = own(tools, sender.tool);
  if (!tool) return `${sender.tool}, which it was scheduled with, does not exist.`;
  if (!permissions) return 'sends for someone else are not set up here.';
  const [accountId, subAccountId] = 'accountId' in place ? [place.accountId, place.subAccountId] : [place.account_id, place.sub_account_id];
  const decision = await permissions.check({
    tenant: { accountId, subAccountId, principal: senderPrincipal(sender), permissionVersion: 1 },
    surface: 'workflow',
    tool: { name: tool.name, permission: tool.permission, actionClass: tool.actionClass },
    input: {},
    sensitive: false,
    costEstimate: null,
    approvalId: null,
    operationId: null,
    db: null,
    queued: true,
  });
  return decision.outcome === 'deny' ? `whoever scheduled it may no longer send it. ${decision.reason}` : null;
}

async function senderRefusalIn(context: ToolContext, records: Records, place: Place, sender: Sender): Promise<string | null> {
  if (!context.checkFor) return senderRefusal(records.tools, records.permissions, place, sender);
  if (!own(records.tools, sender.tool)) return `${sender.tool}, which it was scheduled with, does not exist.`;
  const decision = await context.checkFor({ tool: sender.tool, principal: senderPrincipal(sender), surface: 'workflow', queued: true });
  return decision.outcome === 'deny' ? `whoever scheduled it may no longer send it. ${decision.reason}` : null;
}

async function stillAllowed(tx: ClientBase, permissions: PermissionCheck, tenant: TenantContext, job: JobRow, module: string): Promise<boolean> {
  const userId = actingUser(tenant);
  const current = userId === null ? null : await one<{ permission_version: string }>(tx, 'SELECT permission_version FROM users WHERE account_id = $1 AND id = $2', [tenant.accountId, userId]);
  const decision = await permissions.check({
    tenant: current ? { ...tenant, permissionVersion: Number(current.permission_version) } : tenant,
    surface: tenant.principal.kind === 'user' ? 'rest' : tenant.principal.kind === 'workflow' ? 'workflow' : 'mcp',
    tool: { name: job.started_with ?? 'records.bulk.start', permission: { module, action: job.started_with === null ? rightFor(job.action) : 'edit' }, actionClass: 'compensatable' },
    input: job.started_with === null ? { kind: job.kind, action: job.action } : { action: job.action },
    sensitive: false,
    costEstimate: null,
    approvalId: null,
    operationId: null,
    db: tx,
  });
  return decision.outcome === 'allow';
}

/** @outside */
async function runBatch(db: TenantDatabase, records: Records, scanned: JobRow, now: () => number, permissions?: PermissionCheck): Promise<boolean> {
  const tenant: TenantContext = {
    accountId: scanned.account_id,
    subAccountId: scanned.sub_account_id,
    principal: {
      kind: scanned.principal_kind as TenantContext['principal']['kind'],
      id: scanned.principal_id,
      ...(scanned.on_behalf_of === null ? {} : { onBehalfOf: scanned.on_behalf_of }),
    },
    permissionVersion: Number(scanned.permission_version),
  };
  const place: Place = { subAccountId: scanned.sub_account_id, accountId: scanned.account_id };
  return db.withTenantClient(tenant, async (tx) => {
    const job = await one<JobRow>(
      tx,
      `${JOB_ALONE} WHERE j.sub_account_id = $1 AND j.account_id = $2 AND j.id = $3
         -- Still due once locked: another runner may have run this batch since this one scanned.
         AND (j.next_batch_at IS NULL OR j.next_batch_at <= $4)
       FOR UPDATE SKIP LOCKED`,
      [place.subAccountId, place.accountId, scanned.id, new Date(now())],
    );
    if (!job || !OPEN.includes(job.status) || job.paused_at !== null) return false;
    const items = await rows<{ position: number; record_id: string }>(
      tx,
      `SELECT position, record_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'
       ORDER BY position ${job.batch_size === null ? '' : `LIMIT ${Number(job.batch_size)}`}`,
      [place.subAccountId, place.accountId, job.id],
    );
    const outcomes = new Map<string, { outcome: string; reason: string | null }>();
    const lines: ChangeLine[] = [];
    const events: BusinessEventInput[] = [];
    const module = (await resolveKind(tx, place, job.kind)).module;
    const roleOk = tenant.principal.kind === 'user' || tenant.principal.onBehalfOf !== undefined ? await roleAllows(tx, place, tenant, module, rightFor(job.action)) : true;
    const checkOk = roleOk && (permissions === undefined || (await stillAllowed(tx, permissions, tenant, job, module)));
    const allowed = roleOk && checkOk;
    const stopped = allowed
      ? items
      : await rows<{ record_id: string }>(tx, `SELECT record_id FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'`, [
          place.subAccountId,
          place.accountId,
          job.id,
        ]);
    if (!roleOk) {
      for (const item of stopped) outcomes.set(item.record_id, { outcome: 'failed', reason: `The Role no longer allows ${rightFor(job.action)} in ${module}.` });
    } else if (!checkOk) {
      for (const item of stopped) outcomes.set(item.record_id, { outcome: 'failed', reason: 'Whoever started this job may no longer take this action here.' });
    } else {
      for (const element of (await apply(tx, records, place, job, items.map((i) => i.record_id), outcomes, events, now()))) lines.push(element);
    }
    await tx.query(
      `UPDATE bulk_job_items i SET outcome = x.outcome, reason = x.reason FROM jsonb_to_recordset($4::jsonb) AS x(record_id uuid, outcome text, reason text)
       WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.job_id = $3 AND i.record_id = x.record_id`,
      [place.subAccountId, place.accountId, job.id, JSON.stringify([...outcomes].map(([recordId, o]) => ({ record_id: recordId, ...o })))],
    );
    const left = await one<{ n: string }>(
      tx,
      `SELECT count(*) AS n FROM bulk_job_items WHERE sub_account_id = $1 AND account_id = $2 AND job_id = $3 AND outcome = 'not-started'`,
      [place.subAccountId, place.accountId, job.id],
    );
    const more = allowed && Number(left?.n ?? 0) > 0;
    const next = more ? new Date(now() + (job.every_minutes ?? 0) * 60_000) : null;
    for (const event of await followedSoFar(tx, place, job.id, lines, !more)) events.push(event);
    await tx.query(
      `UPDATE bulk_jobs SET status = $4, next_batch_at = $5, waiting_kind = $6, waiting_detail = $7, finished_at = CASE WHEN $4 = 'finished' THEN now() END, version = version + 1
       WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
      [place.subAccountId, place.accountId, job.id, more ? 'waiting' : 'finished', next, more ? 'batch' : null, next === null ? null : `The next batch goes at ${next.toISOString()}.`],
    );
    await appendAction(tx, tenant, {
      action: job.started_with ?? 'records.bulk.start',
      actionClass: 'reversible',
      lines,
      events: [...events, { type: 'records.bulk.batch', schemaVersion: 1, data: { jobId: job.id, changed: lines.length, records: items.length } }],
    });
    return true;
  });
}

async function followedSoFar(tx: ClientBase, place: Place, jobId: string, lines: readonly ChangeLine[], ends: boolean): Promise<BusinessEventInput[]> {
  const tally: FollowTally = new Map();
  tallyFollowOns(tally, lines);
  if (tally.size === 0 && !ends) return [];
  const row = await one<{ followed: Record<string, Record<string, number>> }>(tx, 'SELECT followed FROM bulk_jobs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    jobId,
  ]);
  const earlier = Object.entries(row?.followed ?? {});
  if (tally.size === 0 && earlier.length === 0) return [];
  for (const [userId, kinds] of earlier) {
    const mine = tally.get(userId) ?? new Map<string, number>();
    for (const [kind, n] of Object.entries(kinds)) mine.set(kind, (mine.get(kind) ?? 0) + n);
    tally.set(userId, mine);
  }
  const saved = ends ? {} : Object.fromEntries([...tally].map(([userId, kinds]) => [userId, Object.fromEntries(kinds)]));
  await tx.query('UPDATE bulk_jobs SET followed = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, jobId, JSON.stringify(saved)]);
  return ends ? followSummaries(tally) : [];
}

async function apply(
  tx: ClientBase,
  records: Records,
  place: Place,
  job: JobRow,
  ids: string[],
  outcomes: Map<string, { outcome: string; reason: string | null }>,
  events: BusinessEventInput[],
  now: number,
): Promise<ChangeLine[]> {
  const own = job.action.type === 'update' ? hooksOf(job.kind)?.bulk : undefined;
  if (job.action.type === 'update' && own?.fields.includes(job.action.field)) {
    const done = await own.apply(tx, place, ids, job.action.field, job.action.value, now);
    for (const [id, o] of done.outcomes) outcomes.set(id, o);
    for (const element of done.events) events.push(element);
    return done.lines;
  }
  if ((job.action.type === 'update' && job.action.field === 'ownerId') || job.action.type === 'delete') await lockOwnerChange(tx, place, ids);
  const found = await findRecords(tx, place, ids, { lock: true });
  const lines: ChangeLine[] = [];
  const action = job.action;
  let change: (state: SharedState) => SharedState;
  switch (action.type) {
    case 'tags.add': {
      const tags = await ensureTags(tx, place, tagNames(action.tags), (tag) => {
        lines.push({ recordKind: 'tag', recordId: tag.id, before: null, after: { id: tag.id, name: tag.name, color: null, category: null, deletedAt: null }, versionBefore: null, versionAfter: tag.version });
      });
      change = (s) => ({ ...s, tagIds: [...new Set([...s.tagIds, ...tags.map((t) => t.id)])] });
      break;
    }
    case 'tags.remove': {
      const gone = new Set([...(await tagsByName(tx, place, tagNames(action.tags))).values()].map((t) => t.id));
      change = (s) => ({ ...s, tagIds: s.tagIds.filter((t) => !gone.has(t)) });
      break;
    }
    case 'delete': {
      const at = (await databaseNow(tx)).toISOString();
      change = (s) => ({ ...s, deletedAt: s.deletedAt ?? at });
      break;
    }
    case 'update': {
      if (action.field === 'ownerId') {
        change = (s) => ({ ...s, ownerId: (action.value ?? null) as string | null });
        break;
      }
      const def = (await records.defs(tx, place, job.kind)).find((d) => d.key === action.field);
      if (!def) {
        for (const id of ids) outcomes.set(id, { outcome: 'failed', reason: `The field ${action.field} was deleted.` });
        return lines;
      }
      const value = checkValue(def, action.value, 'action.value');
      change = (s) => {
        const fields = { ...s.fields };
        if (value === null) delete fields[def.id];
        else fields[def.id] = value;
        return { ...s, fields };
      };
      break;
    }
    default:
      for (const id of ids) outcomes.set(id, { outcome: 'failed', reason: `${action.type} is not done by bulk jobs.` });
      return lines;
  }
  const changes = [];
  for (const id of ids) {
    const record = found.get(id);
    if (!record) {
      outcomes.set(id, { outcome: 'failed', reason: 'The Record is gone.' });
      continue;
    }
    if (record.deletedAt !== null && action.type !== 'delete') {
      outcomes.set(id, { outcome: 'skipped', reason: 'The Record is in the trash.' });
      continue;
    }
    changes.push({ record, next: change(stateOf(record)) });
  }
  const saved = await saveStates(tx, place, changes, (kind) => records.defs(tx, place, kind));
  const changedIds = new Set(saved.map((l) => l.recordId));
  for (const c of changes) {
    outcomes.set(c.record.id, changedIds.has(c.record.id) ? { outcome: 'done', reason: null } : { outcome: 'skipped', reason: 'Nothing to change.' });
  }
  return [...lines, ...saved];
}
