// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { OUTCOME } from './codes.ts';
import { eventDay } from './enrol.ts';
import { isUuidV7, uuidv7Time } from '@mados/outbox';
import { isPrincipalKind, type Principal } from '@mados/shared';

interface Queryable {
  query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface EnrolRecordInput {
  workflowId: string;
  recordId: string;
  enrollmentId: string;
}

export async function enrolRecord(tx: Queryable, input: EnrolRecordInput): Promise<{ enrollmentId: string; versionId: string; version: number } | null> {
  const { rows } = await tx.query<{ enrollment_id: string; workflow_version_id: string; version: number }>(
    'SELECT * FROM engine.enrol_record($1, $2, $3)',
    [input.workflowId, input.recordId, input.enrollmentId],
  );
  const row = rows[0];
  return row ? { enrollmentId: row.enrollment_id, versionId: row.workflow_version_id, version: row.version } : null;
}

async function changed(tx: Queryable, fn: string, ids: readonly string[], detail?: Record<string, unknown>): Promise<string[]> {
  if (ids.length === 0) return [];
  const args = detail === undefined ? '$1::uuid[]' : '$1::uuid[], $2::jsonb';
  const values = detail === undefined ? [[...ids]] : [[...ids], JSON.stringify(detail)];
  const { rows } = await tx.query<{ id: string }>(`SELECT engine.${fn}(${args}) AS id`, values);
  return rows.map((row) => row.id);
}

export function holdEnrollments(tx: Queryable, ids: readonly string[]): Promise<string[]> {
  return changed(tx, 'hold_enrollments', ids);
}

export function resumeEnrollments(tx: Queryable, ids: readonly string[]): Promise<string[]> {
  return changed(tx, 'resume_enrollments', ids);
}

export function retryEnrollments(tx: Queryable, ids: readonly string[]): Promise<string[]> {
  return changed(tx, 'retry_enrollments', ids);
}

export function endEnrollments(tx: Queryable, ids: readonly string[], detail: Record<string, unknown>): Promise<string[]> {
  return changed(tx, 'end_enrollments', ids, detail);
}

export async function moveEnrollmentRecords(tx: Queryable, ids: readonly string[], recordId: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>('SELECT engine.move_enrollment_records($1::uuid[], $2::uuid) AS id', [[...ids], recordId]);
  return rows.map((row) => row.id);
}

export async function moveEnrollments(tx: Queryable, ids: readonly string[], stepId: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>('SELECT engine.move_enrollments($1::uuid[], $2) AS id', [[...ids], stepId]);
  return rows.map((row) => row.id);
}

export async function moveEnrollmentsByHand(tx: Queryable, ids: readonly string[], stepId: string): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>('SELECT engine.move_enrollments_by_hand($1::uuid[], $2) AS id', [[...ids], stepId]);
  return rows.map((row) => row.id);
}

export async function markGrantRevoked(tx: Queryable, grantId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>('SELECT engine.grant_revoked($1) AS n', [grantId]);
  return rows[0]?.n ?? 0;
}

export type EnrollmentStatus = 'waiting' | 'ready' | 'running' | 'stopped' | 'held' | 'finished' | 'ended';

export interface EnrollmentStep {
  stepId: string;
  kind: 'tool' | 'send' | 'wait' | 'end';
  outcome: 'done' | 'sent' | 'refused' | 'unknown' | 'found-sent' | 'resent' | 'skipped' | 'ended';
  at: string;
  branch: string | null;
  reason: string | null;
  output: unknown;
  detail: Record<string, unknown> | null;
}

export interface EnrollmentState {
  id: string;
  subAccountId: string;
  workflowId: string;
  versionId: string;
  version: number;
  recordId: string | null;
  eventId: string | null;
  startedBy: Record<string, unknown>;
  startedAt: string;
  status: EnrollmentStatus;
  stepId: string | null;
  waitingUntil: string | null;
  waitStepId: string | null;
  problem: { code: string; message: string; approvalId?: string } | null;
  waitingFor: { kind: string; id: string; message: string } | null;
  approvalId: string | null;
  endedAt: string | null;
  steps: EnrollmentStep[];
}

