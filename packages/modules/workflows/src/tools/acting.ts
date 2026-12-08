// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, fieldsInWords, type AnyTool, type CallResult, type NestedCallOptions, type ToolContext } from '@mados/tools';
import type { EnrollmentRow } from '../enrollments.ts';
import { HELD, STEP_APPROVAL_TOOL } from '../program.ts';
import { mergeFields, render, renderDeep, type StepValues } from '../definition.ts';
import type { LogEntry, Step, WaitingOn } from '../schemas.ts';
import { isLocalDate, isLocalTime } from '@mados/shared/local-time';

const LOGGED_AND_ON = new Set(['forbidden', 'not_found', 'invalid_input']);

export class Refused extends Error {
  override name = 'Refused';
  setup = false;
  code = '';
}

export function dataOf(result: CallResult): unknown {
  if (result.ok) return result.data;
  if (result.error.code === 'quota_exceeded') throw new WalletRefused(result.error.message);
  if (LOGGED_AND_ON.has(result.error.code) && result.error.waitsFor === undefined) {
    const own = (result.error.fields ?? []).filter((field) => field.message !== result.error.message);
    const fields = own.length === 0 ? null : fieldsInWords({ message: result.error.message, fields: own });
    const refused = new Refused(fields === null ? result.error.message : `${result.error.message} ${fields}`);
    refused.setup = result.error.setup === true;
    refused.code = result.error.code;
    throw refused;
  }
  throw new ToolError(result.error);
}

export class WalletRefused extends Error {
  override name = 'WalletRefused';
}

export const WALLET_RETRY_MS = 10 * 60_000;

export function walletWait(step: { id: string }, reason: string, now: number, extra: Partial<Done> = {}): Done {
  const until = new Date(now + WALLET_RETRY_MS).toISOString();
  return { ...plainOf(step.id)('waiting', reason, extra), waiting: { kind: 'problem', until, reason, requestId: null }, until, engineBranch: HELD.wait };
}

export async function act(context: Pick<ToolContext, 'tools'>, name: string, input: unknown, key: string, sensitive?: NestedCallOptions['sensitive'], visitorFieldKeys?: readonly string[]): Promise<unknown> {
  const result = await context.tools.call(name, input, { key, asOwnAction: true, ...(sensitive === undefined ? {} : { sensitive }), ...(visitorFieldKeys?.length ? { visitorFieldKeys } : {}) });
  return dataOf(result);
}

export function visitorKeysInInput(input: Record<string, unknown>, rendered: unknown, untrusted: (name: string) => boolean): string[] {
  const result: string[] = [];
  for (const [key, template] of Object.entries(input)) {
    if (key === 'fields' && template && typeof template === 'object' && !Array.isArray(template)) {
      for (const [field, value] of Object.entries(template)) if (mergeFields(value).some(untrusted)) result.push(`fields.${field}`);
    } else if (key !== 'id' && mergeFields(template).some(untrusted)) {
      if (key !== 'fields') result.push(key);
      else if (rendered && typeof rendered === 'object' && 'fields' in rendered && rendered.fields && typeof rendered.fields === 'object') {
        for (const field of Object.keys(rendered.fields)) result.push(`fields.${field}`);
      }
    }
  }
  return result;
}

export function findCreateSearch(step: Extract<Step, { kind: 'find-create' }>, values: (name: string) => unknown): { value: string; search: { kind: string; equals: Record<string, string>; limit: number } } {
  const value = render(step.by.value, values, true).trim();
  return { value, search: { kind: step.recordKind, equals: { [step.by.field]: value }, limit: 2 } };
}

