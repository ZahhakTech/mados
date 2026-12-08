// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { RECORDS_CHANGED, cancelEvents, dropTriggerListeners, scheduleEvent, setTriggerListener } from '@mados/engine';
import { dbOf, json, one, rows } from '@mados/record-core';
import { nextRecurrence, parseRecurrence, type RecurrenceRule } from '@mados/shared';
import { isLocalDate, isTimeZone } from '@mados/shared/local-time';
import { ToolError, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { inPlace, type AiPlace } from '../items.ts';

export const ROUTINE_KIND = 'ai-routine';
export const RUN_KIND = 'ai-routine-run';
export const DUE_TOOL = 'routines.due';
export const ACCOUNT_DUE_TOOL = 'routines.account.due';
export const dueToolIn = (subAccountId: string | null): string => (subAccountId === null ? ACCOUNT_DUE_TOOL : DUE_TOOL);
export const DUE_EVENT = 'ai.routine-due';
export const STEP_TOOL = 'routines.runs.step';
export const HOOK_PROVIDER = 'ai-routine-hook';
export const HOOK_SECRET_PURPOSE = 'ai.routine-hook';
export const SIGNATURE_HEADER = 'x-routine-signature';
export const MAX_MODEL_CALLS = 10;
const DEFAULT_START = '09:00';

export const dueKey = (routineId: string): string => `ai.routine:${routineId}`;
export const queuedKey = (runId: string): string => `ai.routine-run:${runId}`;
export const takeoverKey = (routineId: string): string => `ai-routine-takeover:${routineId}`;

export interface Schedule {
  rule: string;
  timeZone: string;
  startsOn: string;
  startsAt?: string | undefined;
}

export type Trigger = { kind: 'tag-added'; tag: string } | { kind: 'webhook' };

export interface RoutineRow {
  sub_account_id: string | null;
  account_id: string;
  id: string;
  name: string;
  task: string;
  schedule: Schedule | null;
  triggers: Trigger[];
  sponsor_id: string;
  grant_id: string;
  status: 'active' | 'paused';
  paused_reason: string | null;
  paused_for: 'person' | 'sponsor' | 'grant' | null;
  hook_id: string | null;
  hook_connection_id: string | null;
  hook_secret_id: string | null;
  next_run_at: Date | null;
  version: string;
  deleted_at: Date | null;
  trashed: boolean;
}

export interface ToolCallRecord {
  tool: string;
  ok: boolean;
  cost: { amountMicros: number; currency: string } | null;
  approvalId: string | null;
}

export interface RunCause {
  kind: 'schedule' | 'manual' | 'event' | 'webhook';
  detail: string;
  recordId: string | null;
  input: unknown;
}

export const KeptResume = z.object({
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.string() })),
  queue: z.array(z.object({ id: z.string(), tool: z.string(), input: z.unknown() })),
  approvalId: z.string(),
  think: z.literal(true).optional(),
  round: z.number().int().nonnegative(),
  toolCalls: z.array(z.object({ tool: z.string(), ok: z.boolean(), cost: z.object({ amountMicros: z.number(), currency: z.string() }).nullable(), approvalId: z.string().nullable() })),
  untrusted: z.array(z.string()),
  costMicros: z.number().int().nonnegative(),
  currency: z.string(),
  looks: z.number().int().nonnegative(),
});
export type KeptResume = z.output<typeof KeptResume>;

export interface RunRow {
  id: string;
  routine_id: string;
  grant_id: string;
  started_at: Date;
  ended_at: Date | null;
  status: 'running' | 'done' | 'refused' | 'stopped' | 'failed' | 'waiting';
  cause: RunCause;
  reason: string | null;
  summary: string;
  tool_calls: ToolCallRecord[];
  cost_micros: string;
  currency: string;
  resume: unknown;
}