const KINDS = { 1: 'tool', 2: 'send', 3: 'wait', 4: 'end' } as const;
const OUTCOMES: Record<number, EnrollmentStep['outcome']> = {
  [OUTCOME.done]: 'done',
  [OUTCOME.sent]: 'sent',
  [OUTCOME.refused]: 'refused',
  [OUTCOME.unknown]: 'unknown',
  [OUTCOME.foundSent]: 'found-sent',
  [OUTCOME.resent]: 'resent',
  [OUTCOME.skipped]: 'skipped',
  [OUTCOME.ended]: 'ended',
};

interface Row {
  sub_account_id: string;
  id: string;
  workflow_id: string;
  workflow_version_id: string;
  version: number;
  record_id: string | null;
  event_id: string | null;
  started_by: Record<string, unknown>;
  started_at: Date;
  status: EnrollmentStatus;
  step_id: string | null;
  run_at: Date | null;
  attempts: number | null;
  last_error: { code?: unknown; message?: unknown; approvalId?: unknown; waitsFor?: unknown } | null;
  ended_at: Date | null;
  steps: { stepId: string; kind: number; outcome: number; at: string; detail: Record<string, unknown> | null }[];
}

const iso = (value: Date | string | number | null): string | null => (value === null || typeof value === 'number' ? null : new Date(value).toISOString());
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function waitingForOf(error: NonNullable<Row['last_error']>): EnrollmentState['waitingFor'] {
  const approvalId = textOf(error.approvalId);
  if (approvalId !== null) return { kind: 'approval', id: approvalId, message: textOf(error.message) ?? 'A person must approve the step.' };
  const waits = error.waitsFor;
  if (waits === null || typeof waits !== 'object') return null;
  const kind = textOf((waits as { kind?: unknown }).kind);
  const id = textOf((waits as { id?: unknown }).id);
  return kind === null || id === null ? null : { kind, id, message: textOf(error.message) ?? 'The step waits for something to be fixed.' };
}

function problemOf(error: NonNullable<Row['last_error']>): NonNullable<EnrollmentState['problem']> {
  const approvalId = textOf(error.approvalId);
  return { code: textOf(error.code) ?? 'internal', message: textOf(error.message) ?? 'The step stopped.', ...(approvalId === null ? {} : { approvalId }) };
}

function toState(row: Row): EnrollmentState {
  const last = row.steps.at(-1);
  const atWait = row.status === 'waiting' && last?.kind === 3 && row.attempts === 0;
  return {
    id: row.id,
    subAccountId: row.sub_account_id,
    workflowId: row.workflow_id,
    versionId: row.workflow_version_id,
    version: row.version,
    recordId: row.record_id,
    eventId: row.event_id,
    startedBy: row.started_by,
    startedAt: iso(row.started_at) ?? '',
    status: row.status,
    stepId: row.step_id,
    waitingUntil: row.status === 'waiting' ? iso(row.run_at) : null,
    waitStepId: atWait && last ? last.stepId : null,
    problem:
      row.status === 'stopped' && row.last_error ? problemOf(row.last_error) : null,
    waitingFor: row.status === 'waiting' && row.last_error ? waitingForOf(row.last_error) : null,
    approvalId: textOf(row.last_error?.approvalId),
    endedAt: iso(row.ended_at),
    steps: row.steps.map((step) => {
      const detail = step.detail;
      const { branch, reason, output, ...rest } = detail ?? {};
      return {
        stepId: step.stepId,
        kind: KINDS[step.kind as keyof typeof KINDS] ?? 'tool',
        outcome: OUTCOMES[step.outcome] ?? 'done',
        at: iso(step.at) ?? '',
        branch: textOf(branch),
        reason: textOf(reason),
        output: output ?? null,
        detail: Object.keys(rest).length === 0 ? null : rest,
      };
    }),
  };
}