export async function findCreate(caller: Pick<ToolContext, 'tools'>, enrolledId: string | null, step: Extract<Step, { kind: 'find-create' }>, values: (name: string) => unknown): Promise<Done> {
  const branchOf = (id: string) => step.branches?.find((b) => b.id === id);
  const fallback = step.branches?.[0];
  const ended = (outcome: LogEntry['outcome'], reason: string | null, id: string | null, extra: Partial<Done> = {}): Done => {
    const branch = id === null ? undefined : branchOf(id);
    const taken = branch ?? (outcome === 'skipped' ? fallback : undefined);
    return { outcome: branch ? 'branched' : outcome, reason, branch: taken?.id ?? null, input: null, output: null, messageId: null, next: taken ? (taken.next ?? null) : (step.next ?? null), waiting: null, ...extra };
  };
  const { value, search } = findCreateSearch(step, values);
  if (value === '') return ended('skipped', `There is nothing to search by: ${step.by.field} is empty.`, null);
  try {
    const found = dataOf(await caller.tools.call('records.search', search)) as { records: { id: string }[]; count: number };
    if (found.count > 1) return ended('done', `Several ${step.recordKind} Records match ${step.by.field} "${value}", so none was taken.`, 'several', { input: search, output: found });
    let record = found.records[0] as { id: string } | undefined;
    let how = 'found';
    if (!record) {
      if (!step.create) return ended('skipped', `No ${step.recordKind} Record matches ${step.by.field} "${value}".`, 'not-found', { input: search });
      record = (await act(caller, 'records.create', { kind: step.recordKind, fields: renderDeep(step.create, values) }, `${step.id}.create`)) as { id: string };
      how = 'created';
    }
    if (step.link) await act(caller, 'records.links.add', { fromId: enrolledId, toId: record.id, labelId: step.link.labelId }, `${step.id}.link`);
    return ended('done', null, how, { input: search, output: record });
  } catch (error) {
    if (error instanceof Refused) return { ...ended('skipped', error.message, null, { input: search }), ...(error.setup ? { setup: true as const } : {}) };
    throw error;
  }
}

export interface Done {
  visitorData?: true;
  outcome: LogEntry['outcome'];
  reason: string | null;
  branch: string | null;
  input: unknown;
  output: unknown;
  messageId: string | null;
  printed?: string[];
  next: string | null;
  waiting: WaitingOn | null;
  engineBranch?: string;
  until?: string;
  ended?: string;
  stops?: boolean;
  replaces?: number;
  trimTo?: number;
  setup?: true;
  calls?: { tool: string; input: unknown }[];
}

export function plainOf(next: string | null | undefined) {
  return (outcome: LogEntry['outcome'], reason: string | null = null, extra: Partial<Done> = {}): Done => ({
    outcome,
    reason,
    branch: null,
    input: null,
    output: null,
    messageId: null,
    next: next ?? null,
    waiting: null,
    ...extra,
  });
}

export async function askPerson(context: ToolContext, row: EnrollmentRow, step: Step, kind: 'send-outside-limit' | 'bulk-delete', reason: string): Promise<void> {
  const result = await context.tools.call(STEP_APPROVAL_TOOL, { enrollmentId: row.id, stepId: step.id, kind, reason: reason.slice(0, 500) });
  if (!result.ok) throw new ToolError(result.error);
}

const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const US_TIME = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?m\.?)?$/i;
const ZONED_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const DATE_ALONE = /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})$/;

export const GIVEN_TIME_FORMS = "a date and time on the Calendar's clock (2026-12-01 14:00, or 12/01/2026 2:00 PM) or an instant with its zone (2026-12-01T14:00:00Z)";

const pad = (n: number) => String(n).padStart(2, '0');

function localStart(said: string, date: string, hour: number, minute: string, second: string | undefined): { local: { date: string; time: string } } | { problem: string } {
  const time = Number.isInteger(hour) && hour >= 0 ? `${pad(hour)}:${minute}` : '';
  if (!isLocalDate(date) || !isLocalTime(second === undefined ? time : `${time}:${second}`)) return { problem: `("${said}") is not a real date or time` };
  return { local: { date, time } };
}