const ROUTINE_COLUMNS = `sub_account_id, account_id, id, name, task, schedule, triggers, sponsor_id::text, grant_id::text, status, paused_reason, paused_for,
  hook_id, hook_connection_id::text, hook_secret_id::text, next_run_at, version::text, deleted_at, trashed`;
const RUN_COLUMNS = 'id, routine_id, grant_id::text, started_at, ended_at, status, cause, reason, summary, tool_calls, cost_micros::text, currency, resume';

export async function routineRow(db: ClientBase, place: AiPlace, id: string, options: { lock?: boolean; deleted?: boolean } = {}): Promise<RoutineRow | undefined> {
  return one<RoutineRow>(
    db,
    `SELECT ${ROUTINE_COLUMNS} FROM ai_routines WHERE ${inPlace(1)} AND account_id = $2 AND id = $3 ${options.deleted ? '' : 'AND deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
}

export async function routineByHook(db: ClientBase, place: AiPlace, hookId: string): Promise<RoutineRow | undefined> {
  return one<RoutineRow>(db, `SELECT ${ROUTINE_COLUMNS} FROM ai_routines WHERE ${inPlace(1)} AND account_id = $2 AND hook_id = $3 AND deleted_at IS NULL`, [
    place.subAccountId,
    place.accountId,
    hookId,
  ]);
}

export async function routineRows(db: ClientBase, place: AiPlace, sponsorId: string | null): Promise<RoutineRow[]> {
  return rows<RoutineRow>(
    db,
    `SELECT ${ROUTINE_COLUMNS} FROM ai_routines WHERE ${inPlace(1)} AND account_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR sponsor_id = $3::uuid) ORDER BY created_at, id`,
    [place.subAccountId, place.accountId, sponsorId],
  );
}

export async function runRows(db: ClientBase, place: AiPlace, routineId: string): Promise<RunRow[]> {
  return rows<RunRow>(db, `SELECT ${RUN_COLUMNS} FROM ai_routine_runs WHERE ${inPlace(1)} AND account_id = $2 AND routine_id = $3 ORDER BY started_at, id`, [
    place.subAccountId,
    place.accountId,
    routineId,
  ]);
}

export async function runRow(db: ClientBase, place: AiPlace, id: string, options: { lock?: boolean } = {}): Promise<RunRow | undefined> {
  return one<RunRow>(db, `SELECT ${RUN_COLUMNS} FROM ai_routine_runs WHERE ${inPlace(1)} AND account_id = $2 AND id = $3 ${options.lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
}

export async function spentOn(db: ClientBase, place: AiPlace, grantId: string): Promise<number> {
  const row = await one<{ spent: string | null }>(
    db,
    `SELECT ((SELECT coalesce(sum(r.cost_micros), 0) FROM ai_routine_runs r
               WHERE ${inPlace(1).replaceAll('sub_account_id', 'r.sub_account_id')} AND r.account_id = $2 AND r.grant_id = $3 AND r.status <> 'running')
           + (SELECT coalesce(sum(c.account_cost_micros), 0) FROM ai_calls c
               WHERE ${inPlace(1).replaceAll('sub_account_id', 'c.sub_account_id')} AND c.account_id = $2 AND c.principal_kind = 'routine' AND c.principal_id = $4 AND c.turn_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM ai_routine_runs r
                                  WHERE r.sub_account_id IS NOT DISTINCT FROM c.sub_account_id AND r.account_id = c.account_id AND r.id::text = c.turn_id AND r.status <> 'running')))::text AS spent`,
    [place.subAccountId, place.accountId, grantId, grantId],
  );
  return Number(row?.spent ?? 0);
}

export function routineState(row: RoutineRow): Record<string, unknown> {
  return json({
    name: row.name,
    task: row.task,
    schedule: row.schedule,
    triggers: row.triggers,
    sponsorId: row.sponsor_id,
    grantId: row.grant_id,
    status: row.status,
    pausedReason: row.paused_reason,
    pausedFor: row.paused_for,
    hookId: row.hook_id,
    hookSecretId: row.hook_secret_id,
    deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at).toISOString(),
  });
}