export interface EnrollmentFilter {
  ids?: readonly string[];
  workflowId?: string;
  recordId?: string;
  limit?: number;
  startedBefore?: string;
}

export async function readEnrollments(tx: Queryable, filter: EnrollmentFilter): Promise<EnrollmentState[]> {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    values.push(value);
    where.push(sql.replace('?', `$${values.length}`));
  };
  if (filter.ids) add('id = ANY(?::uuid[])', [...filter.ids]);
  if (filter.workflowId !== undefined) add('workflow_id = ?::uuid', filter.workflowId);
  if (filter.recordId !== undefined) add('record_id = ?::uuid', filter.recordId);
  if (filter.startedBefore !== undefined) add('started_at < ?::timestamptz', filter.startedBefore);
  values.push(Math.min(Math.max(filter.limit ?? 100, 1), 1000));
  const { rows } = await tx.query<Row>(
    `SELECT * FROM engine.enrollments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC LIMIT $${values.length}`,
    values,
  );
  return rows.map(toState);
}

export interface EnrolEventInput extends Omit<EnrolRecordInput, 'recordId'> {
  recordId: string | null;
  eventId: string | null;
  startStepId?: string | null;
  outputs?: Record<string, unknown> | null;
}

export async function enrolEvent(tx: Queryable, input: EnrolEventInput): Promise<{ enrollmentId: string; versionId: string; version: number } | null> {
  const day = input.eventId === null ? null : isUuidV7(input.eventId) ? eventDay(input.eventId, new Date(uuidv7Time(input.eventId))) : undefined;
  const { rows } = await tx.query<{ enrollment_id: string; workflow_version_id: string; version: number }>(
    `SELECT * FROM engine.enrol_event($1, $2, $3, $4, CASE WHEN $8::boolean THEN (now() AT TIME ZONE 'UTC')::date ELSE $5::date END, $6, $7::jsonb)`,
    [input.workflowId, input.recordId, input.enrollmentId, input.eventId, day ?? null, input.startStepId ?? null, input.outputs ? JSON.stringify(input.outputs) : null, day === undefined],
  );
  const row = rows[0];
  return row ? { enrollmentId: row.enrollment_id, versionId: row.workflow_version_id, version: row.version } : null;
}

export async function enrolByHand(tx: Queryable, workflowId: string, start: string | null, records: readonly { recordId: string; enrollmentId: string }[]): Promise<void> {
  await tx.query(
    `SELECT e.enrollment_id FROM unnest($1::uuid[], $2::uuid[]) AS r(record_id, id)
       CROSS JOIN LATERAL engine.enrol_event($3, r.record_id, r.id, NULL, NULL, $4, NULL) e`,
    [records.map((r) => r.recordId), records.map((r) => r.enrollmentId), workflowId, start],
  );
}

export async function setTriggerEvents(tx: Queryable, workflowId: string, types: readonly string[]): Promise<boolean> {
  const { rows } = await tx.query<{ ok: boolean }>('SELECT engine.set_trigger_events($1, $2::text[]) AS ok', [workflowId, [...new Set(types)].sort()]);
  return rows[0]?.ok === true;
}

export interface ScheduledEventInput {
  key: string;
  type: string;
  recordKind?: string | null;
  recordId?: string | null;
  data?: Record<string, unknown>;
  at: string | Date;
  now?: number;
  tool?: string;
}

export async function scheduleEvent(tx: Queryable, input: ScheduledEventInput): Promise<void> {
  const at = input.at instanceof Date ? input.at.getTime() : Date.parse(input.at);
  const when = input.now === undefined ? 'to_timestamp($6::double precision / 1000)' : "now() + make_interval(secs => $6::double precision / 1000)";
  await tx.query(`SELECT engine.schedule_event($1, $2, $3, $4, $5::jsonb, ${when}, $7)`, [
    input.key,
    input.type,
    input.recordKind ?? null,
    input.recordId ?? null,
    JSON.stringify(input.data ?? {}),
    input.now === undefined ? at : at - input.now,
    input.tool ?? null,
  ]);
}