export function bookingStart(text: string): { start: string } | { local: { date: string; time: string } } | { problem: string } {
  const said = text.trim();
  if (said === '') return { problem: 'is empty' };
  const local = LOCAL_TIME.exec(said);
  if (local) {
    const [, date = '', hour = '', minute = '', second] = local;
    return localStart(said, date, Number(hour), minute, second);
  }
  const us = US_TIME.exec(said);
  if (us) {
    const [, month = '', day = '', year = '', hourText = '', minute = '', second, half] = us;
    let hour = Number(hourText);
    if (half !== undefined) {
      hour = hour < 1 || hour > 12 ? Number.NaN : (hour % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
    }
    return localStart(said, `${year}-${pad(Number(month))}-${pad(Number(day))}`, hour, minute, second);
  }
  const zoned = ZONED_TIME.exec(said);
  const at = zoned?.[1] !== undefined && isLocalDate(zoned[1]) ? Date.parse(said) : Number.NaN;
  if (!Number.isNaN(at)) return { start: new Date(at).toISOString() };
  if (DATE_ALONE.test(said)) return { problem: `("${said}") is a date with no time` };
  return { problem: `("${said}") is not ${GIVEN_TIME_FORMS}` };
}

export async function triggerBooking(
  context: ToolContext,
  row: Pick<EnrollmentRow, 'record_kind' | 'record_id'>,
  named: unknown,
  words: { none: string; noContact: string } = { none: 'This Enrollment did not start from an appointment, so there is no appointment to update.', noContact: "An appointment's status is set for a Contact, and this run has none." },
): Promise<{ id: string } | { skip: string }> {
  if (typeof named !== 'string' || named === '') return { skip: words.none };
  if (row.record_kind !== 'contact' || row.record_id === null) return { skip: words.noContact };
  let contactId: unknown;
  try {
    contactId = (dataOf(await context.tools.call('calendars.bookings.get', { id: named })) as { contactId?: unknown }).contactId;
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    if (error.code === 'forbidden') return { skip: 'The workflow may no longer read appointments, so the appointment the trigger names was left alone.' };
  }
  if (contactId !== row.record_id) return { skip: "The appointment the trigger names is not the enrolled Contact's in this Sub-account, so it was left alone." };
  return { id: named };
}

export function opportunityCall(
  step: Extract<Step, { kind: 'opportunity' }>,
  contactId: string | null,
  record: Record<string, unknown>,
  values: StepValues,
  several: boolean,
): { tool: 'opportunities.upsert' | 'opportunities.create'; input: Record<string, unknown> } {
  const contactName = [record['firstName'], record['lastName']].filter((v) => typeof v === 'string' && v !== '').join(' ') || 'Opportunity';
  const named = step.opportunityName === undefined ? '' : render(step.opportunityName, values).trim();
  const source = step.source === undefined ? '' : render(step.source, values).trim();
  const values_ = {
    pipelineId: step.pipelineId,
    ...(step.stageId === undefined ? {} : { stageId: step.stageId }),
    ...(step.value === undefined ? {} : { value: step.value }),
    ...(step.ownerId === undefined ? {} : { ownerId: step.ownerId }),
    ...(source === '' ? {} : { source }),
    contactId,
  };
  if (several) return { tool: 'opportunities.create', input: { name: named || contactName, ...values_, severalOpen: true } };
  return { tool: 'opportunities.upsert', input: { ...(named === '' ? { nameIfNew: contactName } : { name: named }), ...values_ } };
}

export function toolInputOf(tool: AnyTool | undefined, raw: Record<string, unknown>, rendered: unknown): unknown {
  if (tool === undefined || rendered === null || typeof rendered !== 'object' || Array.isArray(rendered)) return rendered;
  const shape = (tool.input as unknown as { shape?: Record<string, { safeParse(value: unknown): { success: boolean } } | undefined> }).shape ?? {};
  const out: Record<string, unknown> = { ...(rendered as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    const field = shape[key];
    if (field === undefined || typeof value !== 'string' || value.trim() !== '' || mergeFields(raw[key]).length === 0) continue;
    if (!field.safeParse(value).success && field.safeParse(undefined).success) delete out[key];
  }
  return out;
}

export function opportunityIdOf(out: unknown): string {
  const o = out as { id?: unknown; opportunity?: { id?: unknown } } | null;
  return typeof o?.opportunity?.id === 'string' ? o.opportunity.id : typeof o?.id === 'string' ? o.id : '';
}

export async function firstStageOf<S extends Extract<Step, { kind: 'opportunity' }>>(caller: Pick<ToolContext, 'tools'>, step: S, several: boolean): Promise<S> {
  if (!several || step.stageId !== undefined) return step;
  const first = (dataOf(await caller.tools.call('pipelines.get', { id: step.pipelineId })) as { stages?: { id?: unknown }[] }).stages?.[0]?.id;
  return typeof first === 'string' ? { ...step, stageId: first } : step;
}