export function runOut(row: RunRow) {
  return {
    id: row.id,
    routineId: row.routine_id,
    startedAt: new Date(row.started_at).toISOString(),
    endedAt: row.ended_at === null ? null : new Date(row.ended_at).toISOString(),
    status: row.status,
    cause: row.cause,
    reason: row.reason,
    summary: row.summary,
    toolCalls: row.tool_calls,
    cost: { amountMicros: Number(row.cost_micros), currency: row.currency },
  };
}

export function readSchedule(schedule: Schedule, path = 'schedule'): RecurrenceRule {
  const refuse = (at: string, message: string) => new ToolError({ code: 'invalid_input', message, fields: [{ path: at, message }] });
  if (!isLocalDate(schedule.startsOn)) throw refuse(`${path}.startsOn`, `${schedule.startsOn} is not a date.`);
  if (!isTimeZone(schedule.timeZone)) throw refuse(`${path}.timeZone`, `${schedule.timeZone} is not a time zone, such as Europe/London.`);
  const parsed = parseRecurrence(schedule.rule);
  if (!parsed.ok) throw new ToolError({ code: 'invalid_input', message: parsed.problem.message, fields: [{ path, message: parsed.problem.message }] });
  return parsed.rule;
}

export function nextRunOf(schedule: Schedule, from: number): number | null {
  const rule = readSchedule(schedule);
  return nextRecurrence(rule, { date: schedule.startsOn, time: schedule.startsAt ?? DEFAULT_START, timeZone: schedule.timeZone }, from)?.at ?? null;
}

export async function keepSchedule(context: ToolContext, row: Pick<RoutineRow, 'id' | 'schedule' | 'status'>, from = context.now()): Promise<Date | null> {
  const db = dbOf(context);
  const at = row.status === 'active' && row.schedule !== null ? nextRunOf(row.schedule, from) : null;
  if (at === null) await cancelEvents(db, dueKey(row.id));
  else await scheduleEvent(db, { key: dueKey(row.id), type: DUE_EVENT, at: new Date(at), now: context.now(), tool: dueToolIn(context.tenant.subAccountId), data: { routineId: row.id } });
  await db.query('UPDATE ai_routines SET next_run_at = $2 WHERE sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id() AND account_id = tenancy.account_id() AND id = $1', [
    row.id,
    at === null ? null : new Date(at),
  ]);
  return at === null ? null : new Date(at);
}

export async function keepListener(db: ClientBase, row: Pick<RoutineRow, 'id' | 'triggers' | 'status' | 'deleted_at' | 'grant_id' | 'sponsor_id'>): Promise<void> {
  const tags = row.triggers.flatMap((t) => (t.kind === 'tag-added' ? [t.tag] : []));
  if (row.status !== 'active' || row.deleted_at !== null || tags.length === 0) {
    await dropTriggerListeners(db, dueKey(row.id));
    return;
  }
  await setTriggerListener(db, {
    key: dueKey(row.id),
    tool: DUE_TOOL,
    types: [RECORDS_CHANGED],
    triggers: tags.map((tag) => ({ kind: 'tag.added', options: { tag } })),
    data: { routineId: row.id },
    seenAs: { principal: { kind: 'routine', id: row.grant_id, onBehalfOf: row.sponsor_id }, tool: STEP_TOOL },
  });
}

export async function queueRun(context: ToolContext, runId: string, at = context.now()): Promise<void> {
  await scheduleEvent(dbOf(context), { key: queuedKey(runId), type: DUE_EVENT, at: new Date(at), now: context.now(), tool: dueToolIn(context.tenant.subAccountId), data: { runId } });
}

export async function hookSecret(db: ClientBase, row: Pick<RoutineRow, 'hook_secret_id'>): Promise<string | null> {
  return row.hook_secret_id === null ? null : secrets.get(db, row.hook_secret_id, HOOK_SECRET_PURPOSE);
}