export interface TriggerListener {
  key: string;
  tool: string;
  types: readonly string[];
  triggers: readonly { kind: string; options: Record<string, unknown> }[];
  data?: Record<string, unknown>;
  seenAs?: { principal: Principal; tool: string };
}

const SEEN_AS = '$seenAs';

export const LISTENER_EVENT = 'workflows.trigger.fired';

export async function setTriggerListener(tx: Queryable, listener: TriggerListener): Promise<void> {
  const data = listener.seenAs === undefined ? (listener.data ?? {}) : { ...(listener.data ?? {}), [SEEN_AS]: listener.seenAs };
  await tx.query('SELECT engine.set_trigger_listener($1, $2, $3::text[], $4::jsonb, $5::jsonb)', [
    listener.key,
    listener.tool,
    [...listener.types],
    JSON.stringify(listener.triggers),
    JSON.stringify(data),
  ]);
}

export async function dropTriggerListeners(tx: Queryable, key: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>('SELECT engine.drop_trigger_listeners($1) AS n', [key]);
  return rows[0]?.n ?? 0;
}

export async function triggerListeners(tx: Queryable, type: string): Promise<TriggerListener[]> {
  const { rows } = await tx.query<{ key: string; tool: string; types: string[]; triggers: TriggerListener['triggers']; data: Record<string, unknown> }>(
    `SELECT key, tool, types, triggers, data FROM engine.trigger_listener
      WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id() AND $1 = ANY (types) ORDER BY key`,
    [type],
  );
  return rows.map((r) => {
    const { [SEEN_AS]: seen, ...data } = r.data;
    return { key: r.key, tool: r.tool, types: r.types, triggers: r.triggers, data, ...(seenAsOf(seen) ?? {}) };
  });
}

function seenAsOf(value: unknown): { seenAs: NonNullable<TriggerListener['seenAs']> } | null {
  if (value === null || typeof value !== 'object') return null;
  const { principal, tool } = value as { principal?: unknown; tool?: unknown };
  if (typeof tool !== 'string' || principal === null || typeof principal !== 'object') return null;
  const { kind, id, onBehalfOf } = principal as { kind?: unknown; id?: unknown; onBehalfOf?: unknown };
  if (typeof kind !== 'string' || !isPrincipalKind(kind) || typeof id !== 'string') return null;
  return { seenAs: { tool, principal: typeof onBehalfOf === 'string' ? { kind, id, onBehalfOf } : { kind, id } } };
}

export async function takeDue(tx: Queryable, eventId: string): Promise<boolean> {
  const { rows } = await tx.query<{ taken: boolean }>('SELECT engine.due_take($1) AS taken', [eventId]);
  return rows[0]?.taken === true;
}

export async function stillDue(tx: Queryable, eventId: string): Promise<boolean> {
  const { rows } = await tx.query<{ due: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM engine.scheduled_event s
                     WHERE s.account_id = tenancy.account_id() AND s.sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id()
                       AND s.event_id = $1 AND s.tool IS NOT NULL AND s.run_at <= now()) AS due`,
    [eventId],
  );
  return rows[0]?.due === true;
}

export async function dueEvents(tx: Queryable, prefix: string): Promise<{ key: string; data: Record<string, unknown> }[]> {
  const { rows } = await tx.query<{ key: string; data: Record<string, unknown> }>(
    `SELECT s.key, s.data FROM engine.scheduled_event s
      WHERE s.account_id = tenancy.account_id() AND s.sub_account_id IS NOT DISTINCT FROM tenancy.sub_account_id()
        AND left(s.key, length($1)) = $1
      ORDER BY s.key`,
    [prefix],
  );
  return rows;
}

export async function cancelEvents(tx: Queryable, key: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>('SELECT engine.cancel_events($1) AS n', [key]);
  return rows[0]?.n ?? 0;
}
